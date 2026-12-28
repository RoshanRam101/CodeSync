import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  FILE_SESSION_LOCK_ID,
  encodeRange,
  deleteEntry,
  findEntryById,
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
  requestFsOp,
  sendLock,
  waitFor,
  waitForSync,
  waitForText,
  type LockInbox,
  type TestClient
} from "./helpers.js";
import { ProjectTree } from "./projectFs.js";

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
      accessControl: false,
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
      accessControl: false,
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
      accessControl: false,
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
      accessControl: false,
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
      accessControl: false,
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

  it("recovers a locked-file rename from PostgreSQL", async () => {
    const room = `cs-lock-pg-rename-${Date.now()}`;
    const first = await startSyncServer({
      accessControl: false,
      host: "127.0.0.1",
      port: 0,
      store
    });
    const alice = connectClient(first.url, room);
    const bob = connectClient(first.url, room);
    const aliceInbox = hookLockInbox(alice.provider);
    clients.push(alice, bob);
    await waitForSync(alice.provider);
    await waitForSync(bob.provider);
    importLocalTree(alice.ydoc, [
      { path: "src/main.ts", kind: "file", content: "persist-rename" }
    ]);
    await waitFor(() => Boolean(findEntryByPath(bob.ydoc, "src/main.ts")));
    const fileId = findEntryByPath(alice.ydoc, "src/main.ts")?.id ?? "";
    sendLock(alice.provider, { type: "enable" });
    await waitFor(() => aliceInbox.protectionEnabled);
    expect((await acquireLock(alice.provider, aliceInbox, fileId, "file")).ok).toBe(
      true
    );
    expect(
      (await requestFsOp(alice.provider, aliceInbox, "rename", "src/main.ts", "src/app.ts"))
        .ok
    ).toBe(true);
    await waitFor(() => findEntryByPath(alice.ydoc, "src/app.ts")?.id === fileId);
    await first.getRoom(room)?.waitForIdle();
    alice.destroy();
    bob.destroy();
    clients.splice(0);
    await first.close();

    const second = await startSyncServer({
      accessControl: false,
      host: "127.0.0.1",
      port: 0,
      store
    });
    closeServer = () => second.close();
    const rejoined = connectClient(second.url, room);
    clients.push(rejoined);
    await waitForSync(rejoined.provider);
    expect(findEntryByPath(rejoined.ydoc, "src/app.ts")?.id).toBe(fileId);
    expect(findEntryByPath(rejoined.ydoc, "src/main.ts")).toBeNull();
    expect(getFileText(rejoined.ydoc, fileId)?.toString()).toBe("persist-rename");
    expect(second.getRoom(room)?.locks.list()).toHaveLength(0);
  });
});

describe("locked-file rename and move WebSocket integration", () => {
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

  async function start(): Promise<SyncServer> {
    const server = await startSyncServer({
      accessControl: false,
      host: "127.0.0.1",
      port: 0,
      store: new MemoryDocumentStore()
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

  async function seedLockedFile(
    server: SyncServer,
    room: string,
    pathName = "src/main.ts"
  ) {
    const { alice, bob } = await pair(server, room);
    importLocalTree(alice.ydoc, [
      { path: pathName, kind: "file", content: "AAAA\nBBBB\nCCCC" },
      { path: "src/utils.ts", kind: "file", content: "utils" }
    ]);
    await waitFor(() => Boolean(findEntryByPath(bob.ydoc, pathName)));
    const fileId = findEntryByPath(alice.ydoc, pathName)?.id ?? "";
    await enableProtection(alice.provider, alice.inbox);
    expect((await acquireLock(alice.provider, alice.inbox, fileId, "file")).ok).toBe(
      true
    );
    await waitFor(() => bob.inbox.locks.some((lock) => lock.fileId === fileId));
    return { alice, bob, fileId };
  }

  it("rejects a non-owner rename and keeps both trees on the original path", async () => {
    const server = await start();
    const room = "cs-lock-peer-rename";
    const { alice, bob, fileId } = await seedLockedFile(server, room);
    const aliceTree = new ProjectTree(alice.ydoc);
    const bobTree = new ProjectTree(bob.ydoc);

    const local = bobTree.exploreRename("src/main.ts", "src/app.ts", false);
    expect(local.reverted).toBe(true);
    const denied = await requestFsOp(
      bob.provider,
      bob.inbox,
      "rename",
      "src/main.ts",
      "src/app.ts"
    );
    expect(denied.ok).toBe(false);

    await new Promise((resolve) => setTimeout(resolve, 300));
    await server.getRoom(room)?.waitForIdle();
    aliceTree.pull();
    bobTree.pull();

    expect(findEntryByPath(alice.ydoc, "src/main.ts")?.id).toBe(fileId);
    expect(findEntryByPath(bob.ydoc, "src/main.ts")?.id).toBe(fileId);
    expect(findEntryByPath(alice.ydoc, "src/app.ts")).toBeNull();
    expect(findEntryByPath(bob.ydoc, "src/app.ts")).toBeNull();
    expect(findEntryById(server.getRoom(room)!.doc, fileId)?.path).toBe(
      "src/main.ts"
    );
    expect(aliceTree.files.has("src/main.ts")).toBe(true);
    expect(bobTree.files.has("src/main.ts")).toBe(true);
    expect(aliceTree.files.has("src/app.ts")).toBe(false);
    expect(bobTree.files.has("src/app.ts")).toBe(false);
    expect(bob.inbox.locks[0]?.fileId).toBe(fileId);
  });

  it("blocks non-owner move and delete, then allows them after unlock", async () => {
    const server = await start();
    const room = "cs-lock-peer-move";
    const { alice, bob, fileId } = await seedLockedFile(server, room);

    expect(
      (await requestFsOp(bob.provider, bob.inbox, "rename", "src/main.ts", "lib/main.ts")).ok
    ).toBe(false);
    expect(
      (await requestFsOp(bob.provider, bob.inbox, "delete", "src/main.ts")).ok
    ).toBe(false);
    expect(findEntryByPath(alice.ydoc, "src/main.ts")?.id).toBe(fileId);
    expect(findEntryByPath(bob.ydoc, "src/main.ts")?.id).toBe(fileId);

    expect(
      (await requestFsOp(alice.provider, alice.inbox, "rename", "src/main.ts", "lib/main.ts")).ok
    ).toBe(true);
    await waitFor(() => findEntryByPath(bob.ydoc, "lib/main.ts")?.id === fileId);
    expect(bob.inbox.locks[0]?.fileId).toBe(fileId);

    const lockId = alice.inbox.locks[0]?.lockId ?? "";
    sendLock(alice.provider, { type: "release", lockId });
    await waitFor(() => bob.inbox.locks.length === 0);

    getFileText(bob.ydoc, fileId)?.insert(0, "post-");
    await waitFor(() => getFileText(alice.ydoc, fileId)?.toString()?.startsWith("post-"));

    expect(
      (await requestFsOp(bob.provider, bob.inbox, "delete", "lib/main.ts")).ok
    ).toBe(true);
    await waitFor(() => findEntryByPath(alice.ydoc, "lib/main.ts") === null);
  });

  it("allows rename while a range lock is held", async () => {
    const server = await start();
    const { alice, bob } = await pair(server, "cs-lock-range-rename");
    importLocalTree(alice.ydoc, [
      { path: "src/main.ts", kind: "file", content: "AAAA\nBBBB\nCCCC" }
    ]);
    await waitFor(() => Boolean(findEntryByPath(bob.ydoc, "src/main.ts")));
    const fileId = findEntryByPath(alice.ydoc, "src/main.ts")?.id ?? "";
    const ytext = getFileText(alice.ydoc, fileId);
    await enableProtection(alice.provider, alice.inbox);
    expect(
      (
        await acquireLock(
          alice.provider,
          alice.inbox,
          fileId,
          "range",
          encodeRange(ytext!, 5, 9)
        )
      ).ok
    ).toBe(true);

    expect(
      (
        await requestFsOp(
          bob.provider,
          bob.inbox,
          "rename",
          "src/main.ts",
          "src/renamed.ts"
        )
      ).ok
    ).toBe(true);
    await waitFor(() => findEntryByPath(alice.ydoc, "src/renamed.ts")?.id === fileId);
    expect(findEntryByPath(bob.ydoc, "src/renamed.ts")?.id).toBe(fileId);

    const before = getFileText(alice.ydoc, fileId)?.toString();
    getFileText(bob.ydoc, fileId)?.delete(5, 4);
    await new Promise((resolve) => setTimeout(resolve, 400));
    await server.getRoom("cs-lock-range-rename")?.waitForIdle();
    expect(getFileText(alice.ydoc, fileId)?.toString()).toBe(before);

    getFileText(bob.ydoc, fileId)?.insert(getFileText(bob.ydoc, fileId)!.length, "Z");
    await waitFor(() => getFileText(alice.ydoc, fileId)?.toString()?.endsWith("Z"));
    expect(
      (await requestFsOp(bob.provider, bob.inbox, "delete", "src/renamed.ts")).ok
    ).toBe(false);
    expect(findEntryByPath(alice.ydoc, "src/renamed.ts")?.id).toBe(fileId);
  });

  it("resolves concurrent rename and lock acquisition onto the same file id", async () => {
    const server = await start();
    const { alice, bob } = await pair(server, "cs-lock-rename-race");
    importLocalTree(alice.ydoc, [
      { path: "src/main.ts", kind: "file", content: "main" }
    ]);
    await waitFor(() => Boolean(findEntryByPath(bob.ydoc, "src/main.ts")));
    const fileId = findEntryByPath(alice.ydoc, "src/main.ts")?.id ?? "";
    await enableProtection(alice.provider, alice.inbox);

    const [granted, renamed] = await Promise.all([
      acquireLock(alice.provider, alice.inbox, fileId, "file"),
      requestFsOp(bob.provider, bob.inbox, "rename", "src/main.ts", "src/app.ts")
    ]);
    expect(granted.ok).toBe(true);
    await waitFor(() => bob.inbox.locks.some((lock) => lock.fileId === fileId));
    const alicePath = findEntryById(alice.ydoc, fileId)?.path;
    const bobPath = findEntryById(bob.ydoc, fileId)?.path;
    const serverPath = findEntryById(server.getRoom("cs-lock-rename-race")!.doc, fileId)
      ?.path;
    expect(alicePath).toBe(bobPath);
    expect(bobPath).toBe(serverPath);
    expect(alicePath === "src/main.ts" || alicePath === "src/app.ts").toBe(true);
    if (!renamed.ok) {
      expect(alicePath).toBe("src/main.ts");
    }
  });

  it("picks one winner when two clients rename the same unlocked file", async () => {
    const server = await start();
    const { alice, bob } = await pair(server, "cs-lock-rename-conflict");
    importLocalTree(alice.ydoc, [
      { path: "src/main.ts", kind: "file", content: "main" }
    ]);
    await waitFor(() => Boolean(findEntryByPath(bob.ydoc, "src/main.ts")));
    const fileId = findEntryByPath(alice.ydoc, "src/main.ts")?.id ?? "";
    await enableProtection(alice.provider, alice.inbox);

    const [aliceRename, bobRename] = await Promise.all([
      requestFsOp(alice.provider, alice.inbox, "rename", "src/main.ts", "src/a.ts"),
      requestFsOp(bob.provider, bob.inbox, "rename", "src/main.ts", "src/b.ts")
    ]);
    expect(aliceRename.ok !== bobRename.ok).toBe(true);
    await waitFor(() => {
      const path = findEntryById(alice.ydoc, fileId)?.path;
      return path === "src/a.ts" || path === "src/b.ts";
    });
    const winner =
      findEntryById(server.getRoom("cs-lock-rename-conflict")!.doc, fileId)?.path;
    expect(winner === "src/a.ts" || winner === "src/b.ts").toBe(true);
    await waitFor(() => findEntryById(alice.ydoc, fileId)?.path === winner);
    await waitFor(() => findEntryById(bob.ydoc, fileId)?.path === winner);
    expect(findEntryByPath(alice.ydoc, winner === "src/a.ts" ? "src/b.ts" : "src/a.ts")).toBeNull();
    expect(findEntryByPath(bob.ydoc, winner === "src/a.ts" ? "src/b.ts" : "src/a.ts")).toBeNull();
  });

  it("rejects renaming a parent folder that contains a whole-file lock", async () => {
    const server = await start();
    const { alice, bob, fileId } = await seedLockedFile(server, "cs-lock-folder-rename");
    expect(
      (await requestFsOp(bob.provider, bob.inbox, "rename", "src", "lib")).ok
    ).toBe(false);
    expect(findEntryByPath(alice.ydoc, "src/main.ts")?.id).toBe(fileId);
    expect(findEntryByPath(bob.ydoc, "src/main.ts")?.id).toBe(fileId);
    expect(findEntryByPath(alice.ydoc, "lib/main.ts")).toBeNull();
  });

  it("rejects deleting a parent folder that contains a range lock", async () => {
    const server = await start();
    const { alice, bob } = await pair(server, "cs-lock-folder-range-delete");
    importLocalTree(alice.ydoc, [
      { path: "src/main.ts", kind: "file", content: "AAAA\nBBBB\nCCCC" }
    ]);
    await waitFor(() => Boolean(findEntryByPath(bob.ydoc, "src/main.ts")));
    const fileId = findEntryByPath(alice.ydoc, "src/main.ts")?.id ?? "";
    const ytext = getFileText(alice.ydoc, fileId);
    await enableProtection(alice.provider, alice.inbox);
    expect(
      (
        await acquireLock(
          alice.provider,
          alice.inbox,
          fileId,
          "range",
          encodeRange(ytext!, 5, 9)
        )
      ).ok
    ).toBe(true);
    expect(
      (await requestFsOp(bob.provider, bob.inbox, "delete", "src")).ok
    ).toBe(false);
    expect(findEntryByPath(alice.ydoc, "src/main.ts")?.id).toBe(fileId);
  });

  it("reverts a local-first rename that the manifest rejects", async () => {
    const server = await start();
    const { alice, bob } = await pair(server, "cs-lock-rename-occupied");
    importLocalTree(alice.ydoc, [
      { path: "a.ts", kind: "file", content: "aaa" },
      { path: "b.ts", kind: "file", content: "bbb" }
    ]);
    await waitFor(() => Boolean(findEntryByPath(bob.ydoc, "b.ts")));
    const bobTree = new ProjectTree(bob.ydoc);
    const aliceTree = new ProjectTree(alice.ydoc);
    const result = bobTree.localRename("a.ts", "b.ts");
    expect(result.ok).toBe(false);
    expect(result.reverted).toBe(true);
    expect(bobTree.files.has("a.ts")).toBe(true);
    expect(bobTree.files.get("b.ts")).toBe("bbb");
    await new Promise((resolve) => setTimeout(resolve, 200));
    aliceTree.pull();
    expect(findEntryByPath(alice.ydoc, "a.ts")).not.toBeNull();
    expect(findEntryByPath(alice.ydoc, "b.ts")).not.toBeNull();
    expect(findEntryByPath(bob.ydoc, "a.ts")).not.toBeNull();
  });

  it("restores lock state and the new path after reconnect", async () => {
    const server = await start();
    const room = "cs-lock-rename-rejoin";
    const { alice, bob, fileId } = await seedLockedFile(server, room);
    expect(
      (
        await requestFsOp(
          alice.provider,
          alice.inbox,
          "rename",
          "src/main.ts",
          "src/app.ts"
        )
      ).ok
    ).toBe(true);
    await waitFor(() => findEntryByPath(bob.ydoc, "src/app.ts")?.id === fileId);
    bob.destroy();
    const bobIndex = clients.indexOf(bob);
    if (bobIndex >= 0) {
      clients.splice(bobIndex, 1);
    }
    const rejoined = track(connectClient(server.url, room));
    await waitForSync(rejoined.provider);
    await waitFor(
      () =>
        rejoined.inbox.protectionEnabled &&
        rejoined.inbox.locks.some((lock) => lock.fileId === fileId)
    );
    expect(findEntryByPath(rejoined.ydoc, "src/app.ts")?.id).toBe(fileId);
    expect(findEntryByPath(rejoined.ydoc, "src/main.ts")).toBeNull();
  });

  it("still renames and deletes when protection is disabled", async () => {
    const server = await start();
    const { alice, bob } = await pair(server, "cs-lock-rename-unprotected");
    importLocalTree(alice.ydoc, [
      { path: "src/main.ts", kind: "file", content: "main" }
    ]);
    await waitFor(() => Boolean(findEntryByPath(bob.ydoc, "src/main.ts")));
    expect(alice.inbox.protectionEnabled).toBe(false);
    const fileId = findEntryByPath(alice.ydoc, "src/main.ts")?.id ?? "";
    expect(renameEntry(bob.ydoc, "src/main.ts", "src/app.ts").ok).toBe(true);
    await waitFor(() => findEntryByPath(alice.ydoc, "src/app.ts")?.id === fileId);
    deleteEntry(alice.ydoc, "src/app.ts");
    await waitFor(() => findEntryByPath(bob.ydoc, "src/app.ts") === null);
  });
});
