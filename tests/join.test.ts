import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  LOCAL_ORIGIN,
  VIRTUAL_RESUME_KEY,
  VirtualProjectStore,
  applySyncPlanToDisk,
  buildSyncPlan,
  checkoutEntries,
  collectLocalTextMap,
  compareProjectTrees,
  deleteEntry,
  destinationIsEmpty,
  findEntryByPath,
  findResumeWorkspaceFolder,
  getFileText,
  importLocalTree,
  listCollaborators,
  listVirtualChildren,
  parseProjectResume,
  parseVirtualResume,
  persistRemoteDelete,
  persistRemoteMove,
  persistRemoteTextFile,
  planRemoteTextPersist,
  planRestoredDiskHydration,
  projectStats,
  publishLocalAwareness,
  renameEntry,
  sharedTextMap,
  uniqueEntriesByPath,
  upsertFile,
  writeSnapshotToDisk
} from "@codesync/shared";
import {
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
  waitFor,
  waitForSync,
  type TestClient
} from "./helpers.js";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);
const TEST_DATABASE_URL =
  process.env.CODESYNC_TEST_DATABASE_URL ??
  "postgres://codesync:codesync@127.0.0.1:5432/codesync";

const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "codesync-join-"));
  tempDirs.push(dir);
  return dir;
}

describe("safe project joining", () => {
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
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  async function start(): Promise<SyncServer> {
    const server = await startSyncServer({
      accessControl: false,
      host: "127.0.0.1",
      port: 0,
      store
    });
    closeServer = () => server.close();
    return server;
  }

  function track(client: TestClient): TestClient {
    clients.push(client);
    return client;
  }

  function roomName(label: string): string {
    return `cs-join-${label}-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;
  }

  async function seedWebsite(server: SyncServer, room: string) {
    const alice = track(connectClient(server.url, room));
    const bob = track(connectClient(server.url, room));
    await waitForSync(alice.provider);
    await waitForSync(bob.provider);
    importLocalTree(alice.ydoc, [
      { path: "src", kind: "dir" },
      { path: "src/main.ts", kind: "file", content: "website main" },
      { path: "README.md", kind: "file", content: "# Website" }
    ]);
    await waitFor(() => Boolean(findEntryByPath(bob.ydoc, "src/main.ts")));
    return { alice, bob };
  }

  it("does not modify an unrelated local project when joining virtually", async () => {
    const server = await start();
    const calculator = await tempDir();
    await fs.mkdir(path.join(calculator, "src"), { recursive: true });
    await fs.writeFile(path.join(calculator, "src/main.ts"), "calculator");
    const { bob } = await seedWebsite(server, roomName("virtual"));

    expect(getFileText(bob.ydoc, findEntryByPath(bob.ydoc, "src/main.ts")!.id)?.toString()).toBe(
      "website main"
    );
    expect(await fs.readFile(path.join(calculator, "src/main.ts"), "utf8")).toBe(
      "calculator"
    );
    expect(projectStats(bob.ydoc).files).toBe(2);
  });

  it("keeps the unrelated folder unchanged after remote edits and leave", async () => {
    const server = await start();
    const calculator = await tempDir();
    await fs.mkdir(path.join(calculator, "src"), { recursive: true });
    await fs.writeFile(path.join(calculator, "src/main.ts"), "calculator");
    const { alice, bob } = await seedWebsite(server, roomName("leave"));
    const fileId = findEntryByPath(alice.ydoc, "src/main.ts")?.id ?? "";
    getFileText(alice.ydoc, fileId)?.insert(0, "edited ");
    await waitFor(() =>
      getFileText(bob.ydoc, fileId)?.toString()?.startsWith("edited ")
    );
    bob.destroy();
    expect(await fs.readFile(path.join(calculator, "src/main.ts"), "utf8")).toBe(
      "calculator"
    );
  });

  it("checkouts into an empty folder without touching the original project", async () => {
    const server = await start();
    const calculator = await tempDir();
    await fs.mkdir(path.join(calculator, "src"), { recursive: true });
    await fs.writeFile(path.join(calculator, "src/main.ts"), "calculator");
    const checkout = await tempDir();
    const { alice, bob } = await seedWebsite(server, roomName("checkout"));
    const result = await writeSnapshotToDisk(checkout, checkoutEntries(bob.ydoc));
    expect(result.ok).toBe(true);
    expect(await fs.readFile(path.join(checkout, "src/main.ts"), "utf8")).toBe(
      "website main"
    );
    expect(await fs.readFile(path.join(calculator, "src/main.ts"), "utf8")).toBe(
      "calculator"
    );

    const fileId = findEntryByPath(alice.ydoc, "src/main.ts")?.id ?? "";
    getFileText(alice.ydoc, fileId)?.insert(0, "live-");
    await waitFor(() =>
      getFileText(bob.ydoc, fileId)?.toString()?.startsWith("live-")
    );
    await writeSnapshotToDisk(await tempDir(), checkoutEntries(bob.ydoc));
    expect(await fs.readFile(path.join(calculator, "src/main.ts"), "utf8")).toBe(
      "calculator"
    );
  });

  it("refuses to checkout into an occupied folder", async () => {
    const occupied = await tempDir();
    await fs.writeFile(path.join(occupied, "keep.ts"), "nope");
    expect((await destinationIsEmpty(occupied)).ok).toBe(false);
    const result = await writeSnapshotToDisk(occupied, [
      { path: "src/main.ts", kind: "file", content: "website" }
    ]);
    expect(result.ok).toBe(false);
    expect(await fs.readFile(path.join(occupied, "keep.ts"), "utf8")).toBe("nope");
  });

  it("exports a snapshot that does not keep live-syncing", async () => {
    const server = await start();
    const exportDir = await tempDir();
    const { alice, bob } = await seedWebsite(server, roomName("export"));
    const exported = await writeSnapshotToDisk(exportDir, checkoutEntries(bob.ydoc));
    expect(exported.ok).toBe(true);
    const fileId = findEntryByPath(alice.ydoc, "src/main.ts")?.id ?? "";
    getFileText(alice.ydoc, fileId)?.insert(0, "after-export ");
    await waitFor(() =>
      getFileText(bob.ydoc, fileId)?.toString()?.startsWith("after-export ")
    );
    expect(await fs.readFile(path.join(exportDir, "src/main.ts"), "utf8")).toBe(
      "website main"
    );
  });

  it("preserves local-only files and keep-local conflicts", async () => {
    const dest = await tempDir();
    await fs.mkdir(path.join(dest, "src"));
    await fs.writeFile(path.join(dest, "src/main.ts"), "calculator");
    await fs.writeFile(path.join(dest, "src/local-only.ts"), "mine");
    const server = await start();
    const { bob } = await seedWebsite(server, roomName("conflict"));
    const local = await collectLocalTextMap(dest);
    const diff = compareProjectTrees(sharedTextMap(bob.ydoc), local);
    const plan = buildSyncPlan(
      diff,
      checkoutEntries(bob.ydoc),
      new Map([["src/main.ts", "keep-local"]]),
      true
    );
    const applied = await applySyncPlanToDisk(dest, plan);
    expect(applied.ok).toBe(true);
    expect(await fs.readFile(path.join(dest, "src/main.ts"), "utf8")).toBe(
      "calculator"
    );
    expect(await fs.readFile(path.join(dest, "src/local-only.ts"), "utf8")).toBe(
      "mine"
    );
    expect(await fs.readFile(path.join(dest, "README.md"), "utf8")).toBe(
      "# Website"
    );
    expect(getFileText(bob.ydoc, findEntryByPath(bob.ydoc, "src/main.ts")!.id)?.toString()).toBe(
      "website main"
    );
  });

  it("still synchronizes virtual-file edits through Yjs", async () => {
    const server = await start();
    const { alice, bob } = await seedWebsite(server, roomName("edit"));
    const fileId = findEntryByPath(bob.ydoc, "src/main.ts")?.id ?? "";
    getFileText(bob.ydoc, fileId)?.insert(0, "bob-");
    await waitFor(() =>
      getFileText(alice.ydoc, fileId)?.toString()?.startsWith("bob-")
    );
    expect(renameEntry(bob.ydoc, "src/main.ts", "src/app.ts").ok).toBe(true);
    await waitFor(() => findEntryByPath(alice.ydoc, "src/app.ts")?.id === fileId);
  });

  it("restores shared files after postgres restart without touching a local folder", async () => {
    const server = await start();
    const calculator = await tempDir();
    await fs.writeFile(path.join(calculator, "main.ts"), "calculator");
    const room = roomName("restart");
    await seedWebsite(server, room);
    for (const client of clients.splice(0)) {
      client.destroy();
    }
    await server.close();
    closeServer = undefined;
    const restarted = await startSyncServer({
      accessControl: false,
      host: "127.0.0.1",
      port: 0,
      store
    });
    closeServer = () => restarted.close();
    const bob = track(connectClient(restarted.url, room));
    await waitForSync(bob.provider);
    await waitFor(() => Boolean(findEntryByPath(bob.ydoc, "src/main.ts")));
    expect(getFileText(bob.ydoc, findEntryByPath(bob.ydoc, "src/main.ts")!.id)?.toString()).toBe(
      "website main"
    );
    expect(await fs.readFile(path.join(calculator, "main.ts"), "utf8")).toBe(
      "calculator"
    );
  });

  it("keeps the virtual root resolvable across a simulated extension reload", async () => {
    const server = await start();
    const calculator = await tempDir();
    await fs.mkdir(path.join(calculator, "src"), { recursive: true });
    await fs.writeFile(
      path.join(calculator, "src/main.ts"),
      'export function main() {\n    return "Calculator project - Bob";\n}\n'
    );
    const room = roomName("reload");
    const { alice, bob } = await seedWebsite(server, room);
    const store = new VirtualProjectStore();
    store.bind(room, bob.ydoc);
    expect(store.readDirectory("")).not.toBe("pending");
    const before = store.readDirectory("") as { name: string }[];
    expect(before.map((item) => item.name).sort()).toEqual(["README.md", "src"]);
    expect(store.readFile("src/main.ts")).toBe("website main");

    const resume = {
      sessionId: room,
      serverUrl: server.url.replace(/^http/, "ws"),
      displayName: "Bob"
    };
    expect(parseVirtualResume(resume)?.sessionId).toBe(room);

    store.unbind();
    store.markPending(room);
    expect(store.stat("")).toBe("pending-root");
    expect(store.readDirectory("")).toBe("pending");

    bob.destroy();
    const bobIndex = clients.indexOf(bob);
    if (bobIndex >= 0) {
      clients.splice(bobIndex, 1);
    }
    const reconnected = track(connectClient(server.url, room));
    await waitForSync(reconnected.provider);
    await waitFor(() => Boolean(findEntryByPath(reconnected.ydoc, "src/main.ts")));
    store.bind(room, reconnected.ydoc);
    const after = store.readDirectory("") as { name: string }[];
    expect(after.map((item) => item.name).sort()).toEqual(["README.md", "src"]);
    expect(store.readFile("src/main.ts")).toBe("website main");
    expect(store.readFile("src/utils.ts")).toBeNull();
    expect(
      listVirtualChildren(uniqueEntriesByPath(reconnected.ydoc), "src").map(
        (item) => item.name
      )
    ).toEqual(["main.ts"]);

    getFileText(
      reconnected.ydoc,
      findEntryByPath(reconnected.ydoc, "src/main.ts")!.id
    )?.insert(0, "virtual-");
    await waitFor(() =>
      getFileText(
        alice.ydoc,
        findEntryByPath(alice.ydoc, "src/main.ts")!.id
      )
        ?.toString()
        ?.startsWith("virtual-")
    );
    expect(await fs.readFile(path.join(calculator, "src/main.ts"), "utf8")).toContain(
      "Calculator project - Bob"
    );
    expect(VIRTUAL_RESUME_KEY).toBe("codesync.virtualResume");
  });

  it("persists remote edits onto checkout disk without an explicit save", async () => {
    const server = await start();
    const calculator = await tempDir();
    await fs.mkdir(path.join(calculator, "src"), { recursive: true });
    await fs.writeFile(path.join(calculator, "src/main.ts"), "calculator");
    const checkout = await tempDir();
    const { alice, bob } = await seedWebsite(server, roomName("persist"));
    expect((await writeSnapshotToDisk(checkout, checkoutEntries(bob.ydoc))).ok).toBe(
      true
    );

    const fileId = findEntryByPath(alice.ydoc, "src/main.ts")?.id ?? "";
    const ytext = getFileText(bob.ydoc, fileId);
    let localOriginWrites = 0;
    ytext?.observe((_event, transaction) => {
      if (transaction.origin === LOCAL_ORIGIN) {
        localOriginWrites += 1;
      }
    });

    getFileText(alice.ydoc, fileId)?.insert(0, "remote-");
    await waitFor(() =>
      getFileText(bob.ydoc, fileId)?.toString()?.startsWith("remote-")
    );
    const plan = planRemoteTextPersist({
      backing: "disk",
      scheme: "file",
      fileIsOpen: true,
      originIsLocal: false
    });
    expect(plan).toBe("save-open");
    expect(
      (
        await persistRemoteTextFile(
          checkout,
          "src/main.ts",
          getFileText(bob.ydoc, fileId)?.toString() ?? ""
        )
      ).ok
    ).toBe(true);
    expect(await fs.readFile(path.join(checkout, "src/main.ts"), "utf8")).toBe(
      "remote-website main"
    );
    expect(await fs.readFile(path.join(calculator, "src/main.ts"), "utf8")).toBe(
      "calculator"
    );
    expect(localOriginWrites).toBe(0);
  });

  it("coalesces rapid remote updates onto the latest checkout bytes", async () => {
    const server = await start();
    const checkout = await tempDir();
    const { alice, bob } = await seedWebsite(server, roomName("rapid"));
    expect((await writeSnapshotToDisk(checkout, checkoutEntries(bob.ydoc))).ok).toBe(
      true
    );
    const fileId = findEntryByPath(alice.ydoc, "src/main.ts")?.id ?? "";
    const pending = new Map<string, string>();
    let chain = Promise.resolve();
    const enqueue = (content: string): Promise<void> => {
      pending.set("src/main.ts", content);
      chain = chain.then(async () => {
        const latest = pending.get("src/main.ts");
        if (latest === undefined) {
          return;
        }
        pending.delete("src/main.ts");
        const result = await persistRemoteTextFile(checkout, "src/main.ts", latest);
        expect(result.ok).toBe(true);
      });
      return chain;
    };

    getFileText(alice.ydoc, fileId)?.insert(0, "one-");
    getFileText(alice.ydoc, fileId)?.insert(0, "two-");
    getFileText(alice.ydoc, fileId)?.insert(0, "three-");
    await waitFor(() =>
      getFileText(bob.ydoc, fileId)?.toString()?.startsWith("three-two-one-")
    );
    const latest = getFileText(bob.ydoc, fileId)?.toString() ?? "";
    void enqueue(latest);
    void enqueue("stale-should-not-win");
    void enqueue(latest);
    await chain;
    expect(await fs.readFile(path.join(checkout, "src/main.ts"), "utf8")).toBe(
      getFileText(bob.ydoc, fileId)?.toString()
    );
  });

  it("does not persist local typing until a remote accepted update arrives", async () => {
    const server = await start();
    const checkout = await tempDir();
    const { alice, bob } = await seedWebsite(server, roomName("interleave"));
    expect((await writeSnapshotToDisk(checkout, checkoutEntries(bob.ydoc))).ok).toBe(
      true
    );
    const fileId = findEntryByPath(alice.ydoc, "src/main.ts")?.id ?? "";
    getFileText(bob.ydoc, fileId)?.insert(0, "bob-");
    expect(
      planRemoteTextPersist({
        backing: "disk",
        scheme: "file",
        fileIsOpen: true,
        originIsLocal: true
      })
    ).toBe("skip");
    expect(await fs.readFile(path.join(checkout, "src/main.ts"), "utf8")).toBe(
      "website main"
    );
    await waitFor(() =>
      getFileText(alice.ydoc, fileId)?.toString()?.startsWith("bob-")
    );
    getFileText(alice.ydoc, fileId)?.insert(
      getFileText(alice.ydoc, fileId)?.length ?? 0,
      "-alice"
    );
    await waitFor(() =>
      getFileText(bob.ydoc, fileId)?.toString()?.endsWith("-alice") === true
    );
    expect(
      (
        await persistRemoteTextFile(
          checkout,
          "src/main.ts",
          getFileText(bob.ydoc, fileId)?.toString() ?? ""
        )
      ).ok
    ).toBe(true);
    expect(await fs.readFile(path.join(checkout, "src/main.ts"), "utf8")).toBe(
      getFileText(bob.ydoc, fileId)?.toString()
    );
  });

  it("persists remote create, rename, and delete onto the checkout", async () => {
    const server = await start();
    const checkout = await tempDir();
    const { alice, bob } = await seedWebsite(server, roomName("tree"));
    expect((await writeSnapshotToDisk(checkout, checkoutEntries(bob.ydoc))).ok).toBe(
      true
    );

    upsertFile(alice.ydoc, "src/new.ts", { content: "created" });
    await waitFor(() => Boolean(findEntryByPath(bob.ydoc, "src/new.ts")));
    expect(
      (await persistRemoteTextFile(checkout, "src/new.ts", "created")).ok
    ).toBe(true);
    expect(await fs.readFile(path.join(checkout, "src/new.ts"), "utf8")).toBe(
      "created"
    );

    const mainId = findEntryByPath(alice.ydoc, "src/main.ts")?.id ?? "";
    expect(renameEntry(alice.ydoc, "src/main.ts", "src/app.ts").ok).toBe(true);
    await waitFor(() => findEntryByPath(bob.ydoc, "src/app.ts")?.id === mainId);
    expect((await persistRemoteMove(checkout, "src/main.ts", "src/app.ts")).ok).toBe(
      true
    );
    expect(await fs.readFile(path.join(checkout, "src/app.ts"), "utf8")).toBe(
      "website main"
    );
    await expect(fs.readFile(path.join(checkout, "src/main.ts"), "utf8")).rejects.toThrow();

    expect(deleteEntry(alice.ydoc, "README.md").length).toBeGreaterThan(0);
    await waitFor(() => findEntryByPath(bob.ydoc, "README.md") === null);
    expect((await persistRemoteDelete(checkout, "README.md")).ok).toBe(true);
    await expect(fs.readFile(path.join(checkout, "README.md"), "utf8")).rejects.toThrow();
  });

  it("reports write failures without touching an unrelated folder", async () => {
    const server = await start();
    const calculator = await tempDir();
    await fs.mkdir(path.join(calculator, "src"), { recursive: true });
    await fs.writeFile(path.join(calculator, "src/main.ts"), "calculator");
    const checkout = await tempDir();
    const { bob } = await seedWebsite(server, roomName("write-fail"));
    expect((await writeSnapshotToDisk(checkout, checkoutEntries(bob.ydoc))).ok).toBe(
      true
    );
    await fs.rm(path.join(checkout, "src/main.ts"));
    await fs.mkdir(path.join(checkout, "src/main.ts"));
    const failed = await persistRemoteTextFile(checkout, "src/main.ts", "remote");
    expect(failed.ok).toBe(false);
    expect(failed.reason).toBeTruthy();
    expect(
      (await persistRemoteTextFile(checkout, "../escape.ts", "nope")).ok
    ).toBe(false);
    expect(await fs.readFile(path.join(calculator, "src/main.ts"), "utf8")).toBe(
      "calculator"
    );
  });

  it("persists accepted remote edits again after reconnect", async () => {
    const server = await start();
    const checkout = await tempDir();
    const room = roomName("reconnect");
    const { alice, bob } = await seedWebsite(server, room);
    expect((await writeSnapshotToDisk(checkout, checkoutEntries(bob.ydoc))).ok).toBe(
      true
    );
    const fileId = findEntryByPath(alice.ydoc, "src/main.ts")?.id ?? "";
    getFileText(alice.ydoc, fileId)?.insert(0, "before-");
    await waitFor(() =>
      getFileText(bob.ydoc, fileId)?.toString()?.startsWith("before-")
    );
    expect(
      (
        await persistRemoteTextFile(
          checkout,
          "src/main.ts",
          getFileText(bob.ydoc, fileId)?.toString() ?? ""
        )
      ).ok
    ).toBe(true);

    bob.destroy();
    const bobIndex = clients.indexOf(bob);
    if (bobIndex >= 0) {
      clients.splice(bobIndex, 1);
    }
    const reconnected = track(connectClient(server.url, room));
    await waitForSync(reconnected.provider);
    await waitFor(() =>
      getFileText(reconnected.ydoc, fileId)?.toString()?.startsWith("before-") ===
      true
    );
    getFileText(alice.ydoc, fileId)?.insert(0, "after-");
    await waitFor(() =>
      getFileText(reconnected.ydoc, fileId)?.toString()?.startsWith("after-") ===
      true
    );
    expect(
      (
        await persistRemoteTextFile(
          checkout,
          "src/main.ts",
          getFileText(reconnected.ydoc, fileId)?.toString() ?? ""
        )
      ).ok
    ).toBe(true);
    expect(await fs.readFile(path.join(checkout, "src/main.ts"), "utf8")).toBe(
      getFileText(reconnected.ydoc, fileId)?.toString()
    );
  });

  it("does not persist a protected-mode rejection onto checkout disk", async () => {
    const server = await start();
    const checkout = await tempDir();
    const room = roomName("lock-persist");
    const alice = track(connectClient(server.url, room));
    const bob = track(connectClient(server.url, room));
    const aliceInbox = hookLockInbox(alice.provider);
    const bobInbox = hookLockInbox(bob.provider);
    await waitForSync(alice.provider);
    await waitForSync(bob.provider);
    await waitFor(() => Boolean(aliceInbox.ownerId && bobInbox.ownerId));
    importLocalTree(alice.ydoc, [
      { path: "src", kind: "dir" },
      { path: "src/main.ts", kind: "file", content: "website main" }
    ]);
    await waitFor(() => Boolean(findEntryByPath(bob.ydoc, "src/main.ts")));
    expect((await writeSnapshotToDisk(checkout, checkoutEntries(bob.ydoc))).ok).toBe(
      true
    );

    await enableProtection(alice.provider, aliceInbox);
    await waitFor(() => bobInbox.protectionEnabled);
    const fileId = findEntryByPath(alice.ydoc, "src/main.ts")?.id ?? "";
    const acquired = await acquireLock(alice.provider, aliceInbox, fileId, "file");
    expect(acquired.ok).toBe(true);

    getFileText(bob.ydoc, fileId)?.insert(0, "rejected-");
    await server.getRoom(room)?.waitForIdle();
    expect(getFileText(alice.ydoc, fileId)?.toString()).toBe("website main");
    expect(await fs.readFile(path.join(checkout, "src/main.ts"), "utf8")).toBe(
      "website main"
    );
    expect(
      planRemoteTextPersist({
        backing: "disk",
        scheme: "file",
        fileIsOpen: true,
        originIsLocal: false
      })
    ).toBe("save-open");
  });

  it("does not write disk for virtual workspaces or export snapshots", async () => {
    const server = await start();
    const calculator = await tempDir();
    await fs.mkdir(path.join(calculator, "src"), { recursive: true });
    await fs.writeFile(path.join(calculator, "src/main.ts"), "calculator");
    const exportDir = await tempDir();
    const { alice, bob } = await seedWebsite(server, roomName("virtual-export"));
    expect((await writeSnapshotToDisk(exportDir, checkoutEntries(bob.ydoc))).ok).toBe(
      true
    );
    expect(
      planRemoteTextPersist({
        backing: "virtual",
        scheme: "codesync",
        fileIsOpen: true,
        originIsLocal: false
      })
    ).toBe("skip");

    const fileId = findEntryByPath(alice.ydoc, "src/main.ts")?.id ?? "";
    getFileText(alice.ydoc, fileId)?.insert(0, "live-");
    await waitFor(() =>
      getFileText(bob.ydoc, fileId)?.toString()?.startsWith("live-")
    );
    expect(await fs.readFile(path.join(calculator, "src/main.ts"), "utf8")).toBe(
      "calculator"
    );
    expect(await fs.readFile(path.join(exportDir, "src/main.ts"), "utf8")).toBe(
      "website main"
    );
  });

  it("restores a Create Local Copy session after a simulated workspace reload", async () => {
    const server = await start();
    const calculator = await tempDir();
    await fs.mkdir(path.join(calculator, "src"), { recursive: true });
    await fs.writeFile(path.join(calculator, "src/main.ts"), "calculator");
    const checkout = await tempDir();
    const room = roomName("checkout-reload");
    const { alice, bob } = await seedWebsite(server, room);
    expect((await writeSnapshotToDisk(checkout, checkoutEntries(bob.ydoc))).ok).toBe(
      true
    );
    await fs.writeFile(path.join(checkout, "src/main.ts"), "bob-local-edit");

    const resumePayload = {
      sessionId: room,
      serverUrl: server.url.replace(/^http/, "ws"),
      displayName: "Bob",
      joinMode: "checkout" as const,
      rootUri: pathToFileURL(checkout).href
    };
    const resume = parseProjectResume(resumePayload);
    expect(resume?.joinMode).toBe("checkout");
    expect(resume?.sessionId).toBe(room);

    const folders = [
      { scheme: "file", authority: "", uri: pathToFileURL(calculator).href },
      { scheme: "file", authority: "", uri: pathToFileURL(checkout).href }
    ];
    expect(findResumeWorkspaceFolder(folders, resume!)?.uri).toBe(
      pathToFileURL(checkout).href
    );
    expect(
      findResumeWorkspaceFolder(
        [{ scheme: "file", authority: "", uri: pathToFileURL(calculator).href }],
        resume!
      )
    ).toBeUndefined();

    bob.destroy();
    const bobIndex = clients.indexOf(bob);
    if (bobIndex >= 0) {
      clients.splice(bobIndex, 1);
    }

    const existing = await collectLocalTextMap(checkout);
    const reconnected = track(connectClient(server.url, room));
    await waitForSync(reconnected.provider);
    await waitFor(() => Boolean(findEntryByPath(reconnected.ydoc, "src/main.ts")));
    const restore = planRestoredDiskHydration(
      reconnected.ydoc,
      new Set(["src", "src/main.ts", "README.md"])
    );
    expect(restore.find((item) => item.path === "src/main.ts")?.type).toBe("skip");
    expect(restore.find((item) => item.path === "README.md")?.type).toBe("skip");
    expect(existing.get("src/main.ts")).toBe("bob-local-edit");
    expect(await fs.readFile(path.join(checkout, "src/main.ts"), "utf8")).toBe(
      "bob-local-edit"
    );
    expect(await fs.readFile(path.join(calculator, "src/main.ts"), "utf8")).toBe(
      "calculator"
    );

    publishLocalAwareness(
      reconnected.provider.awareness,
      "Bob",
      "#3b82f6",
      null,
      findEntryByPath(reconnected.ydoc, "src/main.ts")?.id
    );
    publishLocalAwareness(alice.provider.awareness, "Roshan", "#ef4444", null);
    await waitFor(() =>
      listCollaborators(alice.provider.awareness.getStates(), alice.ydoc, {
        excludeClientId: alice.provider.awareness.clientID
      }).some((item) => item.user.name === "Bob")
    );
    expect(resume?.sessionId).toBe(room);

    const fileId = findEntryByPath(alice.ydoc, "src/main.ts")?.id ?? "";
    getFileText(alice.ydoc, fileId)?.insert(0, "remote-");
    await waitFor(() =>
      getFileText(reconnected.ydoc, fileId)?.toString()?.startsWith("remote-")
    );
    expect(
      (
        await persistRemoteTextFile(
          checkout,
          "src/main.ts",
          getFileText(reconnected.ydoc, fileId)?.toString() ?? ""
        )
      ).ok
    ).toBe(true);
    expect(await fs.readFile(path.join(checkout, "src/main.ts"), "utf8")).toContain(
      "remote-"
    );

    getFileText(reconnected.ydoc, fileId)?.insert(
      getFileText(reconnected.ydoc, fileId)?.length ?? 0,
      "-from-bob"
    );
    await waitFor(() =>
      getFileText(alice.ydoc, fileId)?.toString()?.endsWith("-from-bob") === true
    );

    const afterLeave = parseProjectResume(undefined);
    expect(afterLeave).toBeNull();
    const rejoined = parseProjectResume({
      ...resumePayload,
      displayName: "Bob"
    });
    expect(rejoined?.sessionId).toBe(room);
    expect(VIRTUAL_RESUME_KEY).toBe("codesync.virtualResume");
  });

  it("restores Sync Existing Folder metadata and keep-local paths", async () => {
    const dest = await tempDir();
    await fs.mkdir(path.join(dest, "src"));
    await fs.writeFile(path.join(dest, "src/main.ts"), "calculator");
    const resume = parseProjectResume({
      sessionId: "cs-aabbccdd",
      serverUrl: "ws://127.0.0.1:1234",
      displayName: "Bob",
      joinMode: "sync-folder",
      rootUri: pathToFileURL(dest).href,
      unsyncedPaths: ["src/main.ts"]
    });
    expect(resume?.joinMode).toBe("sync-folder");
    const folders = [
      { scheme: "file", authority: "", uri: pathToFileURL(dest).href }
    ];
    expect(findResumeWorkspaceFolder(folders, resume!)?.uri).toBe(
      pathToFileURL(dest).href
    );
    const doc = (await seedWebsite(await start(), roomName("sync-resume"))).bob
      .ydoc;
    const actions = planRestoredDiskHydration(
      doc,
      new Set(["src", "src/main.ts"]),
      new Set(resume?.unsyncedPaths ?? [])
    );
    expect(actions.find((item) => item.path === "src/main.ts")?.type).toBe("skip");
    expect(await fs.readFile(path.join(dest, "src/main.ts"), "utf8")).toBe(
      "calculator"
    );
  });
});
