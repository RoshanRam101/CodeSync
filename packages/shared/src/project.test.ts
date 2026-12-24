import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  CONTENTS_MAP,
  conflictingPathIds,
  deleteEntry,
  fileTextName,
  findEntryByPath,
  generateFileId,
  getFileText,
  importLocalTree,
  isYText,
  listEntries,
  projectPreview,
  renameEntry,
  sessionKind,
  uniqueEntriesByPath,
  upsertDir,
  upsertFile
} from "./project.js";

function projectDoc(): Y.Doc {
  const ydoc = new Y.Doc();
  importLocalTree(ydoc, []);
  return ydoc;
}

describe("project CRDT model", () => {
  it("imports a tree with stable file ids across rename", () => {
    const ydoc = projectDoc();
    const created = importLocalTree(ydoc, [
      { path: "src", kind: "dir" },
      { path: "src/main.ts", kind: "file", content: "export const n = 1;\n" },
      { path: "README.md", kind: "file", content: "# App\n" }
    ]);
    expect(sessionKind(ydoc)).toBe("project");
    expect(created.length).toBeGreaterThanOrEqual(3);
    const file = findEntryByPath(ydoc, "src/main.ts");
    expect(file?.id.startsWith("f-")).toBe(true);
    const id = file?.id ?? "";
    expect(renameEntry(ydoc, "src/main.ts", "src/app.ts").ok).toBe(true);
    expect(findEntryByPath(ydoc, "src/app.ts")?.id).toBe(id);
    expect(getFileText(ydoc, id)?.toString()).toBe("export const n = 1;\n");
  });

  it("renames a folder and its descendants", () => {
    const ydoc = projectDoc();
    importLocalTree(ydoc, [
      { path: "src", kind: "dir" },
      { path: "src/utils.ts", kind: "file", content: "x" },
      { path: "src/components", kind: "dir" },
      { path: "src/components/Button.tsx", kind: "file", content: "y" }
    ]);
    expect(renameEntry(ydoc, "src", "lib").ok).toBe(true);
    expect(findEntryByPath(ydoc, "lib/utils.ts")).not.toBeNull();
    expect(findEntryByPath(ydoc, "lib/components/Button.tsx")).not.toBeNull();
    expect(findEntryByPath(ydoc, "src/utils.ts")).toBeNull();
  });

  it("deletes a folder and nested files", () => {
    const ydoc = projectDoc();
    importLocalTree(ydoc, [
      { path: "src", kind: "dir" },
      { path: "src/main.ts", kind: "file", content: "a" },
      { path: "README.md", kind: "file", content: "b" }
    ]);
    deleteEntry(ydoc, "src");
    expect(findEntryByPath(ydoc, "src")).toBeNull();
    expect(findEntryByPath(ydoc, "src/main.ts")).toBeNull();
    expect(findEntryByPath(ydoc, "README.md")).not.toBeNull();
  });

  it("does not create a second file at an occupied path", () => {
    const ydoc = projectDoc();
    const first = upsertFile(ydoc, "a.ts", { content: "one" });
    const second = upsertFile(ydoc, "a.ts", { content: "two" });
    expect(first?.id).toBe(second?.id);
    expect(getFileText(ydoc, first?.id ?? "")?.toString()).toBe("two");
    expect(uniqueEntriesByPath(ydoc).filter((entry) => entry.path === "a.ts")).toHaveLength(1);
  });

  it("does not let joiner disk bytes replace non-empty shared text", () => {
    const ydoc = projectDoc();
    const created = upsertFile(ydoc, "src/utils.ts", { content: "host" });
    upsertFile(ydoc, "src/utils.ts", { content: "from-bob-disk", replace: false });
    expect(getFileText(ydoc, created?.id ?? "")?.toString()).toBe("host");
  });

  it("rejects a rename onto an occupied path", () => {
    const ydoc = projectDoc();
    upsertFile(ydoc, "a.ts", { content: "a" });
    upsertFile(ydoc, "b.ts", { content: "b" });
    expect(renameEntry(ydoc, "a.ts", "b.ts")).toMatchObject({
      ok: false,
      reason: "occupied"
    });
  });

  it("keeps the smaller file id when two ids share a path", () => {
    const ydoc = projectDoc();
    const low = "f-aaaaaaaaaaaa";
    const high = "f-bbbbbbbbbbbb";
    ydoc.getMap("entries").set(high, {
      path: "dup.ts",
      kind: "file",
      binary: false,
      omitted: false
    });
    ydoc.getMap("entries").set(low, {
      path: "dup.ts",
      kind: "file",
      binary: false,
      omitted: false
    });
    const unique = uniqueEntriesByPath(ydoc);
    expect(unique.find((entry) => entry.path === "dup.ts")?.id).toBe(low);
    expect(conflictingPathIds(ydoc).get("dup.ts")).toEqual([low, high]);
  });

  it("excludes secrets and vendor directories on import", () => {
    const ydoc = projectDoc();
    importLocalTree(ydoc, [
      { path: "src/main.ts", kind: "file", content: "ok" },
      { path: "node_modules/yjs/index.js", kind: "file", content: "no" },
      { path: ".env", kind: "file", content: "SECRET=1" }
    ]);
    expect(findEntryByPath(ydoc, "src/main.ts")).not.toBeNull();
    expect(findEntryByPath(ydoc, "node_modules/yjs/index.js")).toBeNull();
    expect(findEntryByPath(ydoc, ".env")).toBeNull();
  });

  it("converges concurrent edits to independent files", () => {
    const a = projectDoc();
    importLocalTree(a, [
      { path: "one.ts", kind: "file", content: "a" },
      { path: "two.ts", kind: "file", content: "b" }
    ]);
    const b = new Y.Doc();
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    const id1 = findEntryByPath(a, "one.ts")?.id ?? "";
    const id2 = findEntryByPath(a, "two.ts")?.id ?? "";
    getFileText(a, id1)?.insert(1, "A");
    getFileText(b, id2)?.insert(1, "B");
    Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    expect(getFileText(a, id1)?.toString()).toBe("aA");
    expect(getFileText(a, id2)?.toString()).toBe("bB");
    expect(getFileText(a, id1)?.toString()).toBe(getFileText(b, id1)?.toString());
  });

  it("stores file text as a top-level named Y.Text that survives pre-created maps", () => {
    const host = projectDoc();
    upsertFile(host, "src/main.ts", { content: "from-host\n" });
    const id = findEntryByPath(host, "src/main.ts")?.id ?? "";
    expect(host.share.has(fileTextName(id))).toBe(true);
    expect(isYText(getFileText(host, id))).toBe(true);

    const joiner = new Y.Doc();
    joiner.getMap("meta");
    joiner.getMap("entries");
    joiner.getMap(CONTENTS_MAP);
    Y.applyUpdate(joiner, Y.encodeStateAsUpdate(host));
    expect(getFileText(joiner, id)?.toString()).toBe("from-host\n");
  });

  it("reads nested Y.Text values even when instanceof would fail", () => {
    const ydoc = projectDoc();
    const id = "f-cccccccccccc";
    const nested = new Y.Text();
    ydoc.getMap(CONTENTS_MAP).set(id, nested);
    nested.insert(0, "legacy");
    const retrieved = ydoc.getMap(CONTENTS_MAP).get(id);
    expect(isYText(retrieved)).toBe(true);
    expect(getFileText(ydoc, id)?.toString()).toBe("legacy");
  });

  it("omits binary files from collaborative text", () => {
    const ydoc = projectDoc();
    const entry = upsertFile(ydoc, "photo.png", { binary: true, omitted: true });
    expect(entry?.binary).toBe(true);
    expect(entry?.omitted).toBe(true);
    expect(getFileText(ydoc, entry?.id ?? "")).toBeNull();
  });

  it("creates parent folders when adding a nested file", () => {
    const ydoc = projectDoc();
    upsertFile(ydoc, "src/components/Button.tsx", { content: "export {}\n" });
    expect(findEntryByPath(ydoc, "src")?.kind).toBe("dir");
    expect(findEntryByPath(ydoc, "src/components")?.kind).toBe("dir");
  });

  it("moves a file without changing its identity", () => {
    const ydoc = projectDoc();
    const file = upsertFile(ydoc, "src/a.ts", { content: "n" });
    expect(renameEntry(ydoc, "src/a.ts", "lib/a.ts").ok).toBe(true);
    expect(findEntryByPath(ydoc, "lib/a.ts")?.id).toBe(file?.id);
    expect(findEntryByPath(ydoc, "src/a.ts")).toBeNull();
    expect(findEntryByPath(ydoc, "lib")?.kind).toBe("dir");
  });

  it("builds a project preview that is not the source of truth", () => {
    const ydoc = projectDoc();
    importLocalTree(ydoc, [{ path: "README.md", kind: "file", content: "hi" }]);
    expect(projectPreview(ydoc)).toContain("f README.md");
    expect(generateFileId().startsWith("f-")).toBe(true);
    expect(listEntries(ydoc).some((entry) => entry.path === "README.md")).toBe(true);
  });
});
