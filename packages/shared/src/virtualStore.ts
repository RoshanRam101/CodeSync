import type * as Y from "yjs";
import { isValidSessionId, normalizeSessionId } from "./ids.js";
import {
  CODESYNC_URI_SCHEME,
  listVirtualChildren,
  relativeFromVirtualParts
} from "./snapshot.js";
import {
  findEntryByPath,
  getFileText,
  uniqueEntriesByPath
} from "./project.js";

export const VIRTUAL_RESUME_KEY = "codesync.virtualResume";
/** Same globalState key; payload now covers virtual, checkout, and sync-folder. */
export const PROJECT_RESUME_KEY = VIRTUAL_RESUME_KEY;

export type ResumeJoinMode = "virtual" | "checkout" | "sync-folder";

export interface VirtualResumeState {
  sessionId: string;
  serverUrl: string;
  displayName: string;
}

export interface ProjectResumeState extends VirtualResumeState {
  joinMode: ResumeJoinMode;
  rootUri: string;
  unsyncedPaths?: string[];
}

export type VirtualResolve =
  | { ok: true; relative: string; ready: boolean; sessionId: string }
  | { ok: false; reason: "unbound" | "mismatch" | "invalid" };

/**
 * In-memory association between a codesync:// authority and the shared
 * Y.Doc. Survives the gap between workspace-folder registration and
 * Yjs reconnect after a multi-root reload.
 */
export class VirtualProjectStore {
  private sessionId: string | undefined;
  private ydoc: Y.Doc | undefined;
  private pendingId: string | undefined;

  get boundSessionId(): string | undefined {
    return this.sessionId;
  }

  get expectedSessionId(): string | undefined {
    return this.sessionId ?? this.pendingId;
  }

  get ready(): boolean {
    return Boolean(this.sessionId && this.ydoc);
  }

  markPending(sessionId: string): void {
    this.pendingId = normalizeSessionId(sessionId);
  }

  bind(sessionId: string, ydoc: Y.Doc): void {
    this.sessionId = normalizeSessionId(sessionId);
    this.ydoc = ydoc;
    this.pendingId = undefined;
  }

  unbind(): void {
    this.sessionId = undefined;
    this.ydoc = undefined;
  }

  clear(): void {
    this.sessionId = undefined;
    this.ydoc = undefined;
    this.pendingId = undefined;
  }

  resolve(authority: string, uriPath: string): VirtualResolve {
    const expected = this.expectedSessionId;
    if (!expected) {
      return { ok: false, reason: "unbound" };
    }
    const decoded = decodeVirtualAuthority(authority);
    if (!decoded || !authoritiesMatch(decoded, expected)) {
      return { ok: false, reason: "mismatch" };
    }
    const relative = relativeFromVirtualParts(expected, expected, uriPath);
    if (relative === null) {
      return { ok: false, reason: "invalid" };
    }
    return {
      ok: true,
      relative,
      ready: this.ready,
      sessionId: expected
    };
  }

  stat(
    relative: string
  ): { kind: "dir" | "file"; size: number } | "pending-root" | null {
    if (relative === "" && !this.ready) {
      return this.expectedSessionId ? "pending-root" : null;
    }
    if (!this.ydoc) {
      return relative === "" ? "pending-root" : null;
    }
    if (relative === "") {
      return { kind: "dir", size: 0 };
    }
    const entry = findEntryByPath(this.ydoc, relative);
    if (!entry) {
      return null;
    }
    if (entry.kind === "dir") {
      return { kind: "dir", size: 0 };
    }
    const text = getFileText(this.ydoc, entry.id)?.toString() ?? "";
    return { kind: "file", size: Buffer.byteLength(text, "utf8") };
  }

  readDirectory(
    relative: string
  ): { name: string; kind: "file" | "dir" }[] | "pending" | null {
    if (!this.ready || !this.ydoc) {
      return relative === "" && this.expectedSessionId ? "pending" : null;
    }
    if (relative !== "") {
      const entry = findEntryByPath(this.ydoc, relative);
      if (!entry || entry.kind !== "dir") {
        return null;
      }
    }
    return listVirtualChildren(uniqueEntriesByPath(this.ydoc), relative);
  }

  readFile(relative: string): string | null | "pending" {
    if (!this.ready || !this.ydoc) {
      return this.expectedSessionId ? "pending" : null;
    }
    if (relative === "") {
      return null;
    }
    const entry = findEntryByPath(this.ydoc, relative);
    if (!entry || entry.kind === "dir" || entry.binary || entry.omitted) {
      return entry?.kind === "file" ? "" : null;
    }
    return getFileText(this.ydoc, entry.id)?.toString() ?? "";
  }

  treePaths(): string[] {
    if (!this.ydoc) {
      return [];
    }
    return uniqueEntriesByPath(this.ydoc).map((entry) => entry.path);
  }
}

export function decodeVirtualAuthority(authority: string): string | null {
  if (!authority) {
    return null;
  }
  try {
    return normalizeSessionId(decodeURIComponent(authority));
  } catch {
    return normalizeSessionId(authority);
  }
}

export function authoritiesMatch(left: string, right: string): boolean {
  return left === right || left.toLowerCase() === right.toLowerCase();
}

export function parseProjectResume(value: unknown): ProjectResumeState | null {
  const base = parseVirtualResume(value);
  if (!base) {
    return null;
  }
  const record = value as {
    joinMode?: unknown;
    rootUri?: unknown;
    unsyncedPaths?: unknown;
  };
  const joinMode: ResumeJoinMode =
    record.joinMode === "checkout" ||
    record.joinMode === "sync-folder" ||
    record.joinMode === "virtual"
      ? record.joinMode
      : "virtual";
  if (joinMode === "virtual") {
    return {
      ...base,
      joinMode,
      rootUri:
        typeof record.rootUri === "string" && record.rootUri.length > 0
          ? record.rootUri
          : `${CODESYNC_URI_SCHEME}://${base.sessionId}/`
    };
  }
  if (typeof record.rootUri !== "string" || !record.rootUri.startsWith("file:")) {
    return null;
  }
  const unsyncedPaths = Array.isArray(record.unsyncedPaths)
    ? record.unsyncedPaths.filter((item): item is string => typeof item === "string")
    : undefined;
  return {
    ...base,
    joinMode,
    rootUri: record.rootUri,
    unsyncedPaths
  };
}

export function findResumeWorkspaceFolder(
  folders: readonly { scheme: string; authority: string; uri: string }[],
  resume: ProjectResumeState
): { scheme: string; uri: string } | undefined {
  if (resume.joinMode === "virtual") {
    const id = findVirtualFolderAuthority(folders);
    if (!id || id !== resume.sessionId) {
      return undefined;
    }
    return folders.find((folder) => folder.scheme === CODESYNC_URI_SCHEME);
  }
  const wanted = stripTrailingSlash(resume.rootUri);
  return folders.find(
    (folder) =>
      folder.scheme === "file" && stripTrailingSlash(folder.uri) === wanted
  );
}

function stripTrailingSlash(uri: string): string {
  return uri.replace(/\/+$/, "");
}

export function parseVirtualResume(value: unknown): VirtualResumeState | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const record = value as {
    sessionId?: unknown;
    serverUrl?: unknown;
    displayName?: unknown;
  };
  if (typeof record.sessionId !== "string" || !isValidSessionId(record.sessionId)) {
    return null;
  }
  if (typeof record.serverUrl !== "string" || !/^wss?:\/\//i.test(record.serverUrl)) {
    return null;
  }
  if (typeof record.displayName !== "string" || record.displayName.trim().length === 0) {
    return null;
  }
  return {
    sessionId: normalizeSessionId(record.sessionId),
    serverUrl: record.serverUrl.replace(/\/+$/, ""),
    displayName: record.displayName.trim()
  };
}

export function findVirtualFolderAuthority(
  folders: readonly { scheme: string; authority: string }[]
): string | undefined {
  for (const folder of folders) {
    if (folder.scheme === CODESYNC_URI_SCHEME) {
      return decodeVirtualAuthority(folder.authority) ?? undefined;
    }
  }
  return undefined;
}
