import {
  YTEXT_FIELD,
  applyContentChangesToYText,
  isLocalOrigin,
  planInitialSync,
  yTextDeltaToReplaces,
  type ContentChange,
  type TextReplace,
  type YTextDelta
} from "@codesync/shared";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";

/**
 * Mirrors DocumentBinding without the VS Code API so we can test
 * editor-shaped edits, undo/redo, and feedback-loop guards.
 */
class SimulatedEditor {
  text: string;
  synced = false;
  applyingRemote = false;
  yjsWrites = 0;

  constructor(
    initial: string,
    private readonly ydoc: Y.Doc,
    private readonly ytext: Y.Text
  ) {
    this.text = initial;
    this.ytext.observe((event, transaction) => {
      if (!this.synced || isLocalOrigin(transaction.origin)) {
        return;
      }
      const replaces = yTextDeltaToReplaces(event.delta as YTextDelta);
      this.applyRemote(replaces);
    });
    this.finishInitialSync();
  }

  private finishInitialSync(): void {
    const plan = planInitialSync(this.ytext.toString(), this.text);
    this.synced = true;
    if (plan === "seed") {
      applyContentChangesToYText(this.ytext, this.ydoc, [
        { rangeOffset: 0, rangeLength: 0, text: this.text }
      ]);
    } else if (plan === "apply-shared") {
      this.text = this.ytext.toString();
    }
  }

  applyLocal(change: ContentChange): void {
    this.text =
      this.text.slice(0, change.rangeOffset) +
      change.text +
      this.text.slice(change.rangeOffset + change.rangeLength);

    if (!this.synced || this.applyingRemote) {
      return;
    }
    if (this.text === this.ytext.toString()) {
      return;
    }
    this.yjsWrites += 1;
    applyContentChangesToYText(this.ytext, this.ydoc, [change]);
  }

  insert(offset: number, text: string): void {
    this.applyLocal({ rangeOffset: offset, rangeLength: 0, text });
  }

  delete(offset: number, length: number): void {
    this.applyLocal({ rangeOffset: offset, rangeLength: length, text: "" });
  }

  replace(offset: number, length: number, text: string): void {
    this.applyLocal({ rangeOffset: offset, rangeLength: length, text });
  }

  private applyRemote(replaces: TextReplace[]): void {
    if (replaces.length === 0) {
      return;
    }
    this.applyingRemote = true;
    try {
      const ordered = [...replaces].sort((a, b) => b.offset - a.offset);
      for (const replace of ordered) {
        this.text =
          this.text.slice(0, replace.offset) +
          replace.text +
          this.text.slice(replace.offset + replace.length);
      }
    } finally {
      this.applyingRemote = false;
    }

    // Late VS Code change event after applyingRemote has already cleared.
    if (this.text === this.ytext.toString()) {
      return;
    }
    this.yjsWrites += 1;
    applyContentChangesToYText(this.ytext, this.ydoc, [
      {
        rangeOffset: 0,
        rangeLength: this.ytext.length,
        text: this.text
      }
    ]);
  }
}

describe("simulated editor binding", () => {
  it("applies rapid consecutive local inserts without duplicating text", () => {
    const ydoc = new Y.Doc();
    const ytext = ydoc.getText(YTEXT_FIELD);
    const editor = new SimulatedEditor("", ydoc, ytext);
    editor.synced = true;

    for (const letter of "abcdef") {
      editor.insert(editor.text.length, letter);
    }

    expect(editor.text).toBe("abcdef");
    expect(ytext.toString()).toBe("abcdef");
    expect(editor.yjsWrites).toBe(6);
  });

  it("inserts and deletes multiline ranges", () => {
    const ydoc = new Y.Doc();
    const ytext = ydoc.getText(YTEXT_FIELD);
    const editor = new SimulatedEditor("one\n", ydoc, ytext);
    editor.synced = true;

    editor.insert(4, "two\nthree\n");
    expect(ytext.toString()).toBe("one\ntwo\nthree\n");

    editor.delete(4, 4);
    expect(editor.text).toBe("one\nthree\n");
    expect(ytext.toString()).toBe("one\nthree\n");
  });

  it("replaces a selected range", () => {
    const ydoc = new Y.Doc();
    const ytext = ydoc.getText(YTEXT_FIELD);
    const editor = new SimulatedEditor("hello world", ydoc, ytext);
    editor.synced = true;

    editor.replace(6, 5, "CodeSync");
    expect(editor.text).toBe("hello CodeSync");
    expect(ytext.toString()).toBe("hello CodeSync");
  });

  it("treats undo as the inverse local change and redo as reapplying it", () => {
    const ydoc = new Y.Doc();
    const ytext = ydoc.getText(YTEXT_FIELD);
    const editor = new SimulatedEditor("abc", ydoc, ytext);
    editor.synced = true;

    editor.insert(3, "XYZ");
    expect(ytext.toString()).toBe("abcXYZ");

    editor.delete(3, 3);
    expect(editor.text).toBe("abc");
    expect(ytext.toString()).toBe("abc");

    editor.insert(3, "XYZ");
    expect(editor.text).toBe("abcXYZ");
    expect(ytext.toString()).toBe("abcXYZ");
  });

  it("does not rebroadcast a remote apply as a local edit (feedback loop)", () => {
    const aliceDoc = new Y.Doc();
    const bobDoc = new Y.Doc();
    const aliceText = aliceDoc.getText(YTEXT_FIELD);
    const bobText = bobDoc.getText(YTEXT_FIELD);

    aliceDoc.on("update", (update, origin) => {
      if (origin === "loop-test") {
        return;
      }
      Y.applyUpdate(bobDoc, update, "loop-test");
    });
    bobDoc.on("update", (update, origin) => {
      if (origin === "loop-test") {
        return;
      }
      Y.applyUpdate(aliceDoc, update, "loop-test");
    });

    const alice = new SimulatedEditor("", aliceDoc, aliceText);
    const bob = new SimulatedEditor("", bobDoc, bobText);
    alice.synced = true;
    bob.synced = true;

    alice.insert(0, "ping");
    expect(alice.text).toBe("ping");
    expect(bob.text).toBe("ping");
    expect(aliceText.toString()).toBe("ping");
    expect(bobText.toString()).toBe("ping");

    const writesBefore = bob.yjsWrites;
    alice.insert(4, " pong");
    expect(alice.text).toBe("ping pong");
    expect(bob.text).toBe("ping pong");
    expect(bob.yjsWrites).toBe(writesBefore);
  });
});
