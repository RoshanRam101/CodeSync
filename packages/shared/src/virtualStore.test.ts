import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { importLocalTree, uniqueEntriesByPath } from "./project.js";
import { listVirtualChildren } from "./snapshot.js";
import {
  VirtualProjectStore,
  findResumeWorkspaceFolder,
  findVirtualFolderAuthority,
  parseBlockedSessions,
  parseProjectResume,
  parseRevokeReloadState,
  parseVirtualResume,
  planRevokeWorkspaceCleanup,
  planVirtualDocumentCleanup,
  shouldExecuteRevokeReload,
  shouldRestoreProject,
  withSessionBlocked,
  PROJECT_RESUME_KEY,
  VIRTUAL_RESUME_KEY
} from "./virtualStore.js";

function websiteDoc(): Y.Doc {
  const doc = new Y.Doc();
  importLocalTree(doc, [
    { path: "src", kind: "dir" },
    { path: "src/main.ts", kind: "file", content: "website main" },
    { path: "src/utils.ts", kind: "file", content: "utils" },
    { path: "README.md", kind: "file", content: "# Website" }
  ]);
  return doc;
}

describe("virtual project store", () => {
  it("serves the root as a directory while reconnecting, before Yjs bind", () => {
    const store = new VirtualProjectStore();
    expect(store.resolve("cs-abc123", "/").ok).toBe(false);
    store.markPending("cs-abc123");
    const resolved = store.resolve("cs-abc123", "/");
    expect(resolved).toEqual({
      ok: true,
      relative: "",
      ready: false,
      sessionId: "cs-abc123"
    });
    expect(store.stat("")).toBe("pending-root");
    expect(store.readDirectory("")).toBe("pending");
    expect(store.readFile("src/main.ts")).toBe("pending");
  });

  it("rejects a URI whose authority is not the bound session", () => {
    const store = new VirtualProjectStore();
    store.bind("cs-abc123", websiteDoc());
    expect(store.resolve("cs-other", "/src/main.ts").ok).toBe(false);
    expect(store.resolve("cs-abc123", "/src/main.ts")).toMatchObject({
      ok: true,
      relative: "src/main.ts",
      ready: true
    });
  });

  it("lists the shared tree after bind", () => {
    const store = new VirtualProjectStore();
    const doc = websiteDoc();
    store.markPending("cs-abc123");
    store.bind("cs-abc123", doc);
    expect(store.stat("")).toEqual({ kind: "dir", size: 0 });
    const root = store.readDirectory("");
    expect(root).not.toBe("pending");
    expect(root).not.toBeNull();
    const names = (root as { name: string }[]).map((item) => item.name).sort();
    expect(names).toEqual(["README.md", "src"]);
    const src = store.readDirectory("src") as { name: string }[];
    expect(src.map((item) => item.name).sort()).toEqual(["main.ts", "utils.ts"]);
    expect(store.readFile("src/main.ts")).toBe("website main");
  });

  it("does not treat an unbound provider as a local disk folder", () => {
    const store = new VirtualProjectStore();
    expect(store.stat("")).toBeNull();
    expect(store.readDirectory("")).toBeNull();
  });

  it("tombstones a revoked session instead of looking like a reconnect", () => {
    const store = new VirtualProjectStore();
    store.bind("cs-abc123", websiteDoc());
    store.tombstone("cs-abc123", "Access to this CodeSync session was revoked by the host.");
    expect(store.closed).toBe(true);
    expect(store.ready).toBe(false);
    expect(store.stat("src/main.ts")).toBe("closed");
    expect(store.readFile("src/main.ts")).toBe("closed");
    expect(store.readDirectory("")).toBe("closed");
    expect(store.resolve("cs-abc123", "/src/main.ts").ok).toBe(true);
  });
});

describe("virtual editor cleanup after access loss", () => {
  it("closes clean virtual tabs and preserves dirty ones and unrelated files", () => {
    const plan = planVirtualDocumentCleanup(
      [
        {
          uri: "codesync://cs-abc123/src/main.ts",
          scheme: "codesync",
          authority: "cs-abc123",
          dirty: false
        },
        {
          uri: "codesync://cs-abc123/README.md",
          scheme: "codesync",
          authority: "cs-abc123",
          dirty: true
        },
        {
          uri: "file:///tmp/workspace-b/src/main.ts",
          scheme: "file",
          authority: "",
          dirty: true
        },
        {
          uri: "codesync://cs-other/src/main.ts",
          scheme: "codesync",
          authority: "cs-other",
          dirty: false
        }
      ],
      "cs-abc123"
    );
    expect(plan.close).toEqual(["codesync://cs-abc123/src/main.ts"]);
    expect(plan.keepDirty).toEqual(["codesync://cs-abc123/README.md"]);
  });

  it("does not restore a revoked session after reload", () => {
    const resume = parseProjectResume({
      sessionId: "cs-abc123",
      serverUrl: "ws://127.0.0.1:1234",
      displayName: "Bob",
      joinMode: "virtual",
      rootUri: "codesync://cs-abc123/"
    });
    const blocked = withSessionBlocked(parseBlockedSessions(undefined), "cs-abc123");
    expect(shouldRestoreProject(resume, blocked)).toBe(false);
    expect(shouldRestoreProject(resume, {})).toBe(true);
    expect(shouldRestoreProject(null, blocked)).toBe(false);
  });

  it("does not block restore of an unrelated session or local workspace", () => {
    const other = parseProjectResume({
      sessionId: "cs-def456",
      serverUrl: "ws://127.0.0.1:1234",
      displayName: "Bob",
      joinMode: "checkout",
      rootUri: "file:///tmp/workspace-b"
    });
    const blocked = withSessionBlocked(parseBlockedSessions(undefined), "cs-abc123");
    expect(shouldRestoreProject(other, blocked)).toBe(true);
    const plan = planVirtualDocumentCleanup(
      [
        {
          uri: "file:///tmp/workspace-b/src/main.ts",
          scheme: "file",
          authority: "",
          dirty: false
        }
      ],
      "cs-abc123"
    );
    expect(plan.close).toEqual([]);
    expect(plan.keepDirty).toEqual([]);
  });
});

describe("automatic window reload after revocation", () => {
  const virtualBase = {
    reason: "revoked" as const,
    mode: "project" as const,
    backing: "virtual" as const,
    hasVirtualFolder: true,
    reloadAlreadyPending: false
  };

  it("reloads automatically when the virtual workspace has only clean tabs", () => {
    const decision = planRevokeWorkspaceCleanup({
      ...virtualBase,
      dirtyVirtualCount: 0
    });
    expect(decision).toEqual({
      action: "reload",
      needsConfirmation: false,
      dirtyCount: 0
    });
    expect(shouldExecuteRevokeReload(decision, "not-required")).toBe(true);
  });

  it("asks before reloading when virtual documents are dirty", () => {
    const decision = planRevokeWorkspaceCleanup({
      ...virtualBase,
      dirtyVirtualCount: 2
    });
    expect(decision.action).toBe("reload");
    if (decision.action !== "reload") {
      return;
    }
    expect(decision.needsConfirmation).toBe(true);
    expect(decision.dirtyCount).toBe(2);
    expect(shouldExecuteRevokeReload(decision, "accepted")).toBe(true);
    expect(shouldExecuteRevokeReload(decision, "cancelled")).toBe(false);
    expect(shouldExecuteRevokeReload(decision, "not-required")).toBe(false);
  });

  it("does not reload the host, a disk checkout, or a file session", () => {
    expect(
      planRevokeWorkspaceCleanup({
        reason: "revoked",
        mode: "project",
        backing: "disk",
        hasVirtualFolder: false,
        dirtyVirtualCount: 0,
        reloadAlreadyPending: false
      }).action
    ).toBe("notify-only");
    expect(
      planRevokeWorkspaceCleanup({
        reason: "revoked",
        mode: "file",
        hasVirtualFolder: false,
        dirtyVirtualCount: 0,
        reloadAlreadyPending: false
      }).action
    ).toBe("notify-only");
    expect(
      planRevokeWorkspaceCleanup({
        ...virtualBase,
        reason: "other",
        dirtyVirtualCount: 0
      }).action
    ).toBe("notify-only");
  });

  it("does not start a second reload when a revoke reload is already pending", () => {
    const decision = planRevokeWorkspaceCleanup({
      ...virtualBase,
      dirtyVirtualCount: 0,
      reloadAlreadyPending: true
    });
    expect(decision.action).toBe("notify-only");
    expect(shouldExecuteRevokeReload(decision, "not-required")).toBe(false);
  });

  it("rejects a malformed one-shot reload flag", () => {
    expect(parseRevokeReloadState(undefined)).toBeNull();
    expect(parseRevokeReloadState({ sessionId: "x", message: "revoked" })).toBeNull();
    expect(parseRevokeReloadState({ sessionId: "cs-abc123" })).toBeNull();
  });

  it("does not restore a revoked session after the one-shot reload flag", () => {
    const pending = parseRevokeReloadState({
      sessionId: "cs-abc123",
      message: "Access to this CodeSync session was revoked by the host."
    });
    expect(pending?.sessionId).toBe("cs-abc123");
    const blocked = withSessionBlocked({}, "cs-abc123");
    const resume = parseProjectResume({
      sessionId: "cs-abc123",
      serverUrl: "ws://127.0.0.1:1234",
      displayName: "Bob",
      joinMode: "virtual",
      rootUri: "codesync://cs-abc123/"
    });
    expect(shouldRestoreProject(resume, blocked)).toBe(false);
    expect(
      planRevokeWorkspaceCleanup({
        reason: "revoked",
        mode: "project",
        backing: "virtual",
        hasVirtualFolder: true,
        dirtyVirtualCount: 0,
        reloadAlreadyPending: Boolean(pending)
      }).action
    ).toBe("notify-only");
  });

  it("leaves an unrelated local workspace out of reload and tab cleanup", () => {
    const other = parseProjectResume({
      sessionId: "cs-def456",
      serverUrl: "ws://127.0.0.1:1234",
      displayName: "Bob",
      joinMode: "checkout",
      rootUri: "file:///tmp/workspace-b"
    });
    const blocked = withSessionBlocked({}, "cs-abc123");
    expect(shouldRestoreProject(other, blocked)).toBe(true);
    expect(
      planRevokeWorkspaceCleanup({
        reason: "revoked",
        mode: "project",
        backing: "disk",
        hasVirtualFolder: false,
        dirtyVirtualCount: 1,
        reloadAlreadyPending: false
      }).action
    ).toBe("notify-only");
  });
});

describe("virtual resume metadata", () => {
  it("accepts persisted non-secret join metadata", () => {
    expect(
      parseVirtualResume({
        sessionId: "cs-deadbeef",
        serverUrl: "ws://127.0.0.1:1234",
        displayName: "Bob"
      })
    ).toEqual({
      sessionId: "cs-deadbeef",
      serverUrl: "ws://127.0.0.1:1234",
      displayName: "Bob"
    });
  });

  it("rejects malformed or secret-looking payloads", () => {
    expect(parseVirtualResume(null)).toBeNull();
    expect(
      parseVirtualResume({
        sessionId: "bad id",
        serverUrl: "ws://127.0.0.1:1234",
        displayName: "Bob"
      })
    ).toBeNull();
    expect(
      parseVirtualResume({
        sessionId: "cs-deadbeef",
        serverUrl: "http://example",
        displayName: "Bob"
      })
    ).toBeNull();
  });

  it("finds the codesync folder among mixed workspace roots", () => {
    expect(
      findVirtualFolderAuthority([
        { scheme: "file", authority: "", path: "/tmp/calculator" } as never,
        { scheme: "codesync", authority: "cs-47b8e000" }
      ])
    ).toBe("cs-47b8e000");
  });

  it("parses checkout and sync-folder resume without treating them as virtual", () => {
    const checkout = parseProjectResume({
      sessionId: "cs-deadbeef",
      serverUrl: "ws://127.0.0.1:1234",
      displayName: "Bob",
      joinMode: "checkout",
      rootUri: "file:///tmp/CodeSync-CheckOut-Test"
    });
    expect(checkout?.joinMode).toBe("checkout");
    expect(checkout?.rootUri).toBe("file:///tmp/CodeSync-CheckOut-Test");
    expect(
      parseProjectResume({
        sessionId: "cs-deadbeef",
        serverUrl: "ws://127.0.0.1:1234",
        displayName: "Bob",
        joinMode: "checkout",
        rootUri: "codesync://cs-deadbeef/"
      })
    ).toBeNull();
    const sync = parseProjectResume({
      sessionId: "cs-deadbeef",
      serverUrl: "ws://127.0.0.1:1234",
      displayName: "Bob",
      joinMode: "sync-folder",
      rootUri: "file:///tmp/existing",
      unsyncedPaths: ["src/main.ts"]
    });
    expect(sync?.joinMode).toBe("sync-folder");
    expect(sync?.unsyncedPaths).toEqual(["src/main.ts"]);
    expect(parseProjectResume({
      sessionId: "cs-deadbeef",
      serverUrl: "ws://127.0.0.1:1234",
      displayName: "Bob"
    })?.joinMode).toBe("virtual");
    expect(PROJECT_RESUME_KEY).toBe(VIRTUAL_RESUME_KEY);
  });

  it("matches the recorded checkout folder and not an unrelated workspace root", () => {
    const resume = parseProjectResume({
      sessionId: "cs-deadbeef",
      serverUrl: "ws://127.0.0.1:1234",
      displayName: "Bob",
      joinMode: "checkout",
      rootUri: "file:///tmp/CodeSync-copy"
    });
    expect(resume).not.toBeNull();
    const folders = [
      {
        scheme: "file",
        authority: "",
        uri: "file:///tmp/workspace-b"
      },
      {
        scheme: "file",
        authority: "",
        uri: "file:///tmp/CodeSync-copy"
      }
    ];
    expect(findResumeWorkspaceFolder(folders, resume!)?.uri).toBe(
      "file:///tmp/CodeSync-copy"
    );
    expect(
      findResumeWorkspaceFolder(
        [{ scheme: "file", authority: "", uri: "file:///tmp/workspace-b" }],
        resume!
      )
    ).toBeUndefined();
  });
});

describe("virtual tree listing matches a joined project", () => {
  it("returns Roshan's files, not the joiner's disk names", () => {
    const children = listVirtualChildren(uniqueEntriesByPath(websiteDoc()), "");
    expect(children.map((item) => item.name)).toContain("src");
    expect(children.map((item) => item.name)).not.toContain("Calculator");
  });
});
