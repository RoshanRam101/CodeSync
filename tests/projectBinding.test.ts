import {
  applyContentChangesToYText,
  duplicateFileIdentities,
  findEntryByPath,
  getFileText,
  importLocalTree,
  isLocalOrigin,
  planProjectHydration,
  planProjectMaterialize,
  planRemoteTextPersist,
  yTextDeltaToReplaces,
  type ContentChange,
  type TextReplace,
  type YTextDelta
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
  type TestClient
} from "./helpers.js";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);
const TEST_DATABASE_URL =
  process.env.CODESYNC_TEST_DATABASE_URL ??
  "postgres://codesync:codesync@127.0.0.1:5432/codesync";

const HOST_MAIN = `import { greet } from "./utils.ts";

export function main(): string {
  return greet("Roshan");
}

console.log("Hello from Roshan!");
`;

const JOINER_MAIN = `export function main(): string {
  return "Waiting to join a CodeSync project session.";
}

console.log("Hello from Bob!");
`;

const HOST_UTILS = `export function greet(name: string): string {
  return \`Hello, \${name}\`;
}
`;

const JOINER_UTILS = `export function greet(name: string): string {
  return \`Hello from Bob, \${name}\`;
}
`;

/**
 * Mirrors DocumentBinding + ProjectWorkspace bindIfShared without vscode.
 * Open buffers are hydrated using planProjectHydration so a joiner's
 * already-open tab cannot seed stale fixture text into Yjs.
 */
class ProjectEditor {
  constructor(
    public text: string,
    private readonly ydoc: Y.Doc,
    private readonly ytext: Y.Text,
    role: "host" | "joiner",
    private readonly disk?: Map<string, string>,
    private readonly diskPath?: string
  ) {
    this.ytext.observe((event, transaction) => {
      if (isLocalOrigin(transaction.origin)) {
        return;
      }
      this.applyRemote(yTextDeltaToReplaces(event.delta as YTextDelta));
    });
    this.hydrate(role);
  }

  private hydrate(role: "host" | "joiner"): void {
    const plan = planProjectHydration(this.ytext.toString(), this.text, role);
    if (plan === "seed") {
      applyContentChangesToYText(this.ytext, this.ydoc, [
        { rangeOffset: 0, rangeLength: 0, text: this.text }
      ]);
    } else if (plan === "apply-shared") {
      this.text = this.ytext.toString();
    }
  }

  insert(offset: number, value: string): void {
    this.applyLocal({ rangeOffset: offset, rangeLength: 0, text: value });
  }

  private applyLocal(change: ContentChange): void {
    this.text =
      this.text.slice(0, change.rangeOffset) +
      change.text +
      this.text.slice(change.rangeOffset + change.rangeLength);
    if (this.text === this.ytext.toString()) {
      return;
    }
    applyContentChangesToYText(this.ytext, this.ydoc, [change]);
  }

  private applyRemote(replaces: TextReplace[]): void {
    const ordered = [...replaces].sort((a, b) => b.offset - a.offset);
    for (const replace of ordered) {
      this.text =
        this.text.slice(0, replace.offset) +
        replace.text +
        this.text.slice(replace.offset + replace.length);
    }
    if (!this.disk || !this.diskPath) {
      return;
    }
    const plan = planRemoteTextPersist({
      backing: "disk",
      scheme: "file",
      fileIsOpen: true,
      originIsLocal: false
    });
    if (plan !== "skip") {
      this.disk.set(this.diskPath, this.text);
    }
  }
}

function bindOpenFiles(
  ydoc: Y.Doc,
  open: Record<string, string>,
  role: "host" | "joiner"
): Map<string, ProjectEditor> {
  const editors = new Map<string, ProjectEditor>();
  for (const [relative, local] of Object.entries(open)) {
    const entry = findEntryByPath(ydoc, relative);
    const ytext = entry ? getFileText(ydoc, entry.id) : null;
    if (!entry || !ytext) {
      throw new Error(`No shared Y.Text for open file ${relative}`);
    }
    editors.set(relative, new ProjectEditor(local, ydoc, ytext, role));
  }
  return editors;
}

describe("project editor hydration", () => {
  it("replaces a joiner's already-open stale tab with the host snapshot", () => {
    const hostDoc = new Y.Doc();
    hostDoc.getMap("entries");
    hostDoc.getMap("contents");
    importLocalTree(hostDoc, [
      { path: "src/main.ts", kind: "file", content: HOST_MAIN },
      { path: "src/utils.ts", kind: "file", content: HOST_UTILS }
    ]);

    const joinerDoc = new Y.Doc();
    joinerDoc.getMap("entries");
    joinerDoc.getMap("contents");
    Y.applyUpdate(joinerDoc, Y.encodeStateAsUpdate(hostDoc));

    const open = bindOpenFiles(
      joinerDoc,
      { "src/main.ts": JOINER_MAIN, "src/utils.ts": JOINER_UTILS },
      "joiner"
    );

    expect(open.get("src/main.ts")?.text).toBe(HOST_MAIN);
    expect(open.get("src/utils.ts")?.text).toBe(HOST_UTILS);
    expect(
      getFileText(joinerDoc, findEntryByPath(joinerDoc, "src/main.ts")?.id ?? "")
        ?.toString()
    ).toBe(HOST_MAIN);
  });

  it("does not publish the joiner fixture into the shared Y.Text", () => {
    const hostDoc = new Y.Doc();
    importLocalTree(hostDoc, [
      { path: "src/main.ts", kind: "file", content: HOST_MAIN }
    ]);
    const joinerDoc = new Y.Doc();
    Y.applyUpdate(joinerDoc, Y.encodeStateAsUpdate(hostDoc));
    bindOpenFiles(joinerDoc, { "src/main.ts": JOINER_MAIN }, "joiner");
    Y.applyUpdate(hostDoc, Y.encodeStateAsUpdate(joinerDoc));
    expect(
      getFileText(hostDoc, findEntryByPath(hostDoc, "src/main.ts")?.id ?? "")
        ?.toString()
    ).toBe(HOST_MAIN);
    expect(HOST_MAIN).not.toContain("Waiting to join");
  });
});

describe("project live binding over the sync server", () => {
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

  it("hydrates a joiner then syncs later edits on open files", async () => {
    const room = `cs-bind-${Math.random().toString(36).slice(2, 10)}`;
    const server = await start();
    const alice = track(connectClient(server.url, room));
    alice.ydoc.getMap("entries");
    alice.ydoc.getMap("contents");
    await waitForSync(alice.provider);

    importLocalTree(alice.ydoc, [
      { path: "src/main.ts", kind: "file", content: HOST_MAIN },
      { path: "src/utils.ts", kind: "file", content: HOST_UTILS }
    ]);
    const aliceEditors = bindOpenFiles(
      alice.ydoc,
      { "src/main.ts": HOST_MAIN, "src/utils.ts": HOST_UTILS },
      "host"
    );

    await waitFor(
      () =>
        getFileText(
          server.getRoom(room)?.doc ?? new Y.Doc(),
          findEntryByPath(alice.ydoc, "src/main.ts")?.id ?? ""
        )?.toString() === HOST_MAIN
    );
    await server.getRoom(room)?.waitForIdle();

    const bob = track(connectClient(server.url, room));
    bob.ydoc.getMap("entries");
    bob.ydoc.getMap("contents");
    await waitForSync(bob.provider);
    await waitFor(() => findEntryByPath(bob.ydoc, "src/main.ts") !== null);

    const bobEditors = bindOpenFiles(
      bob.ydoc,
      { "src/main.ts": JOINER_MAIN, "src/utils.ts": JOINER_UTILS },
      "joiner"
    );
    expect(bobEditors.get("src/main.ts")?.text).toBe(HOST_MAIN);
    expect(bobEditors.get("src/utils.ts")?.text).toBe(HOST_UTILS);

    aliceEditors.get("src/main.ts")?.insert(HOST_MAIN.length, "\n// roshan-live");
    await waitFor(
      () => bobEditors.get("src/main.ts")?.text.includes("// roshan-live") === true
    );

    const utils = bobEditors.get("src/utils.ts");
    utils?.insert(utils.text.length, "\n// bob-live");
    await waitFor(
      () => aliceEditors.get("src/utils.ts")?.text.includes("// bob-live") === true
    );

    expect(aliceEditors.get("src/utils.ts")?.text).not.toContain("// roshan-live");
    expect(bobEditors.get("src/main.ts")?.text).not.toContain("// bob-live");

    const mainId = findEntryByPath(alice.ydoc, "src/main.ts")?.id ?? "";
    aliceEditors.get("src/main.ts")?.insert(0, "A");
    bobEditors.get("src/main.ts")?.insert(
      bobEditors.get("src/main.ts")?.text.length ?? 0,
      "B"
    );
    await waitFor(
      () =>
        aliceEditors.get("src/main.ts")?.text ===
          bobEditors.get("src/main.ts")?.text &&
        (aliceEditors.get("src/main.ts")?.text.includes("A") ?? false) &&
        (aliceEditors.get("src/main.ts")?.text.includes("B") ?? false)
    );
    expect(getFileText(alice.ydoc, mainId)?.toString()).toBe(
      getFileText(bob.ydoc, mainId)?.toString()
    );
  });

  it("writes accepted remote edits onto a checkout disk map without a save step", async () => {
    const room = `cs-persist-${Math.random().toString(36).slice(2, 10)}`;
    const server = await start();
    const alice = track(connectClient(server.url, room));
    await waitForSync(alice.provider);
    importLocalTree(alice.ydoc, [
      { path: "src/main.ts", kind: "file", content: HOST_MAIN }
    ]);
    const aliceEditors = bindOpenFiles(
      alice.ydoc,
      { "src/main.ts": HOST_MAIN },
      "host"
    );
    await server.getRoom(room)?.waitForIdle();

    const bob = track(connectClient(server.url, room));
    await waitForSync(bob.provider);
    await waitFor(() => findEntryByPath(bob.ydoc, "src/main.ts") !== null);
    const disk = new Map([["src/main.ts", HOST_MAIN]]);
    const entry = findEntryByPath(bob.ydoc, "src/main.ts");
    const ytext = entry ? getFileText(bob.ydoc, entry.id) : null;
    if (!entry || !ytext) {
      throw new Error("missing shared text");
    }
    const bobEditor = new ProjectEditor(
      HOST_MAIN,
      bob.ydoc,
      ytext,
      "joiner",
      disk,
      "src/main.ts"
    );

    aliceEditors.get("src/main.ts")?.insert(HOST_MAIN.length, "\n// persist-me");
    await waitFor(() => bobEditor.text.includes("// persist-me"));
    expect(disk.get("src/main.ts")).toBe(bobEditor.text);
    expect(disk.get("src/main.ts")).toContain("// persist-me");
  });

  it("hydrates every project file, including closed ones, then live-edits independently", async () => {
    const hostFiles: Record<string, string> = {
      "README.md": "# Host project\n",
      "package.json":
        '{"name":"codesync-sample-project","description":"Share the whole tree"}\n',
      "src/main.ts": HOST_MAIN,
      "src/utils.ts": HOST_UTILS,
      "src/components/Button.tsx": "export function Button(): string { return \"<button>Share</button>\"; }\n"
    };
    const joinerFiles: Record<string, string> = {
      "README.md": "# Sample Project (Workspace B)\n",
      "package.json":
        '{"name":"codesync-sample-project","description":"Join a CodeSync project session to receive the shared tree"}\n',
      "src/main.ts": JOINER_MAIN,
      "src/utils.ts": JOINER_UTILS,
      "src/components/Button.tsx": "export function Button(): string { return \"<button>Join</button>\"; }\n"
    };

    const room = `cs-full-${Math.random().toString(36).slice(2, 10)}`;
    const server = await start();
    const alice = track(connectClient(server.url, room));
    await waitForSync(alice.provider);
    importLocalTree(
      alice.ydoc,
      Object.entries(hostFiles).map(([path, content]) => ({
        path,
        kind: "file" as const,
        content
      }))
    );
    await waitFor(() => findEntryByPath(alice.ydoc, "src/utils.ts") !== null);
    await waitFor(
      () =>
        getFileText(
          server.getRoom(room)?.doc ?? new Y.Doc(),
          findEntryByPath(alice.ydoc, "package.json")?.id ?? ""
        )?.toString() === hostFiles["package.json"]
    );
    await server.getRoom(room)?.waitForIdle();
    expect(duplicateFileIdentities(alice.ydoc)).toEqual([]);

    const bob = track(connectClient(server.url, room));
    bob.ydoc.getMap("entries");
    bob.ydoc.getMap("contents");
    await waitForSync(bob.provider);
    await waitFor(() => findEntryByPath(bob.ydoc, "src/components/Button.tsx") !== null);

    const bobDisk = new Map(Object.entries(joinerFiles));
    const bobOpen = new Set(["src/main.ts"]);
    let concurrent = 0;
    let maxConcurrent = 0;
    const applyAction = async (
      path: string,
      content: string
    ): Promise<void> => {
      concurrent += 1;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      bobDisk.set(path, content);
      concurrent -= 1;
    };

    const actions = planProjectMaterialize(
      bob.ydoc,
      bobOpen,
      bobDisk
    );
    for (const action of actions) {
      if (action.type !== "write-disk" && action.type !== "apply-editor") {
        continue;
      }
      const content =
        getFileText(bob.ydoc, action.fileId ?? "")?.toString() ?? "";
      expect(action.fileId).toBe(findEntryByPath(bob.ydoc, action.path)?.id);
      expect(content).toBe(hostFiles[action.path]);
      expect(content).not.toBe(joinerFiles[action.path]);
      await applyAction(action.path, content);
    }
    expect(maxConcurrent).toBe(1);

    expect(bobDisk.get("src/main.ts")).toBe(HOST_MAIN);
    expect(bobDisk.get("src/utils.ts")).toBe(HOST_UTILS);
    expect(bobDisk.get("package.json")).toBe(hostFiles["package.json"]);
    expect(bobDisk.get("src/components/Button.tsx")).toBe(
      hostFiles["src/components/Button.tsx"]
    );
    expect(bobDisk.get("src/utils.ts")).not.toContain("Button");
    expect(bobDisk.get("package.json")).not.toContain(
      "Join a CodeSync project session"
    );

    const reopen = (relative: string): string => {
      const id = findEntryByPath(bob.ydoc, relative)?.id ?? "";
      return getFileText(bob.ydoc, id)?.toString() ?? "";
    };
    expect(reopen("src/utils.ts")).toBe(HOST_UTILS);
    expect(reopen("package.json")).toBe(hostFiles["package.json"]);
    expect(reopen("src/components/Button.tsx")).toBe(
      hostFiles["src/components/Button.tsx"]
    );

    const aliceMain = bindOpenFiles(alice.ydoc, { "src/main.ts": HOST_MAIN }, "host");
    const bobMain = bindOpenFiles(bob.ydoc, { "src/main.ts": HOST_MAIN }, "joiner");
    aliceMain.get("src/main.ts")?.insert(HOST_MAIN.length, "\n// A-main");
    await waitFor(() => bobMain.get("src/main.ts")?.text.includes("// A-main") === true);

    const aliceUtils = bindOpenFiles(alice.ydoc, { "src/utils.ts": HOST_UTILS }, "host");
    const bobUtils = bindOpenFiles(bob.ydoc, { "src/utils.ts": HOST_UTILS }, "joiner");
    aliceUtils.get("src/utils.ts")?.insert(HOST_UTILS.length, "\n// A-utils");
    await waitFor(() => bobUtils.get("src/utils.ts")?.text.includes("// A-utils") === true);

    const alicePkg = bindOpenFiles(
      alice.ydoc,
      { "package.json": hostFiles["package.json"] ?? "" },
      "host"
    );
    const bobPkg = bindOpenFiles(
      bob.ydoc,
      { "package.json": hostFiles["package.json"] ?? "" },
      "joiner"
    );
    bobPkg.get("package.json")?.insert(
      (hostFiles["package.json"] ?? "").length,
      "\n// B-pkg"
    );
    await waitFor(() => alicePkg.get("package.json")?.text.includes("// B-pkg") === true);

    const buttonHost = hostFiles["src/components/Button.tsx"] ?? "";
    const aliceBtn = bindOpenFiles(
      alice.ydoc,
      { "src/components/Button.tsx": buttonHost },
      "host"
    );
    const bobBtn = bindOpenFiles(
      bob.ydoc,
      { "src/components/Button.tsx": buttonHost },
      "joiner"
    );
    aliceBtn.get("src/components/Button.tsx")?.insert(0, "A");
    bobBtn.get("src/components/Button.tsx")?.insert(buttonHost.length, "B");
    await waitFor(
      () =>
        aliceBtn.get("src/components/Button.tsx")?.text ===
          bobBtn.get("src/components/Button.tsx")?.text &&
        (aliceBtn.get("src/components/Button.tsx")?.text.includes("A") ?? false) &&
        (aliceBtn.get("src/components/Button.tsx")?.text.includes("B") ?? false)
    );

    expect(getFileText(alice.ydoc, findEntryByPath(alice.ydoc, "src/utils.ts")?.id ?? "")?.toString()).not.toContain("Button");

    const idsBefore = new Map(
      ["README.md", "package.json", "src/main.ts", "src/utils.ts", "src/components/Button.tsx"].map(
        (path) => [path, findEntryByPath(alice.ydoc, path)?.id]
      )
    );

    alice.destroy();
    bob.destroy();
    clients.length = 0;
    await server.close();
    closeServer = undefined;

    const restarted = await start();
    const carol = track(connectClient(restarted.url, room));
    await waitForSync(carol.provider);
    await waitFor(() => findEntryByPath(carol.ydoc, "src/utils.ts") !== null);
    expect(getFileText(carol.ydoc, idsBefore.get("src/utils.ts") ?? "")?.toString()).toContain(
      HOST_UTILS.trim()
    );
    expect(findEntryByPath(carol.ydoc, "src/main.ts")?.id).toBe(idsBefore.get("src/main.ts"));
    expect(findEntryByPath(carol.ydoc, "src/utils.ts")?.id).toBe(idsBefore.get("src/utils.ts"));
    expect(findEntryByPath(carol.ydoc, "package.json")?.id).toBe(idsBefore.get("package.json"));
    expect(findEntryByPath(carol.ydoc, "src/components/Button.tsx")?.id).toBe(
      idsBefore.get("src/components/Button.tsx")
    );
    expect(
      getFileText(carol.ydoc, idsBefore.get("package.json") ?? "")?.toString()
    ).toContain("B-pkg");
  });
});
