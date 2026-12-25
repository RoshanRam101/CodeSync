import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  VIRTUAL_RESUME_KEY,
  VirtualProjectStore,
  applySyncPlanToDisk,
  buildSyncPlan,
  checkoutEntries,
  collectLocalTextMap,
  compareProjectTrees,
  destinationIsEmpty,
  findEntryByPath,
  getFileText,
  importLocalTree,
  listVirtualChildren,
  parseVirtualResume,
  projectStats,
  renameEntry,
  sharedTextMap,
  uniqueEntriesByPath,
  writeSnapshotToDisk
} from "@codesync/shared";
import {
  PostgresDocumentStore,
  startSyncServer,
  type SyncServer
} from "@codesync/sync-server";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  connectClient,
  ensureTestPostgres,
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
});
