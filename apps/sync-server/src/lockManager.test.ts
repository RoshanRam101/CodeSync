import {
  FILE_SESSION_LOCK_ID,
  deleteEntry,
  encodeRange,
  findEntryByPath,
  getFileText,
  importLocalTree,
  renameEntry,
  YTEXT_FIELD
} from "@codesync/shared";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { LockManager } from "./lockManager.js";

function textDoc(content: string): { doc: Y.Doc; text: Y.Text } {
  const doc = new Y.Doc();
  const text = doc.getText(YTEXT_FIELD);
  text.insert(0, content);
  return { doc, text };
}

describe("LockManager", () => {
  it("is disabled by default and rejects acquires until enabled", () => {
    const mgr = new LockManager();
    expect(mgr.protectionEnabled).toBe(false);
    const { doc } = textDoc("hello");
    const result = mgr.acquire("own-a", FILE_SESSION_LOCK_ID, "file", doc);
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/disabled/i);
  });

  it("grants a whole-file lock to the first owner and rejects others", () => {
    const mgr = new LockManager();
    mgr.enable();
    const { doc } = textDoc("hello");
    const first = mgr.acquire("own-a", FILE_SESSION_LOCK_ID, "file", doc);
    const second = mgr.acquire("own-b", FILE_SESSION_LOCK_ID, "file", doc);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(false);
    expect(mgr.list()).toHaveLength(1);
  });

  it("treats simultaneous acquires as first-writer-wins", () => {
    const mgr = new LockManager();
    mgr.enable();
    const { doc } = textDoc("hello");
    const a = mgr.acquire("own-a", FILE_SESSION_LOCK_ID, "file", doc);
    const b = mgr.acquire("own-b", FILE_SESSION_LOCK_ID, "file", doc);
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(false);
    expect(a.lock?.ownerId).toBe("own-a");
  });

  it("allows non-overlapping range locks and rejects overlaps", () => {
    const mgr = new LockManager();
    mgr.enable();
    const { doc, text } = textDoc("0123456789");
    const left = mgr.acquire("own-a", FILE_SESSION_LOCK_ID, "range", doc, encodeRange(text, 0, 4));
    const right = mgr.acquire("own-b", FILE_SESSION_LOCK_ID, "range", doc, encodeRange(text, 4, 8));
    const overlap = mgr.acquire("own-b", FILE_SESSION_LOCK_ID, "range", doc, encodeRange(text, 3, 6));
    expect(left.ok).toBe(true);
    expect(right.ok).toBe(true);
    expect(overlap.ok).toBe(false);
  });

  it("rejects a file lock that conflicts with another collaborator's range", () => {
    const mgr = new LockManager();
    mgr.enable();
    const { doc, text } = textDoc("0123456789");
    expect(
      mgr.acquire("own-a", FILE_SESSION_LOCK_ID, "range", doc, encodeRange(text, 0, 4)).ok
    ).toBe(true);
    expect(mgr.acquire("own-b", FILE_SESSION_LOCK_ID, "file", doc).ok).toBe(false);
  });

  it("does not use display names as ownership", () => {
    const mgr = new LockManager();
    mgr.enable();
    mgr.setOwnerLabel("own-a", "Bob", "#2563eb");
    mgr.setOwnerLabel("own-b", "Bob", "#059669");
    const { doc } = textDoc("hello");
    expect(mgr.acquire("own-a", FILE_SESSION_LOCK_ID, "file", doc).ok).toBe(true);
    expect(mgr.release("own-b", mgr.list()[0]?.lockId ?? "").ok).toBe(false);
    expect(mgr.list()).toHaveLength(1);
  });

  it("expires locks using the injected clock", () => {
    let now = 1_000;
    const mgr = new LockManager(100, 50, { now: () => now });
    mgr.enable();
    const { doc } = textDoc("hello");
    mgr.acquire("own-a", FILE_SESSION_LOCK_ID, "file", doc);
    now = 1_050;
    expect(mgr.expire()).toHaveLength(0);
    now = 1_101;
    expect(mgr.expire()).toHaveLength(1);
    expect(mgr.list()).toHaveLength(0);
  });

  it("renews only locks owned by the requester", () => {
    let now = 1_000;
    const mgr = new LockManager(100, 50, { now: () => now });
    mgr.enable();
    const { doc } = textDoc("hello");
    const granted = mgr.acquire("own-a", FILE_SESSION_LOCK_ID, "file", doc);
    const lockId = granted.lock?.lockId ?? "";
    now = 1_080;
    expect(mgr.renew("own-b", [lockId])).toHaveLength(0);
    expect(mgr.renew("own-a", [lockId])).toHaveLength(1);
    now = 1_150;
    expect(mgr.expire()).toHaveLength(0);
  });

  it("releases all locks for a disconnected owner", () => {
    const mgr = new LockManager();
    mgr.enable();
    const socket = {};
    mgr.attach(socket, "own-a");
    const { doc } = textDoc("hello");
    mgr.acquire("own-a", FILE_SESSION_LOCK_ID, "file", doc);
    expect(mgr.detach(socket)).toHaveLength(1);
    expect(mgr.list()).toHaveLength(0);
  });

  it("clears locks when protection is disabled", () => {
    const mgr = new LockManager();
    mgr.enable();
    const { doc } = textDoc("hello");
    mgr.acquire("own-a", FILE_SESSION_LOCK_ID, "file", doc);
    expect(mgr.disable()).toHaveLength(1);
    expect(mgr.protectionEnabled).toBe(false);
    expect(mgr.list()).toHaveLength(0);
  });

  it("rejects unauthorized updates and accepts the owner's edits", () => {
    const mgr = new LockManager();
    mgr.enable();
    const { doc, text } = textDoc("hello world");
    mgr.acquire("own-a", FILE_SESSION_LOCK_ID, "file", doc);

    const unauthorized = new Y.Doc();
    Y.applyUpdate(unauthorized, Y.encodeStateAsUpdate(doc));
    let bad: Uint8Array | undefined;
    unauthorized.on("update", (value, origin) => {
      if (origin === "edit") {
        bad = value;
      }
    });
    unauthorized.transact(() => {
      unauthorized.getText(YTEXT_FIELD).insert(0, "X");
    }, "edit");

    const denied = mgr.evaluateUpdate(doc, bad ?? new Uint8Array(), "own-b");
    expect(denied.ok).toBe(false);

    const ownerClone = new Y.Doc();
    Y.applyUpdate(ownerClone, Y.encodeStateAsUpdate(doc));
    let good: Uint8Array | undefined;
    ownerClone.on("update", (value, origin) => {
      if (origin === "owner") {
        good = value;
      }
    });
    ownerClone.transact(() => {
      ownerClone.getText(YTEXT_FIELD).insert(0, "Y");
    }, "owner");
    const allowed = mgr.evaluateUpdate(doc, good ?? new Uint8Array(), "own-a");
    expect(allowed.ok).toBe(true);
  });

  it("allows edits outside a range lock", () => {
    const mgr = new LockManager();
    mgr.enable();
    const { doc, text } = textDoc("AAAA\nBBBB\nCCCC");
    mgr.acquire("own-a", FILE_SESSION_LOCK_ID, "range", doc, encodeRange(text, 5, 9));

    const other = new Y.Doc();
    Y.applyUpdate(other, Y.encodeStateAsUpdate(doc));
    let update: Uint8Array | undefined;
    other.on("update", (value, origin) => {
      if (origin === "edit") {
        update = value;
      }
    });
    other.transact(() => {
      other.getText(YTEXT_FIELD).insert(other.getText(YTEXT_FIELD).length, "Z");
    }, "edit");
    expect(mgr.evaluateUpdate(doc, update ?? new Uint8Array(), "own-b").ok).toBe(
      true
    );
  });

  it("rejects another collaborator's rename or move of a whole-file lock", () => {
    const mgr = new LockManager();
    mgr.enable();
    const doc = new Y.Doc();
    importLocalTree(doc, [
      { path: "src/main.ts", kind: "file", content: "main" }
    ]);
    const fileId = findEntryByPath(doc, "src/main.ts")?.id ?? "";
    expect(mgr.acquire("own-a", fileId, "file", doc).ok).toBe(true);

    expect(mgr.checkFsOp(doc, "own-b", "rename", "src/main.ts").ok).toBe(false);
    const rename = updateFrom(doc, (clone) => {
      expect(renameEntry(clone, "src/main.ts", "src/app.ts").ok).toBe(true);
    });
    expect(mgr.evaluateUpdate(doc, rename, "own-b").ok).toBe(false);

    expect(mgr.checkFsOp(doc, "own-a", "rename", "src/main.ts").ok).toBe(true);
    expect(mgr.evaluateUpdate(doc, rename, "own-a").ok).toBe(true);
  });

  it("allows renaming a file that only has a range lock", () => {
    const mgr = new LockManager();
    mgr.enable();
    const doc = new Y.Doc();
    importLocalTree(doc, [
      { path: "src/main.ts", kind: "file", content: "AAAA\nBBBB\nCCCC" }
    ]);
    const fileId = findEntryByPath(doc, "src/main.ts")?.id ?? "";
    const text = getFileText(doc, fileId);
    expect(
      mgr.acquire("own-a", fileId, "range", doc, encodeRange(text!, 5, 9)).ok
    ).toBe(true);
    expect(mgr.checkFsOp(doc, "own-b", "rename", "src/main.ts").ok).toBe(true);
    expect(mgr.checkFsOp(doc, "own-b", "delete", "src/main.ts").ok).toBe(false);
  });

  it("rejects renaming a folder that contains another collaborator's file lock", () => {
    const mgr = new LockManager();
    mgr.enable();
    const doc = new Y.Doc();
    importLocalTree(doc, [
      { path: "src/main.ts", kind: "file", content: "main" },
      { path: "src/utils.ts", kind: "file", content: "utils" }
    ]);
    const fileId = findEntryByPath(doc, "src/main.ts")?.id ?? "";
    expect(mgr.acquire("own-a", fileId, "file", doc).ok).toBe(true);
    expect(mgr.checkFsOp(doc, "own-b", "rename", "src").ok).toBe(false);
    expect(mgr.checkFsOp(doc, "own-b", "delete", "src").ok).toBe(false);
    expect(mgr.checkFsOp(doc, "own-a", "rename", "src").ok).toBe(true);
  });

  it("still rejects deleting a file locked by another collaborator", () => {
    const mgr = new LockManager();
    mgr.enable();
    const doc = new Y.Doc();
    importLocalTree(doc, [
      { path: "src/main.ts", kind: "file", content: "main" }
    ]);
    const fileId = findEntryByPath(doc, "src/main.ts")?.id ?? "";
    expect(mgr.acquire("own-a", fileId, "file", doc).ok).toBe(true);
    const update = updateFrom(doc, (clone) => {
      deleteEntry(clone, "src/main.ts");
    });
    expect(mgr.evaluateUpdate(doc, update, "own-b").ok).toBe(false);
  });
});

function updateFrom(doc: Y.Doc, mutate: (clone: Y.Doc) => void): Uint8Array {
  const clone = new Y.Doc();
  Y.applyUpdate(clone, Y.encodeStateAsUpdate(doc));
  const vector = Y.encodeStateVector(doc);
  mutate(clone);
  const update = Y.encodeStateAsUpdate(clone, vector);
  clone.destroy();
  return update;
}
