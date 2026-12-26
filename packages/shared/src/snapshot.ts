import fs from "node:fs/promises";
import path from "node:path";
import type * as Y from "yjs";
import { matchExclude, normalizeRelativePath } from "./paths.js";
import {
  getFileText,
  uniqueEntriesByPath,
  type ProjectEntry
} from "./project.js";

export const CODESYNC_URI_SCHEME = "codesync";
export const MAX_PROJECT_FILES = 2_000;
export const MAX_PROJECT_TEXT_BYTES = 32 * 1024 * 1024;
export const BACKUP_DIR_NAME = ".codesync-backup";

export type JoinMode = "virtual" | "checkout" | "sync-folder";
export type ConflictChoice = "keep-local" | "use-shared";

export interface ProjectStats {
  files: number;
  dirs: number;
  omitted: number;
  textBytes: number;
}

export interface SnapshotEntry {
  path: string;
  kind: "file" | "dir";
  content?: string;
  omitted?: boolean;
  binary?: boolean;
}

export interface TreeDiffEntry {
  path: string;
  sharedBytes?: number;
  localBytes?: number;
}

export interface TreeDiff {
  sharedOnly: TreeDiffEntry[];
  localOnly: TreeDiffEntry[];
  changed: TreeDiffEntry[];
  identical: TreeDiffEntry[];
}

export interface SyncPlan {
  create: SnapshotEntry[];
  overwrite: SnapshotEntry[];
  skip: string[];
  preserveLocalOnly: string[];
}

export interface WriteSnapshotResult {
  ok: boolean;
  written: string[];
  reason?: string;
}

const IGNORED_EMPTY_NAMES = new Set([
  ".DS_Store",
  ".gitkeep",
  "Thumbs.db"
]);

export function projectStats(ydoc: Y.Doc): ProjectStats {
  const entries = uniqueEntriesByPath(ydoc);
  let files = 0;
  let dirs = 0;
  let omitted = 0;
  let textBytes = 0;
  for (const entry of entries) {
    if (entry.kind === "dir") {
      dirs += 1;
      continue;
    }
    if (entry.binary || entry.omitted) {
      omitted += 1;
      continue;
    }
    files += 1;
    textBytes += Buffer.byteLength(
      getFileText(ydoc, entry.id)?.toString() ?? "",
      "utf8"
    );
  }
  return { files, dirs, omitted, textBytes };
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatProjectStats(stats: ProjectStats): string {
  const parts = [
    `${stats.files} text file(s)`,
    `${stats.dirs} folder(s)`,
    formatBytes(stats.textBytes)
  ];
  if (stats.omitted > 0) {
    parts.push(`${stats.omitted} omitted binary/oversize file(s)`);
  }
  return parts.join(", ");
}

export function projectWithinTransferLimits(stats: ProjectStats): {
  ok: boolean;
  reason?: string;
} {
  if (stats.files > MAX_PROJECT_FILES) {
    return {
      ok: false,
      reason: `This project has ${stats.files} text files (limit ${MAX_PROJECT_FILES}). Use a virtual workspace instead of copying it to disk.`
    };
  }
  if (stats.textBytes > MAX_PROJECT_TEXT_BYTES) {
    return {
      ok: false,
      reason: `This project is ${formatBytes(stats.textBytes)} of text (limit ${formatBytes(MAX_PROJECT_TEXT_BYTES)}). Use a virtual workspace instead of copying it to disk.`
    };
  }
  return { ok: true };
}

export function snapshotFromDoc(ydoc: Y.Doc): SnapshotEntry[] {
  const ordered = [...uniqueEntriesByPath(ydoc)].sort(
    (a, b) =>
      a.path.split("/").length - b.path.split("/").length ||
      a.path.localeCompare(b.path)
  );
  return ordered.map((entry) => toSnapshotEntry(ydoc, entry));
}

export function checkoutEntries(ydoc: Y.Doc): SnapshotEntry[] {
  return snapshotFromDoc(ydoc).filter((entry) => !entry.omitted && !entry.binary);
}

function toSnapshotEntry(ydoc: Y.Doc, entry: ProjectEntry): SnapshotEntry {
  if (entry.kind === "dir") {
    return { path: entry.path, kind: "dir" };
  }
  if (entry.binary || entry.omitted) {
    return {
      path: entry.path,
      kind: "file",
      omitted: true,
      binary: entry.binary
    };
  }
  return {
    path: entry.path,
    kind: "file",
    content: getFileText(ydoc, entry.id)?.toString() ?? ""
  };
}

export function sharedTextMap(ydoc: Y.Doc): Map<string, string> {
  const map = new Map<string, string>();
  for (const entry of checkoutEntries(ydoc)) {
    if (entry.kind === "file") {
      map.set(entry.path, entry.content ?? "");
    }
  }
  return map;
}

export function compareProjectTrees(
  shared: ReadonlyMap<string, string>,
  local: ReadonlyMap<string, string>
): TreeDiff {
  const diff: TreeDiff = {
    sharedOnly: [],
    localOnly: [],
    changed: [],
    identical: []
  };
  for (const [path, content] of shared) {
    const localContent = local.get(path);
    if (localContent === undefined) {
      diff.sharedOnly.push({ path, sharedBytes: byteLen(content) });
      continue;
    }
    if (localContent === content) {
      diff.identical.push({ path });
      continue;
    }
    diff.changed.push({
      path,
      sharedBytes: byteLen(content),
      localBytes: byteLen(localContent)
    });
  }
  for (const [path, content] of local) {
    if (!shared.has(path)) {
      diff.localOnly.push({ path, localBytes: byteLen(content) });
    }
  }
  return diff;
}

export function buildSyncPlan(
  diff: TreeDiff,
  snapshot: readonly SnapshotEntry[],
  choices: ReadonlyMap<string, ConflictChoice>,
  createMissing: boolean
): SyncPlan {
  const byPath = new Map(snapshot.map((entry) => [entry.path, entry]));
  const create: SnapshotEntry[] = [];
  if (createMissing) {
    for (const item of diff.sharedOnly) {
      const entry = byPath.get(item.path);
      if (entry) {
        create.push(entry);
        const parent = parentSnapshotDirs(entry.path, byPath);
        for (const dir of parent) {
          if (!create.some((item) => item.path === dir.path)) {
            create.push(dir);
          }
        }
      }
    }
  }
  const overwrite: SnapshotEntry[] = [];
  const skip: string[] = [];
  for (const item of diff.changed) {
    if (choices.get(item.path) === "use-shared") {
      const entry = byPath.get(item.path);
      if (entry) {
        overwrite.push(entry);
      }
    } else {
      skip.push(item.path);
    }
  }
  return {
    create,
    overwrite,
    skip,
    preserveLocalOnly: diff.localOnly.map((item) => item.path)
  };
}

function parentSnapshotDirs(
  filePath: string,
  byPath: Map<string, SnapshotEntry>
): SnapshotEntry[] {
  const dirs: SnapshotEntry[] = [];
  const parts = filePath.split("/");
  let acc = "";
  for (let i = 0; i < parts.length - 1; i += 1) {
    acc = acc ? `${acc}/${parts[i]}` : parts[i] ?? "";
    const entry = byPath.get(acc);
    if (entry?.kind === "dir") {
      dirs.push(entry);
    } else {
      dirs.push({ path: acc, kind: "dir" });
    }
  }
  return dirs;
}

export function formatTreeDiff(diff: TreeDiff): string {
  return [
    `${diff.sharedOnly.length} shared file(s) missing locally`,
    `${diff.changed.length} file(s) with different contents`,
    `${diff.localOnly.length} local-only file(s) (kept by default)`,
    `${diff.identical.length} identical file(s)`
  ].join("\n");
}

export function relativeFromVirtualParts(
  sessionId: string,
  authority: string,
  uriPath: string
): string | null {
  if (authority !== sessionId) {
    return null;
  }
  const trimmed = uriPath.replace(/^\/+/, "").replace(/\/+$/, "");
  if (trimmed.length === 0) {
    return "";
  }
  return normalizeRelativePath(trimmed);
}

export function virtualUriPath(relativePath: string): string {
  if (relativePath === "") {
    return "/";
  }
  return `/${relativePath}`;
}

export function listVirtualChildren(
  entries: readonly ProjectEntry[],
  dir: string
): { name: string; kind: "file" | "dir" }[] {
  const prefix = dir === "" ? "" : `${dir}/`;
  const children = new Map<string, "file" | "dir">();
  for (const entry of entries) {
    if (dir !== "" && entry.path === dir) {
      continue;
    }
    if (dir !== "" && !entry.path.startsWith(prefix)) {
      continue;
    }
    if (dir === "" && entry.path.length === 0) {
      continue;
    }
    const rest = prefix ? entry.path.slice(prefix.length) : entry.path;
    const name = rest.split("/")[0];
    if (!name) {
      continue;
    }
    const direct = rest === name;
    const kind = direct ? entry.kind : "dir";
    const existing = children.get(name);
    if (!existing || existing === "file") {
      children.set(name, kind);
    }
  }
  return [...children.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, kind]) => ({ name, kind }));
}

export function safeJoinDestination(
  destinationRoot: string,
  relativePath: string
): string | null {
  const root = path.resolve(destinationRoot);
  const normalized =
    relativePath === "" ? "" : normalizeRelativePath(relativePath);
  if (relativePath !== "" && !normalized) {
    return null;
  }
  const target =
    normalized === "" || normalized === null
      ? root
      : path.resolve(root, ...normalized.split("/"));
  const rootWithSep = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  if (target !== root && !target.startsWith(rootWithSep)) {
    return null;
  }
  return target;
}

export async function destinationIsEmpty(destinationRoot: string): Promise<{
  ok: boolean;
  reason?: string;
}> {
  try {
    const stat = await fs.lstat(destinationRoot);
    if (stat.isSymbolicLink()) {
      return { ok: false, reason: "Destination cannot be a symbolic link." };
    }
    if (!stat.isDirectory()) {
      return { ok: false, reason: "Destination must be a folder." };
    }
  } catch {
    return { ok: true };
  }
  const names = await fs.readdir(destinationRoot);
  const meaningful = names.filter((name) => !IGNORED_EMPTY_NAMES.has(name));
  if (meaningful.length > 0) {
    return {
      ok: false,
      reason:
        "Destination must be empty. Choose a new folder so CodeSync cannot overwrite another project."
    };
  }
  return { ok: true };
}

export async function writeSnapshotToDisk(
  destinationRoot: string,
  entries: readonly SnapshotEntry[]
): Promise<WriteSnapshotResult> {
  const empty = await destinationIsEmpty(destinationRoot);
  if (!empty.ok) {
    return { ok: false, written: [], reason: empty.reason };
  }
  await fs.mkdir(destinationRoot, { recursive: true });
  const written: string[] = [];
  try {
    const ordered = [...entries].sort(
      (a, b) =>
        a.path.split("/").length - b.path.split("/").length ||
        a.path.localeCompare(b.path)
    );
    for (const entry of ordered) {
      const target = safeJoinDestination(destinationRoot, entry.path);
      if (!target) {
        throw new Error(`Rejected unsafe path ${entry.path}`);
      }
      if (entry.kind === "dir") {
        await fs.mkdir(target, { recursive: true });
        written.push(entry.path);
        continue;
      }
      if (entry.omitted || entry.binary || entry.content === undefined) {
        continue;
      }
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, entry.content, { encoding: "utf8", flag: "wx" });
      written.push(entry.path);
    }
    return { ok: true, written };
  } catch (error) {
    await removeWrittenPaths(destinationRoot, written);
    return {
      ok: false,
      written: [],
      reason: error instanceof Error ? error.message : String(error)
    };
  }
}

/**
 * Overwrite one checkout file after an accepted remote Yjs update.
 * Unlike writeSnapshotToDisk this does not require an empty destination.
 */
export async function persistRemoteTextFile(
  destinationRoot: string,
  relativePath: string,
  content: string
): Promise<WriteSnapshotResult> {
  const target = safeJoinDestination(destinationRoot, relativePath);
  if (!target) {
    return {
      ok: false,
      written: [],
      reason: `Rejected unsafe path ${relativePath}`
    };
  }
  try {
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content, { encoding: "utf8" });
    return { ok: true, written: [relativePath] };
  } catch (error) {
    return {
      ok: false,
      written: [],
      reason: error instanceof Error ? error.message : String(error)
    };
  }
}

export async function persistRemoteDelete(
  destinationRoot: string,
  relativePath: string
): Promise<WriteSnapshotResult> {
  const target = safeJoinDestination(destinationRoot, relativePath);
  if (!target) {
    return {
      ok: false,
      written: [],
      reason: `Rejected unsafe path ${relativePath}`
    };
  }
  try {
    await fs.rm(target, { recursive: true, force: true });
    return { ok: true, written: [relativePath] };
  } catch (error) {
    return {
      ok: false,
      written: [],
      reason: error instanceof Error ? error.message : String(error)
    };
  }
}

export async function persistRemoteMove(
  destinationRoot: string,
  fromPath: string,
  toPath: string
): Promise<WriteSnapshotResult> {
  const from = safeJoinDestination(destinationRoot, fromPath);
  const to = safeJoinDestination(destinationRoot, toPath);
  if (!from || !to) {
    return { ok: false, written: [], reason: "Rejected unsafe path" };
  }
  try {
    await fs.mkdir(path.dirname(to), { recursive: true });
    await fs.rename(from, to);
    return { ok: true, written: [toPath] };
  } catch (error) {
    return {
      ok: false,
      written: [],
      reason: error instanceof Error ? error.message : String(error)
    };
  }
}

export async function removeWrittenPaths(
  destinationRoot: string,
  written: readonly string[]
): Promise<void> {
  const reversed = [...written].sort(
    (a, b) => b.split("/").length - a.split("/").length || b.localeCompare(a)
  );
  for (const relative of reversed) {
    const target = safeJoinDestination(destinationRoot, relative);
    if (!target) {
      continue;
    }
    await fs.rm(target, { recursive: true, force: true });
  }
}

export async function backupLocalFiles(
  destinationRoot: string,
  relativePaths: readonly string[],
  stamp = new Date().toISOString().replace(/[:.]/g, "-")
): Promise<string> {
  const backupRoot = path.join(destinationRoot, BACKUP_DIR_NAME, stamp);
  for (const relative of relativePaths) {
    const source = safeJoinDestination(destinationRoot, relative);
    const dest = safeJoinDestination(backupRoot, relative);
    if (!source || !dest) {
      continue;
    }
    try {
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.copyFile(source, dest);
    } catch {
      // Missing local file — nothing to back up.
    }
  }
  return backupRoot;
}

export async function applySyncPlanToDisk(
  destinationRoot: string,
  plan: SyncPlan
): Promise<WriteSnapshotResult> {
  const written: string[] = [];
  try {
    if (plan.overwrite.length > 0) {
      await backupLocalFiles(
        destinationRoot,
        plan.overwrite.map((entry) => entry.path)
      );
    }
    const ordered = [...plan.create, ...plan.overwrite].sort(
      (a, b) =>
        a.path.split("/").length - b.path.split("/").length ||
        a.path.localeCompare(b.path)
    );
    for (const entry of ordered) {
      const target = safeJoinDestination(destinationRoot, entry.path);
      if (!target) {
        throw new Error(`Rejected unsafe path ${entry.path}`);
      }
      if (entry.kind === "dir") {
        await fs.mkdir(target, { recursive: true });
        written.push(entry.path);
        continue;
      }
      if (entry.content === undefined) {
        continue;
      }
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, entry.content, { encoding: "utf8" });
      written.push(entry.path);
    }
    return { ok: true, written };
  } catch (error) {
    return {
      ok: false,
      written,
      reason: error instanceof Error ? error.message : String(error)
    };
  }
}

export async function collectLocalTextMap(
  destinationRoot: string,
  exclusions: readonly string[] = []
): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  await walkLocal(destinationRoot, "", exclusions, map);
  return map;
}

async function walkLocal(
  root: string,
  prefix: string,
  exclusions: readonly string[],
  into: Map<string, string>
): Promise<void> {
  let names: string[];
  try {
    names = await fs.readdir(root);
  } catch {
    return;
  }
  for (const name of names) {
    const relative = prefix ? `${prefix}/${name}` : name;
    if (IGNORED_EMPTY_NAMES.has(name) || name === BACKUP_DIR_NAME) {
      continue;
    }
    if (exclusions.length > 0 && matchExclude(relative, exclusions)) {
      continue;
    }
    const full = path.join(root, name);
    let stat;
    try {
      stat = await fs.lstat(full);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink()) {
      continue;
    }
    if (stat.isDirectory()) {
      await walkLocal(full, relative, exclusions, into);
      continue;
    }
    if (!stat.isFile()) {
      continue;
    }
    const bytes = await fs.readFile(full);
    if (bytes.includes(0) || bytes.byteLength > 512 * 1024) {
      continue;
    }
    into.set(relative.replace(/\\/g, "/"), bytes.toString("utf8"));
  }
}

function byteLen(value: string): number {
  return Buffer.byteLength(value, "utf8");
}
