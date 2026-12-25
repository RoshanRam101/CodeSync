import {
  DEFAULT_LOCK_LEASE_MS,
  DEFAULT_LOCK_RENEW_MS,
  changeViolatesLock,
  decodeRange,
  entryChangeViolatesLock,
  evaluateFsOp,
  generateLockId,
  inspectEntryChanges,
  inspectUpdate,
  rangesOverlap,
  type EditingLock,
  type FsOpKind,
  type FsOpVerdict,
  type LockKind,
  type LockRange,
  type LockView,
  type TextChange
} from "@codesync/shared";
import * as Y from "yjs";

export interface LockClock {
  now(): number;
}

export interface AcquireResult {
  ok: boolean;
  reason?: string;
  lock?: EditingLock;
  replaced?: EditingLock[];
}

export interface UpdateVerdict {
  ok: boolean;
  reason?: string;
  fileId?: string;
  dropFileIds: string[];
}

const DEFAULT_CLOCK: LockClock = {
  now: () => Date.now()
};

/**
 * In-memory, session-scoped lock authority. Not persisted to PostgreSQL.
 * The server assigns ownerId per WebSocket; display names are UI only.
 */
export class LockManager {
  protectionEnabled = false;
  private readonly locks = new Map<string, EditingLock>();
  private readonly owners = new Map<object, string>();
  private readonly ownerSockets = new Map<string, object>();
  private readonly ownerLabels = new Map<string, { name: string; color: string }>();

  constructor(
    readonly leaseMs: number = DEFAULT_LOCK_LEASE_MS,
    readonly renewMs: number = DEFAULT_LOCK_RENEW_MS,
    private readonly clock: LockClock = DEFAULT_CLOCK
  ) {}

  attach(socket: object, ownerId: string): void {
    this.owners.set(socket, ownerId);
    this.ownerSockets.set(ownerId, socket);
  }

  ownerIdFor(socket: object): string | undefined {
    return this.owners.get(socket);
  }

  setOwnerLabel(ownerId: string, name: string, color: string): void {
    this.ownerLabels.set(ownerId, { name, color });
  }

  enable(): boolean {
    if (this.protectionEnabled) {
      return false;
    }
    this.protectionEnabled = true;
    return true;
  }

  disable(): EditingLock[] {
    this.protectionEnabled = false;
    const released = [...this.locks.values()];
    this.locks.clear();
    return released;
  }

  acquire(
    ownerId: string,
    fileId: string,
    kind: LockKind,
    ydoc: Y.Doc,
    range?: LockRange
  ): AcquireResult {
    if (!this.protectionEnabled) {
      return { ok: false, reason: "Protected editing is disabled." };
    }
    if (!ownerId) {
      return { ok: false, reason: "Unknown collaborator identity." };
    }
    if (!fileId) {
      return { ok: false, reason: "Missing file identity." };
    }

    this.expire();

    if (kind === "file") {
      return this.acquireFile(ownerId, fileId);
    }
    return this.acquireRange(ownerId, fileId, ydoc, range);
  }

  release(ownerId: string, lockId: string): AcquireResult {
    const lock = this.locks.get(lockId);
    if (!lock) {
      return { ok: false, reason: "Lock not found." };
    }
    if (lock.ownerId !== ownerId) {
      return { ok: false, reason: "Only the lock owner can release it." };
    }
    this.locks.delete(lockId);
    return { ok: true, lock };
  }

  releaseOwned(ownerId: string, predicate?: (lock: EditingLock) => boolean): EditingLock[] {
    const released: EditingLock[] = [];
    for (const lock of [...this.locks.values()]) {
      if (lock.ownerId !== ownerId) {
        continue;
      }
      if (predicate && !predicate(lock)) {
        continue;
      }
      this.locks.delete(lock.lockId);
      released.push(lock);
    }
    return released;
  }

  detach(socket: object): EditingLock[] {
    const ownerId = this.owners.get(socket);
    this.owners.delete(socket);
    if (!ownerId) {
      return [];
    }
    if (this.ownerSockets.get(ownerId) === socket) {
      this.ownerSockets.delete(ownerId);
    }
    return this.releaseOwned(ownerId);
  }

  renew(ownerId: string, lockIds: string[]): EditingLock[] {
    const now = this.clock.now();
    const renewed: EditingLock[] = [];
    for (const lockId of lockIds) {
      const lock = this.locks.get(lockId);
      if (!lock || lock.ownerId !== ownerId) {
        continue;
      }
      lock.expiresAt = now + this.leaseMs;
      renewed.push(lock);
    }
    return renewed;
  }

  expire(now = this.clock.now()): EditingLock[] {
    const expired: EditingLock[] = [];
    for (const lock of [...this.locks.values()]) {
      if (lock.expiresAt <= now) {
        this.locks.delete(lock.lockId);
        expired.push(lock);
      }
    }
    return expired;
  }

  dropFile(fileId: string): EditingLock[] {
    return this.releaseAll((lock) => lock.fileId === fileId);
  }

  list(): EditingLock[] {
    return [...this.locks.values()];
  }

  views(): LockView[] {
    return this.list().map((lock) => {
      const label = this.ownerLabels.get(lock.ownerId);
      return {
        ...lock,
        ownerName: label?.name || `Collaborator ${lock.ownerId.slice(-4)}`,
        ownerColor: label?.color || "#64748b"
      };
    });
  }

  checkFsOp(
    ydoc: Y.Doc,
    ownerId: string,
    op: FsOpKind,
    from: string
  ): FsOpVerdict {
    if (!this.protectionEnabled) {
      return { ok: true };
    }
    this.expire();
    return evaluateFsOp(this.list(), ydoc, ownerId, op, from);
  }

  evaluateUpdate(doc: Y.Doc, update: Uint8Array, ownerId: string): UpdateVerdict {
    if (!this.protectionEnabled) {
      return { ok: true, dropFileIds: [] };
    }
    this.expire();
    const textChanges = inspectUpdate(doc, update);
    const entryChanges = inspectEntryChanges(doc, update);
    for (const change of textChanges) {
      const violation = this.violatingLock(change, doc, ownerId);
      if (violation) {
        return {
          ok: false,
          reason: violation.kind === "file"
            ? "This file is locked by another collaborator."
            : "That range is locked by another collaborator.",
          fileId: change.fileId,
          dropFileIds: []
        };
      }
    }
    for (const change of entryChanges) {
      for (const lock of this.locks.values()) {
        if (!entryChangeViolatesLock(change, lock, ownerId)) {
          continue;
        }
        return {
          ok: false,
          reason:
            change.kind === "delete"
              ? lock.kind === "file"
                ? "Cannot delete a file locked by another collaborator."
                : "Cannot delete a file that contains another collaborator's locked range."
              : "Cannot rename or move a file locked by another collaborator.",
          fileId: change.fileId,
          dropFileIds: []
        };
      }
    }
    return {
      ok: true,
      dropFileIds: entryChanges
        .filter((change) => change.kind === "delete")
        .map((change) => change.fileId)
    };
  }

  private violatingLock(
    change: TextChange,
    doc: Y.Doc,
    ownerId: string
  ): EditingLock | undefined {
    for (const lock of this.locks.values()) {
      if (changeViolatesLock(change, lock, doc, ownerId)) {
        return lock;
      }
    }
    return undefined;
  }

  private acquireFile(ownerId: string, fileId: string): AcquireResult {
    const existing = [...this.locks.values()].filter((lock) => lock.fileId === fileId);
    const foreign = existing.filter((lock) => lock.ownerId !== ownerId);
    if (foreign.length > 0) {
      return {
        ok: false,
        reason:
          foreign[0]?.kind === "file"
            ? "Another collaborator already holds a whole-file lock."
            : "Another collaborator already holds a range lock on this file."
      };
    }
    const ownFile = existing.find(
      (lock) => lock.ownerId === ownerId && lock.kind === "file"
    );
    if (ownFile) {
      ownFile.expiresAt = this.clock.now() + this.leaseMs;
      return { ok: true, lock: ownFile };
    }
    const replaced = existing.filter((lock) => lock.ownerId === ownerId);
    for (const lock of replaced) {
      this.locks.delete(lock.lockId);
    }
    const lock = this.insertLock(ownerId, fileId, "file", null);
    return { ok: true, lock, replaced };
  }

  private acquireRange(
    ownerId: string,
    fileId: string,
    ydoc: Y.Doc,
    range?: LockRange
  ): AcquireResult {
    if (!range) {
      return { ok: false, reason: "Range lock requires a start and end." };
    }
    const decoded = decodeRange(ydoc, range);
    if (!decoded || decoded.end <= decoded.start) {
      return { ok: false, reason: "Could not resolve a non-empty range in the shared document." };
    }

    const existing = [...this.locks.values()].filter((lock) => lock.fileId === fileId);
    for (const lock of existing) {
      if (lock.kind === "file" && lock.ownerId !== ownerId) {
        return { ok: false, reason: "Another collaborator holds a whole-file lock." };
      }
      if (lock.kind === "file" && lock.ownerId === ownerId) {
        return { ok: false, reason: "You already hold a whole-file lock on this file." };
      }
      if (lock.kind !== "range") {
        continue;
      }
      const other = decodeRange(ydoc, lock.range);
      if (!other) {
        continue;
      }
      if (!rangesOverlap(decoded.start, decoded.end, other.start, other.end)) {
        continue;
      }
      if (lock.ownerId === ownerId && sameRange(lock.range, range)) {
        lock.expiresAt = this.clock.now() + this.leaseMs;
        return { ok: true, lock };
      }
      if (lock.ownerId === ownerId) {
        return { ok: false, reason: "That range overlaps one of your existing locks." };
      }
      return {
        ok: false,
        reason: "That range overlaps a lock held by another collaborator."
      };
    }

    const lock = this.insertLock(ownerId, fileId, "range", range);
    return { ok: true, lock };
  }

  private insertLock(
    ownerId: string,
    fileId: string,
    kind: LockKind,
    range: LockRange | null
  ): EditingLock {
    const now = this.clock.now();
    const lock: EditingLock = {
      lockId: generateLockId(),
      ownerId,
      fileId,
      kind,
      range,
      createdAt: now,
      expiresAt: now + this.leaseMs
    };
    this.locks.set(lock.lockId, lock);
    return lock;
  }

  private releaseAll(predicate: (lock: EditingLock) => boolean): EditingLock[] {
    const released: EditingLock[] = [];
    for (const lock of [...this.locks.values()]) {
      if (!predicate(lock)) {
        continue;
      }
      this.locks.delete(lock.lockId);
      released.push(lock);
    }
    return released;
  }
}

function sameRange(a: LockRange | null, b: LockRange | undefined): boolean {
  if (!a || !b) {
    return false;
  }
  return jsonEqual(a.start, b.start) && jsonEqual(a.end, b.end);
}

function jsonEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
