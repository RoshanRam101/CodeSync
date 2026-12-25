import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import * as Y from "yjs";
import { decodeRelativeIndex, encodeRelativeIndex } from "./awareness.js";
import { isPathPrefix, normalizeRelativePath } from "./paths.js";
import {
  FILE_TEXT_PREFIX,
  getFileText,
  listEntries,
  sessionKind,
  type ProjectEntry
} from "./project.js";
import { projectTextFiles } from "./projectHydration.js";
import { MESSAGE_LOCK, MESSAGE_SYNC, YTEXT_FIELD } from "./protocol.js";

export { MESSAGE_LOCK };
export const FILE_SESSION_LOCK_ID = YTEXT_FIELD;
export const DEFAULT_LOCK_LEASE_MS = 45_000;
export const DEFAULT_LOCK_RENEW_MS = 15_000;
export const MAX_LOCK_MESSAGE_BYTES = 32_768;

export type LockKind = "file" | "range";
export type FsOpKind = "rename" | "delete";
export const FS_ORIGIN = "codesync-fs";

export interface LockRange {
  start: number[];
  end: number[];
}

export interface EditingLock {
  lockId: string;
  ownerId: string;
  fileId: string;
  kind: LockKind;
  range: LockRange | null;
  createdAt: number;
  expiresAt: number;
}

export interface LockView extends EditingLock {
  ownerName: string;
  ownerColor: string;
}

export interface TextSpan {
  start: number;
  oldEnd: number;
  newEnd: number;
}

export interface TextChange {
  fileId: string;
  span: TextSpan;
}

export interface EntryChange {
  fileId: string;
  kind: "delete" | "path";
}

export type LockMessage =
  | { type: "hello"; ownerId: string; leaseMs: number; renewMs: number }
  | { type: "state"; protectionEnabled: boolean; locks: LockView[]; now: number }
  | { type: "enable" }
  | { type: "disable" }
  | { type: "acquire"; requestId: string; fileId: string; kind: LockKind; range?: LockRange }
  | { type: "release"; lockId: string }
  | { type: "renew"; lockIds: string[] }
  | {
      type: "result";
      requestId: string;
      ok: boolean;
      reason?: string;
      lock?: LockView;
    }
  | {
      type: "fs-op";
      requestId: string;
      op: FsOpKind;
      from: string;
      to?: string;
    }
  | {
      type: "fs-result";
      requestId: string;
      ok: boolean;
      reason?: string;
      from?: string;
      to?: string;
    }
  | { type: "rejected-update"; reason: string; fileId?: string };

export interface FsOpVerdict {
  ok: boolean;
  reason?: string;
  fileId?: string;
}

export function generateOwnerId(): string {
  return `own-${randomHex(8)}`;
}

export function generateLockId(): string {
  return `lock-${randomHex(8)}`;
}

export function generateRequestId(): string {
  return `req-${randomHex(6)}`;
}

export function encodeLockMessage(message: LockMessage): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, MESSAGE_LOCK);
  encoding.writeVarString(encoder, JSON.stringify(message));
  return encoding.toUint8Array(encoder);
}

export function decodeLockMessage(data: Uint8Array): LockMessage | null {
  if (data.byteLength === 0 || data.byteLength > MAX_LOCK_MESSAGE_BYTES) {
    return null;
  }
  try {
    const decoder = decoding.createDecoder(data);
    const type = decoding.readVarUint(decoder);
    if (type !== MESSAGE_LOCK) {
      return null;
    }
    const raw = decoding.readVarString(decoder);
    const parsed = JSON.parse(raw) as LockMessage;
    if (!parsed || typeof parsed !== "object" || typeof parsed.type !== "string") {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function peekMessageType(data: Uint8Array): number | null {
  try {
    const decoder = decoding.createDecoder(data);
    return decoding.readVarUint(decoder);
  } catch {
    return null;
  }
}

export function encodeSyncUpdateFrame(update: Uint8Array): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, MESSAGE_SYNC);
  encoding.writeVarUint(encoder, 2);
  encoding.writeVarUint8Array(encoder, update);
  return encoding.toUint8Array(encoder);
}

export function changedSpan(before: string, after: string): TextSpan {
  let start = 0;
  const minLen = Math.min(before.length, after.length);
  while (start < minLen && before[start] === after[start]) {
    start += 1;
  }
  let oldEnd = before.length;
  let newEnd = after.length;
  while (
    oldEnd > start &&
    newEnd > start &&
    before[oldEnd - 1] === after[newEnd - 1]
  ) {
    oldEnd -= 1;
    newEnd -= 1;
  }
  return { start, oldEnd, newEnd };
}

/**
 * Insertion at the lock start is blocked; insertion at the lock end is allowed.
 * Any delete/replace that touches [lockStart, lockEnd) is blocked.
 */
export function contentChangeSpan(change: {
  rangeOffset: number;
  rangeLength: number;
  text: string;
}): TextSpan {
  return {
    start: change.rangeOffset,
    oldEnd: change.rangeOffset + change.rangeLength,
    newEnd: change.rangeOffset + change.text.length
  };
}

export function spanIntersectsLock(
  span: TextSpan,
  lockStart: number,
  lockEnd: number
): boolean {
  if (lockEnd <= lockStart) {
    return false;
  }
  if (span.start === span.oldEnd) {
    return span.start >= lockStart && span.start < lockEnd;
  }
  return span.start < lockEnd && span.oldEnd > lockStart;
}

export function encodeRange(ytext: Y.Text, start: number, end: number): LockRange {
  const lo = Math.min(start, end);
  const hi = Math.max(start, end);
  return {
    start: encodeRelativeIndex(ytext, lo),
    end: encodeRelativeIndex(ytext, hi)
  };
}

export function decodeRange(
  ydoc: Y.Doc,
  range: LockRange | null
): { start: number; end: number } | null {
  if (!range) {
    return null;
  }
  const start = decodeRelativeIndex(ydoc, range.start);
  const end = decodeRelativeIndex(ydoc, range.end);
  if (start == null || end == null) {
    return null;
  }
  return { start: Math.min(start, end), end: Math.max(start, end) };
}

export function listLockTargets(ydoc: Y.Doc): { fileId: string; text: string }[] {
  if (sessionKind(ydoc) === "project") {
    return projectTextFiles(ydoc).map((entry) => ({
      fileId: entry.id,
      text: getFileText(ydoc, entry.id)?.toString() ?? ""
    }));
  }
  return [
    {
      fileId: FILE_SESSION_LOCK_ID,
      text: ydoc.getText(YTEXT_FIELD).toString()
    }
  ];
}

export function inspectEntryChanges(doc: Y.Doc, update: Uint8Array): EntryChange[] {
  if (sessionKind(doc) !== "project") {
    return [];
  }
  const before = new Map(listEntries(doc).map((entry) => [entry.id, entry.path]));
  const trial = new Y.Doc();
  Y.applyUpdate(trial, Y.encodeStateAsUpdate(doc));
  Y.applyUpdate(trial, update);
  const after = new Map(listEntries(trial).map((entry) => [entry.id, entry.path]));
  trial.destroy();
  const changes: EntryChange[] = [];
  for (const [fileId, path] of before) {
    const next = after.get(fileId);
    if (next === undefined) {
      changes.push({ fileId, kind: "delete" });
    } else if (next !== path) {
      changes.push({ fileId, kind: "path" });
    }
  }
  return changes;
}

export function inspectUpdate(doc: Y.Doc, update: Uint8Array): TextChange[] {
  const before = listLockTargets(doc);
  const trial = new Y.Doc();
  Y.applyUpdate(trial, Y.encodeStateAsUpdate(doc));
  Y.applyUpdate(trial, update);
  const afterList = listLockTargets(trial);
  const after = new Map(afterList.map((item) => [item.fileId, item.text]));
  const changes: TextChange[] = [];
  for (const item of before) {
    const next = after.get(item.fileId) ?? "";
    if (next === item.text) {
      continue;
    }
    changes.push({
      fileId: item.fileId,
      span: changedSpan(item.text, next)
    });
  }
  for (const item of afterList) {
    if (before.some((entry) => entry.fileId === item.fileId)) {
      continue;
    }
    if (item.text.length === 0) {
      continue;
    }
    changes.push({
      fileId: item.fileId,
      span: { start: 0, oldEnd: 0, newEnd: item.text.length }
    });
  }
  trial.destroy();
  return changes;
}

export function changeViolatesLock(
  change: TextChange,
  lock: EditingLock,
  ydoc: Y.Doc,
  ownerId: string
): boolean {
  if (lock.ownerId === ownerId) {
    return false;
  }
  if (change.fileId !== lock.fileId) {
    return false;
  }
  if (lock.kind === "file") {
    return true;
  }
  const decoded = decodeRange(ydoc, lock.range);
  if (!decoded) {
    return false;
  }
  return spanIntersectsLock(change.span, decoded.start, decoded.end);
}

export function rangesOverlap(
  aStart: number,
  aEnd: number,
  bStart: number,
  bEnd: number
): boolean {
  return aStart < bEnd && bStart < aEnd;
}

export function lockFileTypeName(fileId: string): string {
  if (fileId === FILE_SESSION_LOCK_ID) {
    return YTEXT_FIELD;
  }
  return `${FILE_TEXT_PREFIX}${fileId}`;
}

export function entriesAffectedByFsPath(
  ydoc: Y.Doc,
  path: string
): ProjectEntry[] {
  const normalized = normalizeRelativePath(path);
  if (!normalized) {
    return [];
  }
  return listEntries(ydoc).filter(
    (entry) => entry.path === normalized || isPathPrefix(normalized, entry.path)
  );
}

/**
 * Whole-file locks block non-owner rename, move, and delete (including
 * parent-folder operations). Range locks allow rename/move and block delete.
 */
export function evaluateFsOp(
  locks: readonly EditingLock[],
  ydoc: Y.Doc,
  ownerId: string,
  op: FsOpKind,
  from: string
): FsOpVerdict {
  const affected = entriesAffectedByFsPath(ydoc, from);
  for (const entry of affected) {
    for (const lock of locks) {
      if (lock.fileId !== entry.id || lock.ownerId === ownerId) {
        continue;
      }
      if (lock.kind === "file") {
        return {
          ok: false,
          reason:
            op === "delete"
              ? "Cannot delete a file locked by another collaborator."
              : "Cannot rename or move a file locked by another collaborator.",
          fileId: entry.id
        };
      }
      if (op === "delete") {
        return {
          ok: false,
          reason:
            "Cannot delete a file that contains another collaborator's locked range.",
          fileId: entry.id
        };
      }
    }
  }
  return { ok: true };
}

export function entryChangeViolatesLock(
  change: EntryChange,
  lock: EditingLock,
  ownerId: string
): boolean {
  if (lock.fileId !== change.fileId || lock.ownerId === ownerId) {
    return false;
  }
  if (change.kind === "delete") {
    return true;
  }
  return lock.kind === "file";
}

function randomHex(bytes: number): string {
  const array = new Uint8Array(bytes);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(array);
  } else {
    for (let i = 0; i < bytes; i += 1) {
      array[i] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(array, (value) => value.toString(16).padStart(2, "0")).join(
    ""
  );
}
