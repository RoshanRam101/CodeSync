import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { importLocalTree, uniqueEntriesByPath } from "./project.js";
import {
  buildSyncPlan,
  checkoutEntries,
  collectLocalTextMap,
  compareProjectTrees,
  destinationIsEmpty,
  listVirtualChildren,
  projectStats,
  projectWithinTransferLimits,
  relativeFromVirtualParts,
  safeJoinDestination,
  sharedTextMap,
  persistRemoteDelete,
  persistRemoteMove,
  persistRemoteTextFile,
  writeSnapshotToDisk
} from "./snapshot.js";

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "codesync-snap-"));
  tempDirs.push(dir);
  return dir;
}

function websiteDoc(): Y.Doc {
  const doc = new Y.Doc();
  importLocalTree(doc, [
    { path: "src", kind: "dir" },
    { path: "src/main.ts", kind: "file", content: "website main" },
    { path: "README.md", kind: "file", content: "# Website" }
  ]);
  return doc;
}

describe("project snapshot and join safety", () => {
  it("summarizes eligible files without writing disk", () => {
    const doc = websiteDoc();
    const stats = projectStats(doc);
    expect(stats.files).toBe(2);
    expect(stats.dirs).toBe(1);
    expect(stats.textBytes).toBeGreaterThan(0);
    expect(projectWithinTransferLimits(stats).ok).toBe(true);
  });

  it("rejects path traversal when joining a destination", () => {
    const dest = path.join(os.tmpdir(), "codesync-safe");
    expect(safeJoinDestination(dest, "../other/secret.txt")).toBeNull();
    expect(safeJoinDestination(dest, "/etc/passwd")).toBeNull();
    expect(safeJoinDestination(dest, "src/main.ts")?.startsWith(path.resolve(dest))).toBe(
      true
    );
  });

  it("writes a checkout only into an empty destination", async () => {
    const dest = await tempDir();
    const occupied = await tempDir();
    await fs.writeFile(path.join(occupied, "calc.ts"), "calculator");
    expect((await destinationIsEmpty(occupied)).ok).toBe(false);

    const result = await writeSnapshotToDisk(dest, checkoutEntries(websiteDoc()));
    expect(result.ok).toBe(true);
    expect(await fs.readFile(path.join(dest, "src/main.ts"), "utf8")).toBe(
      "website main"
    );
    expect(await fs.readFile(path.join(occupied, "calc.ts"), "utf8")).toBe(
      "calculator"
    );
  });

  it("cleans up a partial checkout when a path is unsafe", async () => {
    const dest = await tempDir();
    const result = await writeSnapshotToDisk(dest, [
      { path: "ok.ts", kind: "file", content: "ok" },
      { path: "../escape.ts", kind: "file", content: "nope" }
    ]);
    expect(result.ok).toBe(false);
    expect(result.written).toEqual([]);
    const names = await fs.readdir(dest);
    expect(names.filter((name) => name !== ".DS_Store")).toEqual([]);
  });

  it("does not treat an unrelated local file as the shared project", async () => {
    const localRoot = await tempDir();
    await fs.mkdir(path.join(localRoot, "src"));
    await fs.writeFile(path.join(localRoot, "src/main.ts"), "calculator");
    const checkout = await tempDir();
    const doc = websiteDoc();
    await writeSnapshotToDisk(checkout, checkoutEntries(doc));
    expect(await fs.readFile(path.join(localRoot, "src/main.ts"), "utf8")).toBe(
      "calculator"
    );
    expect(await fs.readFile(path.join(checkout, "src/main.ts"), "utf8")).toBe(
      "website main"
    );
  });

  it("compares trees and keeps local-only files out of the sync plan", () => {
    const doc = websiteDoc();
    const shared = sharedTextMap(doc);
    const local = new Map([
      ["src/main.ts", "calculator"],
      ["src/local-only.ts", "mine"]
    ]);
    const diff = compareProjectTrees(shared, local);
    expect(diff.changed.map((item) => item.path)).toEqual(["src/main.ts"]);
    expect(diff.localOnly.map((item) => item.path)).toEqual(["src/local-only.ts"]);
    expect(diff.sharedOnly.map((item) => item.path)).toEqual(["README.md"]);

    const keep = buildSyncPlan(
      diff,
      checkoutEntries(doc),
      new Map([["src/main.ts", "keep-local"]]),
      true
    );
    expect(keep.skip).toEqual(["src/main.ts"]);
    expect(keep.preserveLocalOnly).toEqual(["src/local-only.ts"]);
    expect(keep.overwrite).toEqual([]);
    expect(keep.create.some((entry) => entry.path === "README.md")).toBe(true);
  });

  it("lists virtual children from the shared manifest", () => {
    const children = listVirtualChildren(uniqueEntriesByPath(websiteDoc()), "");
    expect(children.map((item) => item.name).sort()).toEqual(["README.md", "src"]);
    const src = listVirtualChildren(uniqueEntriesByPath(websiteDoc()), "src");
    expect(src).toEqual([{ name: "main.ts", kind: "file" }]);
  });

  it("accepts virtual URI paths only for the bound session", () => {
    expect(relativeFromVirtualParts("cs-abc", "cs-abc", "/src/main.ts")).toBe(
      "src/main.ts"
    );
    expect(relativeFromVirtualParts("cs-abc", "cs-abc", "/")).toBe("");
    expect(relativeFromVirtualParts("cs-abc", "cs-other", "/src/main.ts")).toBeNull();
    expect(relativeFromVirtualParts("cs-abc", "cs-abc", "/../secret")).toBeNull();
  });

  it("collects local text without following unrelated folders", async () => {
    const root = await tempDir();
    await fs.mkdir(path.join(root, "src"));
    await fs.writeFile(path.join(root, "src/main.ts"), "calc");
    const map = await collectLocalTextMap(root);
    expect(map.get("src/main.ts")).toBe("calc");
  });

  it("overwrites an existing checkout file and refuses path traversal", async () => {
    const dest = await tempDir();
    const other = await tempDir();
    await fs.writeFile(path.join(other, "secret.ts"), "secret");
    const written = await writeSnapshotToDisk(dest, checkoutEntries(websiteDoc()));
    expect(written.ok).toBe(true);
    expect((await persistRemoteTextFile(dest, "src/main.ts", "remote-website")).ok).toBe(
      true
    );
    expect(await fs.readFile(path.join(dest, "src/main.ts"), "utf8")).toBe(
      "remote-website"
    );
    expect((await persistRemoteMove(dest, "src/main.ts", "src/app.ts")).ok).toBe(true);
    expect((await persistRemoteDelete(dest, "README.md")).ok).toBe(true);
    expect((await persistRemoteTextFile(dest, "../secret.ts", "pwned")).ok).toBe(false);
    expect(await fs.readFile(path.join(other, "secret.ts"), "utf8")).toBe("secret");
  });
});
