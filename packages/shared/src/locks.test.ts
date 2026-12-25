import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  ensureFileText,
  findEntryByPath,
  importLocalTree,
  renameEntry
} from "./project.js";
import { MESSAGE_LOCK, YTEXT_FIELD } from "./protocol.js";
import {
  FILE_SESSION_LOCK_ID,
  changeViolatesLock,
  changedSpan,
  decodeLockMessage,
  decodeRange,
  encodeLockMessage,
  encodeRange,
  evaluateFsOp,
  inspectEntryChanges,
  inspectUpdate,
  peekMessageType,
  rangesOverlap,
  spanIntersectsLock,
  type EditingLock
} from "./locks.js";

function fileLock(
  ownerId: string,
  fileId = FILE_SESSION_LOCK_ID
): EditingLock {
  return {
    lockId: "lock-file",
    ownerId,
    fileId,
    kind: "file",
    range: null,
    createdAt: 0,
    expiresAt: 1
  };
}

function rangeLock(
  ytext: Y.Text,
  ownerId: string,
  start: number,
  end: number
): EditingLock {
  return {
    lockId: "lock-range",
    ownerId,
    fileId: FILE_SESSION_LOCK_ID,
    kind: "range",
    range: encodeRange(ytext, start, end),
    createdAt: 0,
    expiresAt: 1
  };
}

describe("lock spans and overlap", () => {
  it("computes the changed prefix/suffix span", () => {
    expect(changedSpan("hello world", "hello world")).toEqual({
      start: 11,
      oldEnd: 11,
      newEnd: 11
    });
    expect(changedSpan("hello world", "hello X world")).toEqual({
      start: 6,
      oldEnd: 6,
      newEnd: 8
    });
    expect(changedSpan("abcde", "abXYZde")).toEqual({
      start: 2,
      oldEnd: 3,
      newEnd: 5
    });
  });

  it("uses half-open [start, end) boundaries", () => {
    // lock covering indices 5..10
    expect(spanIntersectsLock({ start: 5, oldEnd: 5, newEnd: 6 }, 5, 10)).toBe(
      true
    );
    expect(spanIntersectsLock({ start: 10, oldEnd: 10, newEnd: 11 }, 5, 10)).toBe(
      false
    );
    expect(spanIntersectsLock({ start: 4, oldEnd: 5, newEnd: 4 }, 5, 10)).toBe(
      false
    );
    expect(spanIntersectsLock({ start: 9, oldEnd: 10, newEnd: 9 }, 5, 10)).toBe(
      true
    );
    expect(spanIntersectsLock({ start: 4, oldEnd: 6, newEnd: 4 }, 5, 10)).toBe(
      true
    );
    expect(spanIntersectsLock({ start: 10, oldEnd: 12, newEnd: 10 }, 5, 10)).toBe(
      false
    );
  });

  it("treats overlapping ranges as conflicts", () => {
    expect(rangesOverlap(0, 10, 10, 20)).toBe(false);
    expect(rangesOverlap(0, 10, 9, 12)).toBe(true);
    expect(rangesOverlap(5, 8, 0, 5)).toBe(false);
    expect(rangesOverlap(5, 8, 0, 6)).toBe(true);
  });
});

describe("lock protocol frames", () => {
  it("round-trips lock messages", () => {
    const encoded = encodeLockMessage({
      type: "enable"
    });
    expect(peekMessageType(encoded)).toBe(MESSAGE_LOCK);
    expect(decodeLockMessage(encoded)).toEqual({ type: "enable" });
  });

  it("rejects oversized or invalid frames", () => {
    expect(decodeLockMessage(new Uint8Array())).toBeNull();
    expect(decodeLockMessage(new Uint8Array([0, 1, 2]))).toBeNull();
  });
});

describe("inspectUpdate and enforcement helpers", () => {
  it("describes a Yjs text insertion", () => {
    const doc = new Y.Doc();
    const text = doc.getText(YTEXT_FIELD);
    text.insert(0, "hello world");
    const before = new Y.Doc();
    Y.applyUpdate(before, Y.encodeStateAsUpdate(doc));
    let update: Uint8Array | undefined;
    doc.on("update", (value, origin) => {
      if (origin === "edit") {
        update = value;
      }
    });
    doc.transact(() => {
      text.insert(6, "X");
    }, "edit");
    const changes = inspectUpdate(before, update ?? new Uint8Array());
    expect(changes).toEqual([
      {
        fileId: FILE_SESSION_LOCK_ID,
        span: { start: 6, oldEnd: 6, newEnd: 7 }
      }
    ]);
  });

  it("does not treat the lock owner as unauthorized", () => {
    const doc = new Y.Doc();
    const text = doc.getText(YTEXT_FIELD);
    text.insert(0, "hello world");
    const lock = fileLock("own-a");
    expect(
      changeViolatesLock(
        { fileId: FILE_SESSION_LOCK_ID, span: { start: 0, oldEnd: 0, newEnd: 1 } },
        lock,
        doc,
        "own-a"
      )
    ).toBe(false);
    expect(
      changeViolatesLock(
        { fileId: FILE_SESSION_LOCK_ID, span: { start: 0, oldEnd: 0, newEnd: 1 } },
        lock,
        doc,
        "own-b"
      )
    ).toBe(true);
  });

  it("keeps range locks aligned after an earlier insertion", () => {
    const doc = new Y.Doc();
    const text = doc.getText(YTEXT_FIELD);
    text.insert(0, "AAA\nBBB\nCCC");
    const lock = rangeLock(text, "own-a", 4, 7);
    text.insert(0, "XX\n");
    const decoded = decodeRange(doc, lock.range);
    expect(text.toString().slice(decoded?.start, decoded?.end)).toBe("BBB");
  });

  it("inspects project file updates independently", () => {
    const doc = new Y.Doc();
    importLocalTree(doc, [
      { path: "a.ts", kind: "file", content: "aaaa" },
      { path: "b.ts", kind: "file", content: "bbbb" }
    ]);
    const aId =
      [...doc.getMap("entries").keys()].find((key) => {
        const entry = doc.getMap("entries").get(key) as { path?: string };
        return entry?.path === "a.ts";
      }) ?? "";
    const before = new Y.Doc();
    Y.applyUpdate(before, Y.encodeStateAsUpdate(doc));
    let update: Uint8Array | undefined;
    doc.on("update", (value, origin) => {
      if (origin === "edit") {
        update = value;
      }
    });
    const aText = ensureFileText(doc, aId);
    doc.transact(() => {
      aText.insert(0, "Z");
    }, "edit");
    const changes = inspectUpdate(before, update ?? new Uint8Array());
    expect(changes).toHaveLength(1);
    expect(changes[0]?.fileId).toBe(aId);
  });

  it("classifies a rename as a path change, not a text change", () => {
    const doc = new Y.Doc();
    importLocalTree(doc, [
      { path: "src/main.ts", kind: "file", content: "main" }
    ]);
    const fileId = findEntryByPath(doc, "src/main.ts")?.id ?? "";
    const before = new Y.Doc();
    Y.applyUpdate(before, Y.encodeStateAsUpdate(doc));
    const vector = Y.encodeStateVector(doc);
    expect(renameEntry(doc, "src/main.ts", "src/app.ts").ok).toBe(true);
    const update = Y.encodeStateAsUpdate(doc, vector);
    expect(inspectUpdate(before, update)).toEqual([]);
    expect(inspectEntryChanges(before, update)).toEqual([
      { fileId, kind: "path" }
    ]);
  });
});

describe("filesystem lock policy", () => {
  it("blocks non-owner whole-file rename and delete, including parent folders", () => {
    const doc = new Y.Doc();
    importLocalTree(doc, [
      { path: "src/main.ts", kind: "file", content: "main" },
      { path: "src/utils.ts", kind: "file", content: "utils" }
    ]);
    const fileId = findEntryByPath(doc, "src/main.ts")?.id ?? "";
    const locks = [
      fileLock("own-a", fileId)
    ];
    expect(evaluateFsOp(locks, doc, "own-b", "rename", "src/main.ts").ok).toBe(
      false
    );
    expect(evaluateFsOp(locks, doc, "own-b", "delete", "src/main.ts").ok).toBe(
      false
    );
    expect(evaluateFsOp(locks, doc, "own-b", "rename", "src").ok).toBe(false);
    expect(evaluateFsOp(locks, doc, "own-a", "rename", "src/main.ts").ok).toBe(
      true
    );
  });

  it("allows rename of a range-locked file and blocks delete", () => {
    const doc = new Y.Doc();
    importLocalTree(doc, [
      { path: "src/main.ts", kind: "file", content: "AAAA\nBBBB\nCCCC" }
    ]);
    const fileId = findEntryByPath(doc, "src/main.ts")?.id ?? "";
    const ytext = ensureFileText(doc, fileId);
    const locks = [rangeLock(ytext, "own-a", 5, 9)];
    locks[0]!.fileId = fileId;
    expect(evaluateFsOp(locks, doc, "own-b", "rename", "src/main.ts").ok).toBe(
      true
    );
    expect(evaluateFsOp(locks, doc, "own-b", "delete", "src/main.ts").ok).toBe(
      false
    );
    expect(evaluateFsOp(locks, doc, "own-b", "delete", "src").ok).toBe(false);
  });
});
