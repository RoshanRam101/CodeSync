import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CONTENTS_MAP,
  DEFAULT_EXCLUSIONS,
  encodeCursor,
  findEntryByPath,
  getFileText,
  importLocalTree,
  deleteEntry,
  listCollaborators,
  listEntries,
  matchExclude,
  normalizeRelativePath,
  projectPreview,
  publishLocalAwareness,
  renameEntry,
  sessionKind,
  uniqueEntriesByPath,
  upsertDir,
  upsertFile,
  YTEXT_FIELD
} from "@codesync/shared";
import {
  PostgresDocumentStore,
  startSyncServer,
  type SyncServer
} from "@codesync/sync-server";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  connectClient,
  ensureTestPostgres,
  waitFor,
  waitForSync,
  waitForText,
  type TestClient
} from "./helpers.js";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);
const TEST_DATABASE_URL =
  process.env.CODESYNC_TEST_DATABASE_URL ??
  "postgres://codesync:codesync@127.0.0.1:5432/codesync";

describe("project collaboration", () => {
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

  function sessionId(label: string): string {
    return `cs-proj-${label}-${Math.random().toString(36).slice(2, 10)}`;
  }

  async function waitUntilServerHasPath(
    server: SyncServer,
    room: string,
    relative: string
  ): Promise<void> {
    await waitFor(
      () => findEntryByPath(server.getRoom(room)?.doc ?? new Y.Doc(), relative) !== null,
      8_000,
      `Timed out waiting for server room ${room} to contain ${relative}`
    );
    await server.getRoom(room)?.waitForIdle();
  }

  async function waitUntilServerText(
    server: SyncServer,
    room: string,
    expected: string
  ): Promise<void> {
    await waitFor(
      () =>
        server.getRoom(room)?.doc.getText(YTEXT_FIELD).toString() === expected,
      8_000,
      `Timed out waiting for server room ${room} text`
    );
    await server.getRoom(room)?.waitForIdle();
  }

  async function waitForPath(
    ydoc: Y.Doc,
    relative: string,
    timeoutMs = 8_000
  ): Promise<void> {
    await waitFor(
      () => findEntryByPath(ydoc, relative) !== null,
      timeoutMs,
      `Timed out waiting for path ${relative}`
    );
  }

  async function waitForFileText(
    ydoc: Y.Doc,
    relative: string,
    expected: string,
    timeoutMs = 8_000
  ): Promise<void> {
    await waitFor(
      () => {
        const entry = findEntryByPath(ydoc, relative);
        if (!entry) {
          return false;
        }
        return getFileText(ydoc, entry.id)?.toString() === expected;
      },
      timeoutMs,
      `Timed out waiting for ${relative} to equal ${JSON.stringify(expected)}`
    );
  }

  function seedProject(ydoc: Y.Doc): void {
    importLocalTree(ydoc, [
      { path: "README.md", kind: "file", content: "# App\n" },
      { path: "package.json", kind: "file", content: "{\"name\":\"app\"}\n" },
      { path: "src", kind: "dir" },
      { path: "src/main.ts", kind: "file", content: "export const n = 1;\n" },
      { path: "src/utils.ts", kind: "file", content: "export const u = 2;\n" },
      {
        path: "src/components",
        kind: "dir"
      },
      {
        path: "src/components/Button.tsx",
        kind: "file",
        content: "export const Button = () => null;\n"
      }
    ]);
  }

  it("creates a project session and persists the initial import", async () => {
    const room = sessionId("create");
    const server = await start();
    const alice = track(connectClient(server.url, room));
    await waitForSync(alice.provider);
    seedProject(alice.ydoc);
    await waitForPath(alice.ydoc, "src/main.ts");
    await waitUntilServerHasPath(server, room, "src/main.ts");

    expect(sessionKind(alice.ydoc)).toBe("project");
    expect(uniqueEntriesByPath(alice.ydoc).map((entry) => entry.path)).toEqual(
      expect.arrayContaining([
        "README.md",
        "package.json",
        "src",
        "src/main.ts",
        "src/utils.ts",
        "src/components",
        "src/components/Button.tsx"
      ])
    );
    expect(projectPreview(alice.ydoc)).toContain("f src/main.ts");
    expect(server.getRoom(room)?.stats().kind).toBe("project");
  });

  it("reconstructs the project for a late joiner", async () => {
    const room = sessionId("late");
    const server = await start();
    const alice = track(connectClient(server.url, room));
    await waitForSync(alice.provider);
    seedProject(alice.ydoc);
    await waitUntilServerHasPath(server, room, "src/main.ts");

    const bob = track(connectClient(server.url, room));
    await waitForSync(bob.provider);
    await waitForFileText(bob.ydoc, "src/main.ts", "export const n = 1;\n");
    expect(findEntryByPath(bob.ydoc, "src/utils.ts")?.id).toBe(
      findEntryByPath(alice.ydoc, "src/utils.ts")?.id
    );
    expect(sessionKind(bob.ydoc)).toBe("project");
  });

  it("synchronizes independent files without mixing their text", async () => {
    const room = sessionId("independent");
    const server = await start();
    const alice = track(connectClient(server.url, room));
    const bob = track(connectClient(server.url, room));
    await waitForSync(alice.provider);
    await waitForSync(bob.provider);
    seedProject(alice.ydoc);
    await waitForFileText(bob.ydoc, "src/main.ts", "export const n = 1;\n");

    const mainId = findEntryByPath(alice.ydoc, "src/main.ts")?.id ?? "";
    const utilsId = findEntryByPath(bob.ydoc, "src/utils.ts")?.id ?? "";
    getFileText(alice.ydoc, mainId)?.insert(0, "// roshan\n");
    getFileText(bob.ydoc, utilsId)?.insert(0, "// bob\n");

    await waitForFileText(bob.ydoc, "src/main.ts", "// roshan\nexport const n = 1;\n");
    await waitForFileText(alice.ydoc, "src/utils.ts", "// bob\nexport const u = 2;\n");
  });

  it("merges concurrent edits to the same file", async () => {
    const room = sessionId("same-file");
    const server = await start();
    const alice = track(connectClient(server.url, room));
    const bob = track(connectClient(server.url, room));
    await waitForSync(alice.provider);
    await waitForSync(bob.provider);
    importLocalTree(alice.ydoc, [
      { path: "src/main.ts", kind: "file", content: "AAAA\nBBBB\n" }
    ]);
    await waitForFileText(bob.ydoc, "src/main.ts", "AAAA\nBBBB\n");

    const aText = getFileText(
      alice.ydoc,
      findEntryByPath(alice.ydoc, "src/main.ts")?.id ?? ""
    );
    const bText = getFileText(
      bob.ydoc,
      findEntryByPath(bob.ydoc, "src/main.ts")?.id ?? ""
    );
    aText?.insert(0, "R");
    bText?.insert(bText.length, "K");

    await waitFor(
      () =>
        aText?.toString() === bText?.toString() &&
        (aText?.toString().includes("R") ?? false) &&
        (aText?.toString().includes("K") ?? false)
    );
    expect(aText?.toString()).toBe(bText?.toString());
  });

  it("propagates file creation, rename, move, and deletion", async () => {
    const room = sessionId("fs-ops");
    const server = await start();
    const alice = track(connectClient(server.url, room));
    const bob = track(connectClient(server.url, room));
    await waitForSync(alice.provider);
    await waitForSync(bob.provider);
    seedProject(alice.ydoc);
    await waitForPath(bob.ydoc, "src/main.ts");

    upsertFile(alice.ydoc, "src/new.ts", { content: "created\n" });
    await waitForFileText(bob.ydoc, "src/new.ts", "created\n");
    const createdId = findEntryByPath(bob.ydoc, "src/new.ts")?.id;

    expect(renameEntry(alice.ydoc, "src/new.ts", "src/renamed.ts").ok).toBe(true);
    await waitForPath(bob.ydoc, "src/renamed.ts");
    expect(findEntryByPath(bob.ydoc, "src/renamed.ts")?.id).toBe(createdId);
    expect(findEntryByPath(bob.ydoc, "src/new.ts")).toBeNull();

    expect(renameEntry(alice.ydoc, "src/renamed.ts", "lib/moved.ts").ok).toBe(
      true
    );
    await waitForPath(bob.ydoc, "lib/moved.ts");
    expect(findEntryByPath(bob.ydoc, "lib/moved.ts")?.id).toBe(createdId);

    deleteEntry(alice.ydoc, "lib/moved.ts");
    await waitFor(() => findEntryByPath(bob.ydoc, "lib/moved.ts") === null);
  });

  it("propagates folder create, rename, move, and delete", async () => {
    const room = sessionId("folders");
    const server = await start();
    const alice = track(connectClient(server.url, room));
    const bob = track(connectClient(server.url, room));
    await waitForSync(alice.provider);
    await waitForSync(bob.provider);
    seedProject(alice.ydoc);
    await waitForPath(bob.ydoc, "src/components/Button.tsx");

    upsertDir(alice.ydoc, "notes");
    await waitForPath(bob.ydoc, "notes");

    expect(renameEntry(alice.ydoc, "src/components", "src/ui").ok).toBe(true);
    await waitForPath(bob.ydoc, "src/ui/Button.tsx");
    expect(findEntryByPath(bob.ydoc, "src/components/Button.tsx")).toBeNull();

    expect(renameEntry(alice.ydoc, "src/ui", "widgets").ok).toBe(true);
    await waitForPath(bob.ydoc, "widgets/Button.tsx");

    deleteEntry(alice.ydoc, "widgets");
    await waitFor(() => findEntryByPath(bob.ydoc, "widgets") === null);
    expect(findEntryByPath(bob.ydoc, "widgets/Button.tsx")).toBeNull();
    expect(findEntryByPath(bob.ydoc, "src/main.ts")).not.toBeNull();
  });

  it("keeps file identity stable across a rename while text still syncs", async () => {
    const room = sessionId("identity");
    const server = await start();
    const alice = track(connectClient(server.url, room));
    const bob = track(connectClient(server.url, room));
    await waitForSync(alice.provider);
    await waitForSync(bob.provider);
    importLocalTree(alice.ydoc, [
      { path: "src/main.ts", kind: "file", content: "start\n" }
    ]);
    await waitForFileText(bob.ydoc, "src/main.ts", "start\n");
    const id = findEntryByPath(alice.ydoc, "src/main.ts")?.id ?? "";

    expect(renameEntry(alice.ydoc, "src/main.ts", "src/app.ts").ok).toBe(true);
    await waitForPath(bob.ydoc, "src/app.ts");
    getFileText(alice.ydoc, id)?.insert(0, "after-rename\n");
    await waitForFileText(bob.ydoc, "src/app.ts", "after-rename\nstart\n");
    expect(findEntryByPath(bob.ydoc, "src/app.ts")?.id).toBe(id);
  });

  it("resolves simultaneous creates at the same path by smallest file id", async () => {
    const room = sessionId("conflict-create");
    const server = await start();
    const alice = track(connectClient(server.url, room));
    const bob = track(connectClient(server.url, room));
    await waitForSync(alice.provider);
    await waitForSync(bob.provider);
    importLocalTree(alice.ydoc, []);
    await waitFor(
      () => sessionKind(bob.ydoc) === "project" || sessionKind(alice.ydoc) === "project"
    );

    const low = "f-aaaaaaaaaaaa";
    const high = "f-bbbbbbbbbbbb";
    alice.ydoc.getMap("entries").set(high, {
      path: "dup.ts",
      kind: "file",
      binary: false,
      omitted: false
    });
    bob.ydoc.getMap("entries").set(low, {
      path: "dup.ts",
      kind: "file",
      binary: false,
      omitted: false
    });

    await waitFor(
      () => uniqueEntriesByPath(alice.ydoc).some((entry) => entry.id === low)
    );
    await waitFor(
      () => uniqueEntriesByPath(bob.ydoc).some((entry) => entry.id === low)
    );
    expect(findEntryByPath(alice.ydoc, "dup.ts")?.id).toBe(low);
    expect(findEntryByPath(bob.ydoc, "dup.ts")?.id).toBe(low);
    expect(listEntries(alice.ydoc).filter((entry) => entry.path === "dup.ts").length).toBeGreaterThanOrEqual(1);
  });

  it("rejects a rename onto an occupied path instead of deleting the occupant", async () => {
    const room = sessionId("conflict-rename");
    const server = await start();
    const alice = track(connectClient(server.url, room));
    await waitForSync(alice.provider);
    importLocalTree(alice.ydoc, [
      { path: "a.ts", kind: "file", content: "a" },
      { path: "b.ts", kind: "file", content: "b" }
    ]);
    const occupant = findEntryByPath(alice.ydoc, "b.ts")?.id;
    expect(renameEntry(alice.ydoc, "a.ts", "b.ts")).toMatchObject({
      ok: false,
      reason: "occupied"
    });
    expect(findEntryByPath(alice.ydoc, "b.ts")?.id).toBe(occupant);
    expect(findEntryByPath(alice.ydoc, "a.ts")).not.toBeNull();
  });

  it("scopes awareness cursors to a file id", async () => {
    const room = sessionId("awareness-file");
    const server = await start();
    const alice = track(connectClient(server.url, room));
    const bob = track(connectClient(server.url, room));
    await waitForSync(alice.provider);
    await waitForSync(bob.provider);
    importLocalTree(alice.ydoc, [
      { path: "src/main.ts", kind: "file", content: "abcdef" },
      { path: "src/utils.ts", kind: "file", content: "uvwxyz" }
    ]);
    await waitForPath(bob.ydoc, "src/utils.ts");

    const mainId = findEntryByPath(alice.ydoc, "src/main.ts")?.id ?? "";
    const utilsId = findEntryByPath(alice.ydoc, "src/utils.ts")?.id ?? "";
    const mainText = getFileText(alice.ydoc, mainId);
    expect(mainText).not.toBeNull();
    if (!mainText) {
      return;
    }

    publishLocalAwareness(
      alice.provider.awareness,
      "Roshan",
      "#2563eb",
      encodeCursor(mainText, 1, 1),
      mainId
    );
    publishLocalAwareness(bob.provider.awareness, "Bob", "#059669", null, utilsId);

    await waitFor(() =>
      listCollaborators(bob.provider.awareness.getStates(), bob.ydoc).some(
        (item) => item.user.name === "Roshan" && item.fileId === mainId
      )
    );
    const remotes = listCollaborators(
      bob.provider.awareness.getStates(),
      bob.ydoc,
      { excludeClientId: bob.provider.awareness.clientID }
    );
    const roshan = remotes.find((item) => item.user.name === "Roshan");
    expect(roshan?.fileId).toBe(mainId);
    expect(roshan?.fileId).not.toBe(utilsId);
  });

  it("reconnects a client and restores the whole project after server restart", async () => {
    const room = sessionId("restart");
    const server = await start();
    const alice = track(connectClient(server.url, room));
    await waitForSync(alice.provider);
    seedProject(alice.ydoc);
    const mainId = findEntryByPath(alice.ydoc, "src/main.ts")?.id ?? "";
    getFileText(alice.ydoc, mainId)?.insert(0, "persist-me\n");
    await waitForFileText(alice.ydoc, "src/main.ts", "persist-me\nexport const n = 1;\n");
    await waitUntilServerHasPath(server, room, "src/main.ts");
    await waitFor(
      () =>
        getFileText(
          server.getRoom(room)?.doc ?? new Y.Doc(),
          mainId
        )?.toString() === "persist-me\nexport const n = 1;\n"
    );
    await server.getRoom(room)?.waitForIdle();

    alice.destroy();
    clients.pop();
    await server.close();
    closeServer = undefined;

    const snapshot = await store.load(room);
    expect(snapshot).not.toBeNull();
    const restored = new Y.Doc();
    if (snapshot) {
      Y.applyUpdate(restored, snapshot);
    }
    expect(sessionKind(restored)).toBe("project");
    expect(getFileText(restored, mainId)?.toString()).toBe(
      "persist-me\nexport const n = 1;\n"
    );
    expect(findEntryByPath(restored, "src/components/Button.tsx")).not.toBeNull();

    const restarted = await start();
    const bob = track(connectClient(restarted.url, room));
    await waitForSync(bob.provider);
    await waitForFileText(
      bob.ydoc,
      "src/main.ts",
      "persist-me\nexport const n = 1;\n"
    );
    expect(findEntryByPath(bob.ydoc, "src/main.ts")?.id).toBe(mainId);
  });

  it("merges unsynchronized Yjs edits from a reconnecting project client", async () => {
    const room = sessionId("offline");
    const server = await start();
    const alice = connectClient(server.url, room);
    await waitForSync(alice.provider);
    importLocalTree(alice.ydoc, [
      { path: "src/main.ts", kind: "file", content: "base\n" }
    ]);
    await waitUntilServerHasPath(server, room, "src/main.ts");

    const ydoc = alice.ydoc;
    const ytext = alice.ytext;
    alice.provider.destroy();
    const id = findEntryByPath(ydoc, "src/main.ts")?.id ?? "";
    getFileText(ydoc, id)?.insert(0, "offline\n");

    const reconnected = track(connectClient(server.url, room, { ydoc, ytext }));
    await waitForSync(reconnected.provider);
    await waitForFileText(reconnected.ydoc, "src/main.ts", "offline\nbase\n");
  });

  it("excludes secrets, vendor trees, and non-text files from import", () => {
    const ydoc = new Y.Doc();
    importLocalTree(
      ydoc,
      [
        { path: "src/main.ts", kind: "file", content: "ok" },
        { path: "node_modules/pkg/index.js", kind: "file", content: "no" },
        { path: ".git/HEAD", kind: "file", content: "no" },
        { path: ".env", kind: "file", content: "SECRET=1" },
        { path: "dist/bundle.js", kind: "file", content: "no" },
        { path: "photo.png", kind: "file", binary: true, omitted: true }
      ],
      DEFAULT_EXCLUSIONS
    );
    expect(findEntryByPath(ydoc, "src/main.ts")).not.toBeNull();
    expect(findEntryByPath(ydoc, "node_modules/pkg/index.js")).toBeNull();
    expect(findEntryByPath(ydoc, ".git/HEAD")).toBeNull();
    expect(findEntryByPath(ydoc, ".env")).toBeNull();
    expect(findEntryByPath(ydoc, "dist/bundle.js")).toBeNull();
    expect(matchExclude(".env.local", DEFAULT_EXCLUSIONS)).toBe(true);
    const photo = findEntryByPath(ydoc, "photo.png");
    expect(photo?.omitted).toBe(true);
    expect(ydoc.getMap(CONTENTS_MAP).get(photo?.id ?? "")).toBeUndefined();
  });

  it("rejects path traversal instead of importing escaped files", () => {
    expect(normalizeRelativePath("../secret")).toBeNull();
    const ydoc = new Y.Doc();
    importLocalTree(ydoc, [
      { path: "../outside.ts", kind: "file", content: "no" },
      { path: "src/../../etc/passwd", kind: "file", content: "no" },
      { path: "src/ok.ts", kind: "file", content: "yes" }
    ]);
    expect(findEntryByPath(ydoc, "src/ok.ts")).not.toBeNull();
    expect(uniqueEntriesByPath(ydoc)).toHaveLength(2);
  });

  it("does not duplicate an existing path when upserting again (echo guard)", () => {
    const ydoc = new Y.Doc();
    importLocalTree(ydoc, [{ path: "a.ts", kind: "file", content: "one" }]);
    const first = findEntryByPath(ydoc, "a.ts")?.id;
    upsertFile(ydoc, "a.ts", { content: "one" });
    upsertFile(ydoc, "a.ts", { content: "one" });
    expect(uniqueEntriesByPath(ydoc).filter((entry) => entry.path === "a.ts")).toHaveLength(
      1
    );
    expect(findEntryByPath(ydoc, "a.ts")?.id).toBe(first);
    expect(getFileText(ydoc, first ?? "")?.toString()).toBe("one");
  });

  it("keeps existing single-file sessions compatible", async () => {
    const room = sessionId("file-compat");
    const server = await start();
    const alice = track(connectClient(server.url, room));
    await waitForSync(alice.provider);
    alice.ytext.insert(0, "single-file");
    await waitForText(alice.ytext, "single-file");
    await waitUntilServerText(server, room, "single-file");
    expect(sessionKind(alice.ydoc)).toBe("file");
    expect(alice.ydoc.getText(YTEXT_FIELD).toString()).toBe("single-file");

    alice.destroy();
    clients.pop();
    await server.close();
    closeServer = undefined;

    const restarted = await start();
    const bob = track(connectClient(restarted.url, room));
    await waitForSync(bob.provider);
    await waitForText(bob.ytext, "single-file");
    expect(sessionKind(bob.ydoc)).toBe("file");
    expect(uniqueEntriesByPath(bob.ydoc)).toHaveLength(0);
  });
});
