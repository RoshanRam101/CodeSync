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
export const BLOCKED_SESSIONS_KEY = "codesync.blockedSessions";
/** One-shot flag so a post-revoke window reload cannot loop. */
export const REVOKE_RELOAD_KEY = "codesync.revokeReload";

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

export interface VirtualDocumentPlanItem {
  uri: string;
  scheme: string;
  authority: string;
  dirty: boolean;
}

export interface VirtualDocumentCleanupPlan {
  close: string[];
  keepDirty: string[];
}

/**
 * In-memory association between a codesync:// authority and the shared
 * Y.Doc. Survives the gap between workspace-folder registration and
 * Yjs reconnect after a multi-root reload.
 */
export class VirtualProjectStore {
  private sessionId: string | undefined;
  private ydoc: Y.Doc | undefined;
  private pendingId: string | undefined;
  private closedReason: string | undefined;

  get boundSessionId(): string | undefined {
    return this.sessionId;
  }

  get expectedSessionId(): string | undefined {
    return this.sessionId ?? this.pendingId;
  }

  get ready(): boolean {
    return Boolean(this.sessionId && this.ydoc && !this.closedReason);
  }

  get closed(): boolean {
    return Boolean(this.closedReason);
  }

  get closeReason(): string | undefined {
    return this.closedReason;
  }

  markPending(sessionId: string): void {
    this.closedReason = undefined;
    this.pendingId = normalizeSessionId(sessionId);
  }

  bind(sessionId: string, ydoc: Y.Doc): void {
    this.sessionId = normalizeSessionId(sessionId);
    this.ydoc = ydoc;
    this.pendingId = undefined;
    this.closedReason = undefined;
  }

  unbind(): void {
    this.sessionId = undefined;
    this.ydoc = undefined;
  }

  /**
   * Keep resolving this session's codesync:// URIs after live sync ends so
   * leftover editors get a single closed-session error instead of ENOPRO.
   */
  tombstone(sessionId: string, reason: string): void {
    this.sessionId = undefined;
    this.ydoc = undefined;
    this.pendingId = normalizeSessionId(sessionId);
    this.closedReason = reason;
  }

  clear(): void {
    this.sessionId = undefined;
    this.ydoc = undefined;
    this.pendingId = undefined;
    this.closedReason = undefined;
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
  ): { kind: "dir" | "file"; size: number } | "pending-root" | "closed" | null {
    if (this.closedReason) {
      return "closed";
    }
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
  ): { name: string; kind: "file" | "dir" }[] | "pending" | "closed" | null {
    if (this.closedReason) {
      return "closed";
    }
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

  readFile(relative: string): string | null | "pending" | "closed" {
    if (this.closedReason) {
      return "closed";
    }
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

export interface RevokeReloadState {
  sessionId: string;
  message: string;
}

export interface RevokeCleanupInput {
  reason: "revoked" | "other";
  mode: "file" | "project";
  backing?: "disk" | "virtual";
  hasVirtualFolder: boolean;
  dirtyVirtualCount: number;
  reloadAlreadyPending: boolean;
}

export type RevokeCleanupDecision =
  | { action: "notify-only" }
  | { action: "reload"; needsConfirmation: boolean; dirtyCount: number };

/**
 * VS Code often leaves a removed codesync:// workspace folder visible in
 * Explorer until the window reloads. Hosts and disk-backed joiners must not
 * reload. A pending one-shot flag prevents reload loops after activate.
 */
export function planRevokeWorkspaceCleanup(
  input: RevokeCleanupInput
): RevokeCleanupDecision {
  if (input.reloadAlreadyPending || input.reason !== "revoked") {
    return { action: "notify-only" };
  }
  if (
    input.mode !== "project" ||
    input.backing !== "virtual" ||
    !input.hasVirtualFolder
  ) {
    return { action: "notify-only" };
  }
  return {
    action: "reload",
    needsConfirmation: input.dirtyVirtualCount > 0,
    dirtyCount: input.dirtyVirtualCount
  };
}

export function shouldExecuteRevokeReload(
  decision: RevokeCleanupDecision,
  confirmation: "not-required" | "accepted" | "cancelled"
): boolean {
  if (decision.action !== "reload") {
    return false;
  }
  if (!decision.needsConfirmation) {
    return confirmation !== "cancelled";
  }
  return confirmation === "accepted";
}

export function parseRevokeReloadState(value: unknown): RevokeReloadState | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const record = value as { sessionId?: unknown; message?: unknown };
  if (typeof record.sessionId !== "string" || !isValidSessionId(record.sessionId)) {
    return null;
  }
  if (typeof record.message !== "string" || record.message.trim().length === 0) {
    return null;
  }
  return {
    sessionId: normalizeSessionId(record.sessionId),
    message: record.message.trim()
  };
}

export function planVirtualDocumentCleanup(
  documents: readonly VirtualDocumentPlanItem[],
  sessionId: string
): VirtualDocumentCleanupPlan {
  const close: string[] = [];
  const keepDirty: string[] = [];
  const wanted = normalizeSessionId(sessionId);
  for (const document of documents) {
    if (document.scheme !== CODESYNC_URI_SCHEME) {
      continue;
    }
    const authority = decodeVirtualAuthority(document.authority);
    if (!authority || !authoritiesMatch(authority, wanted)) {
      continue;
    }
    if (document.dirty) {
      keepDirty.push(document.uri);
    } else {
      close.push(document.uri);
    }
  }
  return { close, keepDirty };
}

export function parseBlockedSessions(
  value: unknown
): Record<string, "revoked"> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  const blocked: Record<string, "revoked"> = {};
  for (const [key, status] of Object.entries(value as Record<string, unknown>)) {
    if (status === "revoked" && isValidSessionId(key)) {
      blocked[normalizeSessionId(key)] = "revoked";
    }
  }
  return blocked;
}

export function isSessionBlocked(
  blocked: Record<string, "revoked">,
  sessionId: string
): boolean {
  return blocked[normalizeSessionId(sessionId)] === "revoked";
}

export function withSessionBlocked(
  blocked: Record<string, "revoked">,
  sessionId: string
): Record<string, "revoked"> {
  return { ...blocked, [normalizeSessionId(sessionId)]: "revoked" };
}

export function shouldRestoreProject(
  resume: ProjectResumeState | null,
  blocked: Record<string, "revoked">
): boolean {
  if (!resume) {
    return false;
  }
  return !isSessionBlocked(blocked, resume.sessionId);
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
