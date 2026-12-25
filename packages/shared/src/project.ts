import { randomBytes } from "node:crypto";
import * as Y from "yjs";
import { matchExclude, normalizeRelativePath, replacePathPrefix } from "./paths.js";

export const META_MAP = "meta";
export const ENTRIES_MAP = "entries";
export const CONTENTS_MAP = "contents";
export const FILE_TEXT_PREFIX = "cs-file:";
export const SESSION_KIND_FILE = "file";
export const SESSION_KIND_PROJECT = "project";
export const PROJECT_ORIGIN = "codesync-project";
export const MAX_FILE_BYTES = 512 * 1024;

export const DEFAULT_EXCLUSIONS = [
  "node_modules",
  ".git",
  ".svn",
  ".hg",
  "dist",
  "out",
  "build",
  "coverage",
  ".next",
  ".turbo",
  ".cache",
  ".env",
  ".env.*",
  "*.vsix",
  ".DS_Store",
  ".vscode-test",
  ".vscode-test-user-data",
  ".codesync-backup"
] as const;

export const TEXT_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json",
  ".md",
  ".txt",
  ".html",
  ".htm",
  ".css",
  ".scss",
  ".less",
  ".yaml",
  ".yml",
  ".toml",
  ".xml",
  ".svg",
  ".py",
  ".java",
  ".c",
  ".h",
  ".cpp",
  ".cc",
  ".hpp",
  ".cs",
  ".go",
  ".rs",
  ".rb",
  ".php",
  ".sh",
  ".bash",
  ".zsh",
  ".sql",
  ".graphql",
  ".vue",
  ".svelte",
  ".gitignore",
  ".editorconfig"
]);

export type SessionKind = "file" | "project";
export type EntryKind = "file" | "dir";

export interface ProjectEntry {
  id: string;
  path: string;
  kind: EntryKind;
  binary: boolean;
  omitted: boolean;
}

export interface LocalFileSeed {
  path: string;
  kind: EntryKind;
  content?: string;
  binary?: boolean;
  omitted?: boolean;
}

export function generateFileId(): string {
  return `f-${randomBytes(6).toString("hex")}`;
}

export function isTextPath(relativePath: string): boolean {
  const normalized = normalizeRelativePath(relativePath);
  if (!normalized) {
    return false;
  }
  const base = normalized.split("/").pop() ?? normalized;
  if (TEXT_EXTENSIONS.has(base)) {
    return true;
  }
  const dot = base.lastIndexOf(".");
  if (dot < 0) {
    return true;
  }
  return TEXT_EXTENSIONS.has(base.slice(dot).toLowerCase());
}

export function looksBinary(bytes: Uint8Array): boolean {
  const sample = bytes.subarray(0, 8192);
  return sample.includes(0);
}

export function sessionKind(ydoc: Y.Doc): SessionKind {
  if (!ydoc.share.has(META_MAP) && !ydoc.share.has(ENTRIES_MAP)) {
    return SESSION_KIND_FILE;
  }
  const kind = ydoc.share.has(META_MAP)
    ? ydoc.getMap(META_MAP).get("kind")
    : undefined;
  if (kind === SESSION_KIND_PROJECT) {
    return SESSION_KIND_PROJECT;
  }
  if (ydoc.share.has(ENTRIES_MAP) && ydoc.getMap(ENTRIES_MAP).size > 0) {
    return SESSION_KIND_PROJECT;
  }
  return SESSION_KIND_FILE;
}

export function ensureProjectDoc(ydoc: Y.Doc): void {
  ydoc.getMap(META_MAP).set("kind", SESSION_KIND_PROJECT);
}

export function parseEntry(id: string, value: unknown): ProjectEntry | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const record = value as {
    path?: unknown;
    kind?: unknown;
    binary?: unknown;
    omitted?: unknown;
  };
  const path = normalizeRelativePath(record.path);
  if (!path) {
    return null;
  }
  const kind = record.kind === "dir" ? "dir" : record.kind === "file" ? "file" : null;
  if (!kind) {
    return null;
  }
  return {
    id,
    path,
    kind,
    binary: record.binary === true,
    omitted: record.omitted === true
  };
}

export function listEntries(ydoc: Y.Doc): ProjectEntry[] {
  const entries = ydoc.getMap(ENTRIES_MAP);
  const result: ProjectEntry[] = [];
  for (const [id, value] of entries.entries()) {
    const parsed = parseEntry(id, value);
    if (parsed) {
      result.push(parsed);
    }
  }
  result.sort((a, b) => a.path.localeCompare(b.path) || a.id.localeCompare(b.id));
  return result;
}

/** One occupant per path; the lexicographically smallest file id wins. */
export function uniqueEntriesByPath(ydoc: Y.Doc): ProjectEntry[] {
  const byPath = new Map<string, ProjectEntry>();
  for (const entry of listEntries(ydoc)) {
    const existing = byPath.get(entry.path);
    if (!existing || entry.id < existing.id) {
      byPath.set(entry.path, entry);
    }
  }
  return [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
}

export function findEntryByPath(ydoc: Y.Doc, path: string): ProjectEntry | null {
  const normalized = normalizeRelativePath(path);
  if (!normalized) {
    return null;
  }
  return uniqueEntriesByPath(ydoc).find((entry) => entry.path === normalized) ?? null;
}

export function findEntryById(ydoc: Y.Doc, id: string): ProjectEntry | null {
  return parseEntry(id, ydoc.getMap(ENTRIES_MAP).get(id));
}

export function fileTextName(fileId: string): string {
  return `${FILE_TEXT_PREFIX}${fileId}`;
}

/**
 * Duck-type Y.Text. `instanceof` fails when the VS Code extension bundle
 * contains more than one copy of yjs (extension vs y-websocket vs shared).
 */
export function isYText(value: unknown): value is Y.Text {
  if (value instanceof Y.Text) {
    return true;
  }
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as {
    insert?: unknown;
    delete?: unknown;
    observe?: unknown;
    toDelta?: unknown;
  };
  return (
    typeof record.insert === "function" &&
    typeof record.delete === "function" &&
    typeof record.observe === "function" &&
    typeof record.toDelta === "function"
  );
}

export function getFileText(ydoc: Y.Doc, fileId: string): Y.Text | null {
  const name = fileTextName(fileId);
  if (ydoc.share.has(name)) {
    return ydoc.getText(name);
  }
  if (ydoc.share.has(CONTENTS_MAP)) {
    const nested = ydoc.getMap(CONTENTS_MAP).get(fileId);
    if (isYText(nested)) {
      return nested;
    }
  }
  return null;
}

/**
 * Per-file CRDT text uses a top-level named Y.Text (`cs-file:<id>`), the
 * same mechanism as single-file sessions. Nested `Y.Map` values are still
 * read so sessions created before this fix keep their content.
 */
export function ensureFileText(ydoc: Y.Doc, fileId: string): Y.Text {
  const existing = getFileText(ydoc, fileId);
  if (existing) {
    return existing;
  }
  return ydoc.getText(fileTextName(fileId));
}

export function clearFileText(ydoc: Y.Doc, fileId: string): void {
  if (ydoc.share.has(CONTENTS_MAP)) {
    ydoc.getMap(CONTENTS_MAP).delete(fileId);
  }
  const text = getFileText(ydoc, fileId);
  if (text && text.length > 0) {
    text.delete(0, text.length);
  }
}

function ensureParentDirs(ydoc: Y.Doc, path: string): void {
  const segments = path.split("/");
  let acc = "";
  for (let i = 0; i < segments.length - 1; i += 1) {
    const segment = segments[i];
    if (!segment) {
      continue;
    }
    acc = acc ? `${acc}/${segment}` : segment;
    const existing = findEntryByPath(ydoc, acc);
    if (existing) {
      continue;
    }
    const id = generateFileId();
    ydoc.getMap(ENTRIES_MAP).set(id, {
      path: acc,
      kind: "dir",
      binary: false,
      omitted: false
    });
  }
}

export function upsertDir(ydoc: Y.Doc, path: string): ProjectEntry | null {
  const normalized = normalizeRelativePath(path);
  if (!normalized) {
    return null;
  }
  ensureParentDirs(ydoc, normalized);
  const existing = findEntryByPath(ydoc, normalized);
  if (existing) {
    return existing.kind === "dir" ? existing : null;
  }
  const id = generateFileId();
  ydoc.getMap(ENTRIES_MAP).set(id, {
    path: normalized,
    kind: "dir",
    binary: false,
    omitted: false
  });
  return findEntryById(ydoc, id);
}

export function upsertFile(
  ydoc: Y.Doc,
  path: string,
  options?: {
    content?: string;
    binary?: boolean;
    omitted?: boolean;
    id?: string;
    /** When false, do not replace non-empty Y.Text with disk bytes. */
    replace?: boolean;
  }
): ProjectEntry | null {
  const normalized = normalizeRelativePath(path);
  if (!normalized) {
    return null;
  }
  const existing = findEntryByPath(ydoc, normalized);
  if (existing?.kind === "dir") {
    return null;
  }
  ensureParentDirs(ydoc, normalized);
  const id = existing?.id ?? options?.id ?? generateFileId();
  const binary = options?.binary === true;
  const omitted = options?.omitted === true || binary;
  ydoc.getMap(ENTRIES_MAP).set(id, {
    path: normalized,
    kind: "file",
    binary,
    omitted
  });
  if (!omitted) {
    const text = ensureFileText(ydoc, id);
    if (options?.content !== undefined) {
      const next = options.content;
      const replace = options.replace !== false;
      if (text.length === 0 && next.length > 0) {
        text.insert(0, next);
      } else if (replace && text.toString() !== next) {
        text.delete(0, text.length);
        if (next.length > 0) {
          text.insert(0, next);
        }
      }
    }
  }
  return findEntryById(ydoc, id);
}

export function deleteEntry(ydoc: Y.Doc, path: string): string[] {
  const normalized = normalizeRelativePath(path);
  if (!normalized) {
    return [];
  }
  const removed: string[] = [];
  const entries = ydoc.getMap(ENTRIES_MAP);
  const contents = ydoc.getMap(CONTENTS_MAP);
  for (const entry of listEntries(ydoc)) {
    if (entry.path === normalized || entry.path.startsWith(`${normalized}/`)) {
      entries.delete(entry.id);
      contents.delete(entry.id);
      clearFileText(ydoc, entry.id);
      removed.push(entry.id);
    }
  }
  return removed;
}

export function renameEntry(
  ydoc: Y.Doc,
  from: string,
  to: string
): { ok: boolean; reason?: string; id?: string } {
  const source = normalizeRelativePath(from);
  const dest = normalizeRelativePath(to);
  if (!source || !dest) {
    return { ok: false, reason: "invalid-path" };
  }
  if (source === dest) {
    return { ok: true };
  }
  const entry = findEntryByPath(ydoc, source);
  if (!entry) {
    return { ok: false, reason: "missing" };
  }
  const occupant = findEntryByPath(ydoc, dest);
  if (occupant && occupant.id !== entry.id) {
    return { ok: false, reason: "occupied", id: occupant.id };
  }
  ensureParentDirs(ydoc, dest);
  const entries = ydoc.getMap(ENTRIES_MAP);
  for (const item of listEntries(ydoc)) {
    const nextPath =
      item.id === entry.id
        ? dest
        : replacePathPrefix(item.path, source, dest);
    if (!nextPath || nextPath === item.path) {
      if (item.id === entry.id) {
        entries.set(item.id, {
          path: dest,
          kind: item.kind,
          binary: item.binary,
          omitted: item.omitted
        });
      }
      continue;
    }
    entries.set(item.id, {
      path: nextPath,
      kind: item.kind,
      binary: item.binary,
      omitted: item.omitted
    });
  }
  return { ok: true, id: entry.id };
}

export function importLocalTree(
  ydoc: Y.Doc,
  seeds: readonly LocalFileSeed[],
  exclusions: readonly string[] = DEFAULT_EXCLUSIONS
): ProjectEntry[] {
  ensureProjectDoc(ydoc);
  const created: ProjectEntry[] = [];
  ydoc.transact(() => {
    for (const seed of seeds) {
      const path = normalizeRelativePath(seed.path);
      if (!path || matchExclude(path, exclusions)) {
        continue;
      }
      if (seed.kind === "dir") {
        const entry = upsertDir(ydoc, path);
        if (entry) {
          created.push(entry);
        }
        continue;
      }
      const entry = upsertFile(ydoc, path, {
        content: seed.content,
        binary: seed.binary,
        omitted: seed.omitted
      });
      if (entry) {
        created.push(entry);
      }
    }
  }, PROJECT_ORIGIN);
  return created;
}

export function projectPreview(ydoc: Y.Doc): string {
  if (sessionKind(ydoc) !== SESSION_KIND_PROJECT) {
    return ydoc.getText("content").toString();
  }
  const lines = uniqueEntriesByPath(ydoc).map((entry) =>
    `${entry.kind === "dir" ? "d" : entry.binary ? "b" : "f"} ${entry.path}`
  );
  return `project\n${lines.join("\n")}`;
}

export function conflictingPathIds(ydoc: Y.Doc): Map<string, string[]> {
  const grouped = new Map<string, string[]>();
  for (const entry of listEntries(ydoc)) {
    const list = grouped.get(entry.path) ?? [];
    list.push(entry.id);
    grouped.set(entry.path, list);
  }
  for (const [path, ids] of grouped) {
    if (ids.length < 2) {
      grouped.delete(path);
    } else {
      ids.sort();
      grouped.set(path, ids);
    }
  }
  return grouped;
}
