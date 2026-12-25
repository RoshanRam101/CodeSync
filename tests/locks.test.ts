import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  FILE_SESSION_LOCK_ID,
  encodeRange,
  deleteEntry,
  findEntryByPath,
  getFileText,
  importLocalTree,
  listCollaborators,
  publishLocalAwareness,
  renameEntry,
  YTEXT_FIELD
} from "@codesync/shared";
import {
  MemoryDocumentStore,
  PostgresDocumentStore,
  startSyncServer,
  type SyncServer
} from "@codesync/sync-server";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  acquireLock,
  connectClient,
  enableProtection,
  ensureTestPostgres,
  hookLockInbox,
  sendLock,
  waitFor,
  waitForSync,
  waitForText,
  type LockInbox,
  type TestClient
} from "./helpers.js";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);
const TEST_DATABASE_URL =
  process.env.CODESYNC_TEST_DATABASE_URL ??
  "postgres://codesync:codesync@127.0.0.1:5432/codesync";

interface LockClient extends TestClient {
  inbox: LockInbox;
}

describe("protected editing WebSocket enforcement", () => {
  let closeServer: (() => Promise<void>) | undefined;
  const clients: TestClient[] = [];

  afterEach(async () => {
    for (const client of clients.splice(0)) {
      client.destroy();
    }
    if (closeServer) {
      await closeServer();
      closeServer = undefined;
    }
  });

  async function start(options?: { lockLeaseMs?: number }): Promise<SyncServer> {
    const server = await startSyncServer({
      host: "127.0.0.1",
      port: 0,
      store: new MemoryDocumentStore(),
      lockLeaseMs: options?.lockLeaseMs,
      lockRenewMs: options?.lockLeaseMs ? options.lockLeaseMs / 3 : undefined
    });
    closeServer = () => server.close();
    return server;
  }

  function track(client: TestClient): LockClient {
    const inbox = hookLockInbox(client.provider);
    const wrapped = { ...client, inbox };
    clients.push(wrapped);
    return wrapped;
  }

  async function pair(server: SyncServer, room: string) {
    const alice = track(connectClient(server.url, room));
    const bob = track(connectClient(server.url, room));
    await waitForSync(alice.provider);
    await waitForSync(bob.provider);
    await waitFor(() => Boolean(alice.inbox.ownerId && bob.inbox.ownerId));
    return { alice, bob };
  }

  it("keeps protection disabled by default so unrestricted editing still converges", async () => {
    const server = await start();
    const { alice, bob } = await pair(server, "cs-lock-default");
    expect(alice.inbox.protectionEnabled).toBe(false);
    expect(server.getRoom("cs-lock-default")?.locks.protectionEnabled).toBe(
      false
    );
    alice.ytext.insert(0, "hello");
    await waitForText(bob.ytext, "hello");
    bob.ytext.insert(bob.ytext.length, " bob");
    await waitForText(alice.ytext, "hello bob");
  });

  it("enables and disables protection for every collaborator", async () => {
    const server = await start();
    const { alice, bob } = await pair(server, "cs-lock-toggle");
    await enableProtection(alice.provider, alice.inbox);
    await waitFor(() => bob.inbox.protectionEnabled);
    expect(server.getRoom("cs-lock-toggle")?.locks.protectionEnabled).toBe(true);
    sendLock(alice.provider, { type: "disable" });
    await waitFor(() => !alice.inbox.protectionEnabled && !bob.inbox.protectionEnabled);
  });

  it("grants a whole-file lock and rejects unauthorized shared edits", async () => {
    const server = await start();
    const room = "cs-lock-file";
    const { alice, bob } = await pair(server, room);
    alice.ytext.insert(0, "shared file");
    await waitForText(bob.ytext, "shared file");
    await enableProtection(alice.provider, alice.inbox);
    const granted = await acquireLock(
      alice.provider,
      alice.inbox,
      FILE_SESSION_LOCK_ID,
      "file"
    );
    expect(granted.ok).toBe(true);
    await waitFor(() => bob.inbox.locks.length === 1);

    bob.ytext.insert(0, "HACK");
    await new Promise((resolve) => setTimeout(resolve, 400));
    await server.getRoom(room)?.waitForIdle();
    expect(alice.ytext.toString()).toBe("shared file");
    expect(server.getRoom(room)?.doc.getText(YTEXT_FIELD).toString()).toBe(
      "shared file"
    );

    alice.ytext.insert(alice.ytext.length, "!");
    await waitFor(
      () =>
        server.getRoom(room)?.doc.getText(YTEXT_FIELD).toString() ===
        "shared file!"
    );
    expect(alice.ytext.toString()).toBe("shared file!");
  });

  it("rejects a second whole-file lock from another collaborator", async () => {
    const server = await start();
    const { alice, bob } = await pair(server, "cs-lock-conflict");
    await enableProtection(alice.provider, alice.inbox);
    expect(
      (await acquireLock(alice.provider, alice.inbox, FILE_SESSION_LOCK_ID, "file"))
        .ok
    ).toBe(true);
    const denied = await acquireLock(
      bob.provider,
      bob.inbox,
      FILE_SESSION_LOCK_ID,
      "file"
    );
    expect(denied.ok).toBe(false);
  });

  it("enforces range locks and allows edits outside the range", async () => {
    const server = await start();
    const room = "cs-lock-range";
    const { alice, bob } = await pair(server, room);
    alice.ytext.insert(0, "AAAA\nBBBB\nCCCC");
    await waitForText(bob.ytext, "AAAA\nBBBB\nCCCC");
    await enableProtection(alice.provider, alice.inbox);
    const range = encodeRange(alice.ytext, 5, 9);
    expect(
      (await acquireLock(alice.provider, alice.inbox, FILE_SESSION_LOCK_ID, "range", range)).ok
    ).toBe(true);

    bob.ytext.insert(bob.ytext.length, "Z");
    await waitForText(alice.ytext, "AAAA\nBBBB\nCCCCZ");

    const before = alice.ytext.toString();
    bob.ytext.delete(5, 4);
    await new Promise((resolve) => setTimeout(resolve, 400));
    await server.getRoom(room)?.waitForIdle();
    expect(alice.ytext.toString()).toBe(before);
    expect(server.getRoom(room)?.doc.getText(YTEXT_FIELD).toString()).toBe(before);
  });

  it("rejects overlapping range locks and accepts adjacent ranges", async () => {
    const server = await start();
    const { alice, bob } = await pair(server, "cs-lock-overlap");
    alice.ytext.insert(0, "0123456789");
    await waitForText(bob.ytext, "0123456789");
    await enableProtection(alice.provider, alice.inbox);
    expect(
      (
        await acquireLock(
          alice.provider,
          alice.inbox,
          FILE_SESSION_LOCK_ID,
          "range",
          encodeRange(alice.ytext, 0, 4)
        )
      ).ok
    ).toBe(true);
    expect(
      (
        await acquireLock(
          bob.provider,
          bob.inbox,
          FILE_SESSION_LOCK_ID,
          "range",
          encodeRange(bob.ytext, 4, 8)
        )
      ).ok
    ).toBe(true);
    expect(
      (
        await acquireLock(
          bob.provider,
          bob.inbox,
          FILE_SESSION_LOCK_ID,
          "range",
          encodeRange(bob.ytext, 2, 6)
        )
      ).ok
    ).toBe(false);
  });

  it("resolves simultaneous lock requests atomically", async () => {
    const server = await start();
    const { alice, bob } = await pair(server, "cs-lock-race");
    await enableProtection(alice.provider, alice.inbox);
    const [a, b] = await Promise.all([
      acquireLock(alice.provider, alice.inbox, FILE_SESSION_LOCK_ID, "file"),
      acquireLock(bob.provider, bob.inbox, FILE_SESSION_LOCK_ID, "file")
    ]);
    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
    expect(server.getRoom("cs-lock-race")?.locks.list()).toHaveLength(1);
  });

  it("renews a lock and expires it without renewal", async () => {
    const server = await start({ lockLeaseMs: 500 });
    const room = "cs-lock-lease";
    const { alice, bob } = await pair(server, room);
    await enableProtection(alice.provider, alice.inbox);
    const granted = await acquireLock(
      alice.provider,
      alice.inbox,
      FILE_SESSION_LOCK_ID,
      "file"
    );
    expect(granted.ok).toBe(true);
    const lockId = granted.lock?.lockId ?? "";
    await new Promise((resolve) => setTimeout(resolve, 200));
    sendLock(alice.provider, { type: "renew", lockIds: [lockId] });
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(server.getRoom(room)?.locks.list().length).toBe(1);
    await waitFor(
      () => (server.getRoom(room)?.locks.list().length ?? 1) === 0,
      4_000,
      "Lock did not expire"
    );
    await waitFor(() => bob.inbox.locks.length === 0);
  });

  it("releases locks when the owner disconnects", async () => {
    const server = await start();
    const room = "cs-lock-disconnect";
    const { alice, bob } = await pair(server, room);
    await enableProtection(alice.provider, alice.inbox);
    expect(
      (await acquireLock(alice.provider, alice.inbox, FILE_SESSION_LOCK_ID, "file")).ok
    ).toBe(true);
    await waitFor(() => bob.inbox.locks.length === 1);
    alice.destroy();
    const aliceIndex = clients.indexOf(alice);
    if (aliceIndex >= 0) {
      clients.splice(aliceIndex, 1);
    }
    await waitFor(() => bob.inbox.locks.length === 0);
    expect(server.getRoom(room)?.locks.list()).toHaveLength(0);
  });

  it("restores current lock state to a reconnecting collaborator", async () => {
    const server = await start();
    const room = "cs-lock-rejoin";
    const { alice, bob } = await pair(server, room);
    await enableProtection(alice.provider, alice.inbox);
    expect(
      (await acquireLock(alice.provider, alice.inbox, FILE_SESSION_LOCK_ID, "file")).ok
    ).toBe(true);
    bob.destroy();
    const bobIndex = clients.indexOf(bob);
    if (bobIndex >= 0) {
      clients.splice(bobIndex, 1);
    }
    const rejoined = track(connectClient(server.url, room));
    await waitForSync(rejoined.provider);
    await waitFor(() => rejoined.inbox.protectionEnabled && rejoined.inbox.locks.length === 1);
    expect(rejoined.inbox.locks[0]?.ownerId).toBe(alice.inbox.ownerId);
  });

  it("keeps same-name collaborators distinct for lock ownership", async () => {
    const server = await start();
    const { alice, bob } = await pair(server, "cs-lock-samename");
    publishLocalAwareness(alice.provider.awareness, "Bob", "#2563eb", null);
    publishLocalAwareness(bob.provider.awareness, "Bob", "#059669", null);
    await waitFor(
      () =>
        listCollaborators(alice.provider.awareness.getStates(), alice.ydoc, {
          excludeClientId: alice.provider.awareness.clientID
        }).some((item) => item.user.name === "Bob")
    );
    await enableProtection(alice.provider, alice.inbox);
    expect(
      (await acquireLock(alice.provider, alice.inbox, FILE_SESSION_LOCK_ID, "file")).ok
    ).toBe(true);
    expect(
      (await acquireLock(bob.provider, bob.inbox, FILE_SESSION_LOCK_ID, "file")).ok
    ).toBe(false);
    expect(alice.inbox.ownerId).not.toBe(bob.inbox.ownerId);
  });

  it("locks one project file without blocking another", async () => {
    const server = await start();
    const room = "cs-lock-multifile";
    const { alice, bob } = await pair(server, room);
    importLocalTree(alice.ydoc, [
      { path: "src/main.ts", kind: "file", content: "main" },
      { path: "src/utils.ts", kind: "file", content: "utils" }
    ]);
    await waitFor(() => Boolean(findEntryByPath(bob.ydoc, "src/main.ts")));
    await waitFor(
      () => getFileText(bob.ydoc, findEntryByPath(bob.ydoc, "src/main.ts")?.id ?? "")?.toString() === "main"
    );
    const mainId = findEntryByPath(alice.ydoc, "src/main.ts")?.id ?? "";
    const utilsId = findEntryByPath(alice.ydoc, "src/utils.ts")?.id ?? "";
    await enableProtection(alice.provider, alice.inbox);
    expect((await acquireLock(alice.provider, alice.inbox, mainId, "file")).ok).toBe(
      true
    );

    getFileText(bob.ydoc, utilsId)?.insert(0, "ok");
    await waitFor(
      () => getFileText(alice.ydoc, utilsId)?.toString() === "okutils"
    );

    const before = getFileText(alice.ydoc, mainId)?.toString();
    getFileText(bob.ydoc, mainId)?.insert(0, "HACK");
    await new Promise((resolve) => setTimeout(resolve, 400));
    await server.getRoom(room)?.waitForIdle();
    expect(getFileText(alice.ydoc, mainId)?.toString()).toBe(before);
  });

  it("keeps a lock on the stable file id after rename", async () => {
    const server = await start();
    const room = "cs-lock-rename";
    const { alice, bob } = await pair(server, room);
    importLocalTree(alice.ydoc, [
      { path: "src/main.ts", kind: "file", content: "main" }
    ]);
    await waitFor(() => Boolean(findEntryByPath(bob.ydoc, "src/main.ts")));
    const fileId = findEntryByPath(alice.ydoc, "src/main.ts")?.id ?? "";
    await enableProtection(alice.provider, alice.inbox);
    expect((await acquireLock(alice.provider, alice.inbox, fileId, "file")).ok).toBe(
      true
    );
    expect(renameEntry(alice.ydoc, "src/main.ts", "src/app.ts").ok).toBe(true);
    await waitFor(() => Boolean(findEntryByPath(bob.ydoc, "src/app.ts")));
    await waitFor(() => bob.inbox.locks[0]?.fileId === fileId);
    const before = getFileText(alice.ydoc, fileId)?.toString();
    getFileText(bob.ydoc, fileId)?.insert(0, "HACK");
    await new Promise((resolve) => setTimeout(resolve, 400));
    await server.getRoom(room)?.waitForIdle();
    expect(getFileText(alice.ydoc, fileId)?.toString()).toBe(before);
  });

  it("drops locks when the locked file is deleted by the owner", async () => {
    const server = await start();
    const room = "cs-lock-delete";
    const { alice, bob } = await pair(server, room);
    importLocalTree(alice.ydoc, [
      { path: "src/main.ts", kind: "file", content: "main" },
      { path: "src/utils.ts", kind: "file", content: "utils" }
    ]);
    await waitFor(() => Boolean(findEntryByPath(bob.ydoc, "src/main.ts")));
    const fileId = findEntryByPath(alice.ydoc, "src/main.ts")?.id ?? "";
    await enableProtection(alice.provider, alice.inbox);
    expect((await acquireLock(alice.provider, alice.inbox, fileId, "file")).ok).toBe(
      true
    );
    deleteEntry(alice.ydoc, "src/main.ts");
    await waitFor(() => alice.inbox.locks.length === 0);
    await waitFor(() => bob.inbox.locks.length === 0);
    expect(server.getRoom(room)?.locks.list()).toHaveLength(0);
  });

  it("clears in-memory locks after a server restart while preserving Yjs text", async () => {
    const store = new MemoryDocumentStore();
    const first = await startSyncServer({
      host: "127.0.0.1",
      port: 0,
      store
    });
    const room = "cs-lock-restart";
    const alice = track(connectClient(first.url, room));
    await waitForSync(alice.provider);
    alice.ytext.insert(0, "durable");
    await first.getRoom(room)?.waitForIdle();
    await enableProtection(alice.provider, alice.inbox);
    await acquireLock(alice.provider, alice.inbox, FILE_SESSION_LOCK_ID, "file");
    alice.destroy();
    clients.splice(0);
    await first.close();

    const second = await startSyncServer({
      host: "127.0.0.1",
      port: 0,
      store
    });
    closeServer = () => second.close();
    const bob = track(connectClient(second.url, room));
    await waitForSync(bob.provider);
    expect(bob.ytext.toString()).toBe("durable");
    expect(bob.inbox.protectionEnabled).toBe(false);
    expect(bob.inbox.locks).toHaveLength(0);
  });

  it("still publishes awareness while protection is enabled", async () => {
    const server = await start();
    const { alice, bob } = await pair(server, "cs-lock-awareness");
    alice.ytext.insert(0, "hello world");
    await waitForText(bob.ytext, "hello world");
    await enableProtection(alice.provider, alice.inbox);
    publishLocalAwareness(alice.provider.awareness, "Roshan", "#2563eb", null);
    await waitFor(() =>
      listCollaborators(bob.provider.awareness.getStates(), bob.ydoc, {
        excludeClientId: bob.provider.awareness.clientID
      }).some((item) => item.user.name === "Roshan")
    );
  });
});

describe("protected editing PostgreSQL compatibility", () => {
  let store: PostgresDocumentStore;
  let closeServer: (() => Promise<void>) | undefined;
  const clients: TestClient[] = [];

  beforeAll(async () => {
    await ensureTestPostgres(TEST_DATABASE_URL, repoRoot);
    store = await PostgresDocumentStore.connect(TEST_DATABASE_URL);
  }, 60_000);

  afterAll(async () => {
    await store?.close();
  });

  afterEach(async () => {
    for (const client of clients.splice(0)) {
      client.destroy();
    }
    if (closeServer) {
      await closeServer();
      closeServer = undefined;
    }
  });

  it("persists document text without persisting ephemeral locks", async () => {
    const room = `cs-lock-pg-${Date.now()}`;
    const first = await startSyncServer({
      host: "127.0.0.1",
      port: 0,
      store
    });
    const alice = connectClient(first.url, room);
    const inbox = hookLockInbox(alice.provider);
    clients.push(alice);
    await waitForSync(alice.provider);
    alice.ytext.insert(0, "postgres");
    await first.getRoom(room)?.waitForIdle();
    sendLock(alice.provider, { type: "enable" });
    await waitFor(() => inbox.protectionEnabled);
    await acquireLock(alice.provider, inbox, FILE_SESSION_LOCK_ID, "file");
    alice.destroy();
    clients.splice(0);
    await first.close();

    const second = await startSyncServer({
      host: "127.0.0.1",
      port: 0,
      store
    });
    closeServer = () => second.close();
    const bob = connectClient(second.url, room);
    const bobInbox = hookLockInbox(bob.provider);
    clients.push(bob);
    await waitForSync(bob.provider);
    expect(bob.ytext.toString()).toBe("postgres");
    expect(bobInbox.protectionEnabled).toBe(false);
    expect(second.getRoom(room)?.locks.list()).toHaveLength(0);
  });
});
