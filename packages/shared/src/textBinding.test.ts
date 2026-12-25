import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  LOCAL_ORIGIN,
  planInitialSync,
  planProjectHydration,
  YTEXT_FIELD
} from "./protocol.js";
import {
  applyContentChangesToYText,
  isLocalOrigin,
  syncYTextToString,
  yTextDeltaToReplaces
} from "./textBinding.js";

function createDoc(): { ydoc: Y.Doc; ytext: Y.Text } {
  const ydoc = new Y.Doc();
  const ytext = ydoc.getText(YTEXT_FIELD);
  return { ydoc, ytext };
}

describe("planInitialSync", () => {
  it("does nothing when local and shared already match", () => {
    expect(planInitialSync("hello", "hello")).toBe("none");
    expect(planInitialSync("", "")).toBe("none");
  });

  it("seeds an empty shared document from local content", () => {
    expect(planInitialSync("", "function main() {}")).toBe("seed");
  });

  it("applies shared content instead of overwriting with stale local text", () => {
    expect(planInitialSync("shared-latest", "stale-local")).toBe("apply-shared");
    expect(planInitialSync("shared-latest", "")).toBe("apply-shared");
  });
});

describe("planProjectHydration", () => {
  it("never seeds a joiner's stale local file into the shared snapshot", () => {
    expect(
      planProjectHydration("", "Waiting to join a CodeSync project session.", "joiner")
    ).toBe("apply-shared");
    expect(planProjectHydration("from-host", "from-joiner", "joiner")).toBe(
      "apply-shared"
    );
  });

  it("lets the host seed an empty project file from disk", () => {
    expect(planProjectHydration("", "from-host-disk", "host")).toBe("seed");
    expect(planProjectHydration("from-host-disk", "from-host-disk", "host")).toBe(
      "none"
    );
  });
});

describe("applyContentChangesToYText", () => {
  it("inserts text at an offset", () => {
    const { ydoc, ytext } = createDoc();
    ytext.insert(0, "ac");
    applyContentChangesToYText(ytext, ydoc, [
      { rangeOffset: 1, rangeLength: 0, text: "b" }
    ]);
    expect(ytext.toString()).toBe("abc");
  });

  it("deletes a range", () => {
    const { ydoc, ytext } = createDoc();
    ytext.insert(0, "abcd");
    applyContentChangesToYText(ytext, ydoc, [
      { rangeOffset: 1, rangeLength: 2, text: "" }
    ]);
    expect(ytext.toString()).toBe("ad");
  });

  it("replaces a range", () => {
    const { ydoc, ytext } = createDoc();
    ytext.insert(0, "hello world");
    applyContentChangesToYText(ytext, ydoc, [
      { rangeOffset: 6, rangeLength: 5, text: "there" }
    ]);
    expect(ytext.toString()).toBe("hello there");
  });

  it("applies batched changes from the original offsets (end first)", () => {
    const { ydoc, ytext } = createDoc();
    ytext.insert(0, "abcdef");
    applyContentChangesToYText(ytext, ydoc, [
      { rangeOffset: 0, rangeLength: 1, text: "" },
      { rangeOffset: 4, rangeLength: 1, text: "" }
    ]);
    expect(ytext.toString()).toBe("bcdf");
  });

  it("clamps out-of-range deletes instead of throwing", () => {
    const { ydoc, ytext } = createDoc();
    ytext.insert(0, "abc");
    applyContentChangesToYText(ytext, ydoc, [
      { rangeOffset: 10, rangeLength: 5, text: "z" }
    ]);
    expect(ytext.toString()).toBe("abcz");
  });

  it("tags local editor transactions so they can be ignored by remote observers", () => {
    const { ydoc, ytext } = createDoc();
    let observedOrigin: unknown;
    ytext.observe((_event, transaction) => {
      observedOrigin = transaction.origin;
    });
    applyContentChangesToYText(ytext, ydoc, [
      { rangeOffset: 0, rangeLength: 0, text: "x" }
    ]);
    expect(observedOrigin).toBe(LOCAL_ORIGIN);
    expect(isLocalOrigin(observedOrigin)).toBe(true);
  });
});

describe("yTextDeltaToReplaces", () => {
  it("converts a remote Yjs insert into a VS Code-style replace", () => {
    const { ydoc, ytext } = createDoc();
    let replaces = yTextDeltaToReplaces([]);
    ytext.observe((event, transaction) => {
      if (isLocalOrigin(transaction.origin)) {
        return;
      }
      replaces = yTextDeltaToReplaces(event.delta);
    });

    ydoc.transact(() => {
      ytext.insert(0, "hello");
    }, "remote");

    expect(replaces).toEqual([{ offset: 0, length: 0, text: "hello" }]);
  });

  it("converts retain + delete + insert into a single replacement", () => {
    const { ydoc, ytext } = createDoc();
    ytext.insert(0, "hello world");
    let replaces = yTextDeltaToReplaces([]);
    ytext.observe((event, transaction) => {
      if (isLocalOrigin(transaction.origin)) {
        return;
      }
      replaces = yTextDeltaToReplaces(event.delta);
    });

    ydoc.transact(() => {
      ytext.delete(6, 5);
      ytext.insert(6, "there");
    }, "remote");

    expect(ytext.toString()).toBe("hello there");
    expect(replaces).toEqual([{ offset: 6, length: 5, text: "there" }]);
  });

  it("maps a multiline insert into one replacement", () => {
    const { ydoc, ytext } = createDoc();
    let replaces = yTextDeltaToReplaces([]);
    ytext.observe((event, transaction) => {
      if (isLocalOrigin(transaction.origin)) {
        return;
      }
      replaces = yTextDeltaToReplaces(event.delta);
    });
    ydoc.transact(() => {
      ytext.insert(0, "line 1\nline 2\n");
    }, "remote");
    expect(replaces).toEqual([
      { offset: 0, length: 0, text: "line 1\nline 2\n" }
    ]);
  });

  it("does not emit replaces for local-origin transactions", () => {
    const { ydoc, ytext } = createDoc();
    let remoteReplaceCount = 0;
    ytext.observe((event, transaction) => {
      if (isLocalOrigin(transaction.origin)) {
        return;
      }
      remoteReplaceCount += yTextDeltaToReplaces(event.delta).length;
    });
    applyContentChangesToYText(ytext, ydoc, [
      { rangeOffset: 0, rangeLength: 0, text: "local" }
    ]);
    expect(remoteReplaceCount).toBe(0);
    expect(ytext.toString()).toBe("local");
  });
});

describe("syncYTextToString", () => {
  it("applies a span instead of rewriting identical text", () => {
    const ydoc = new Y.Doc();
    const ytext = ydoc.getText("t");
    ytext.insert(0, "hello world");
    syncYTextToString(ytext, ydoc, "hello world");
    expect(ytext.toString()).toBe("hello world");
    syncYTextToString(ytext, ydoc, "hello there");
    expect(ytext.toString()).toBe("hello there");
  });
});
