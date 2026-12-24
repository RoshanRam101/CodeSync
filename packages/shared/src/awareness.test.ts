import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  buildLocalAwarenessState,
  colorForCollaborator,
  colorWithAlpha,
  pickCollaboratorColor,
  publishLocalAwareness,
  decodeCursor,
  decodeRelativeIndex,
  encodeCursor,
  encodeRelativeIndex,
  listCollaborators,
  parseAwarenessState,
  sanitizeColor,
  sanitizeDisplayName
} from "./awareness.js";
import { COLLABORATOR_COLORS, YTEXT_FIELD } from "./protocol.js";

function createText(content = "hello world"): { ydoc: Y.Doc; ytext: Y.Text } {
  const ydoc = new Y.Doc();
  const ytext = ydoc.getText(YTEXT_FIELD);
  ytext.insert(0, content);
  return { ydoc, ytext };
}

describe("awareness sanitization", () => {
  it("trims and truncates display names", () => {
    expect(sanitizeDisplayName("  Roshan  ")).toBe("Roshan");
    expect(sanitizeDisplayName("a".repeat(40))).toBe("a".repeat(32));
    expect(sanitizeDisplayName("bad\nname")).toBe("badname");
    expect(sanitizeDisplayName("")).toBeNull();
    expect(sanitizeDisplayName(123)).toBeNull();
  });

  it("accepts only #rrggbb colors", () => {
    expect(sanitizeColor("#2563eb")).toBe("#2563eb");
    expect(sanitizeColor("#2563EB")).toBe("#2563eb");
    expect(sanitizeColor("blue")).toBeNull();
    expect(sanitizeColor("#fff")).toBeNull();
    expect(sanitizeColor("javascript:alert(1)")).toBeNull();
  });

  it("assigns different colors to duplicate names with different client ids", () => {
    expect(pickCollaboratorColor("Bob", 1, [])).not.toBe(
      pickCollaboratorColor("Bob", 2, [pickCollaboratorColor("Bob", 1, [])])
    );
    expect(COLLABORATOR_COLORS).toContain(colorForCollaborator("Roshan", 7));
  });

  it("builds a validated local awareness payload", () => {
    const state = buildLocalAwarenessState("  Roshan\n", "#2563EB", null);
    expect(state.user).toEqual({ name: "Roshan", color: "#2563eb" });
    expect(state.cursor).toBeNull();
    expect(state.fileId).toBeNull();
    expect(
      buildLocalAwarenessState("Bob", "#059669", null, "f-aaaaaaaaaaaa").fileId
    ).toBe("f-aaaaaaaaaaaa");
    expect(
      buildLocalAwarenessState("Bob", "#059669", null, "../secret").fileId
    ).toBeNull();
  });

  it("publishes a full local state even if previous state was null", () => {
    let state: Record<string, unknown> | null = null;
    publishLocalAwareness(
      {
        setLocalState(next) {
          state = next;
        }
      },
      "Roshan",
      "#2563eb",
      null
    );
    expect(state).toEqual({
      user: { name: "Roshan", color: "#2563eb" },
      cursor: null,
      fileId: null
    });
  });
});

describe("relative positions", () => {
  it("round-trips a character offset", () => {
    const { ydoc, ytext } = createText();
    const encoded = encodeRelativeIndex(ytext, 6);
    expect(decodeRelativeIndex(ydoc, encoded)).toBe(6);
  });

  it("rejects malformed relative-position payloads", () => {
    const { ydoc } = createText();
    expect(decodeRelativeIndex(ydoc, null)).toBeNull();
    expect(decodeRelativeIndex(ydoc, [999])).toBeNull();
    expect(decodeRelativeIndex(ydoc, "nope")).toBeNull();
  });

  it("keeps a cursor anchored after an insert before it", () => {
    const { ydoc, ytext } = createText("hello world");
    const encoded = encodeRelativeIndex(ytext, 6);
    ytext.insert(0, "XY");
    expect(ytext.toString()).toBe("XYhello world");
    expect(decodeRelativeIndex(ydoc, encoded)).toBe(8);
  });

  it("encodes collapsed and ranged selections", () => {
    const { ydoc, ytext } = createText("abcdef");
    const collapsed = encodeCursor(ytext, 2, 2);
    expect(decodeCursor(ydoc, collapsed)).toEqual({ anchor: 2, head: 2 });
    const ranged = encodeCursor(ytext, 1, 4);
    expect(decodeCursor(ydoc, ranged)).toEqual({ anchor: 1, head: 4 });
  });
});

describe("parseAwarenessState", () => {
  it("parses a valid remote collaborator", () => {
    const { ydoc, ytext } = createText("shared");
    const parsed = parseAwarenessState(
      3,
      {
        user: { name: "Bob", color: "#059669" },
        cursor: encodeCursor(ytext, 1, 3)
      },
      ydoc
    );
    expect(parsed).toMatchObject({
      clientId: 3,
      user: { name: "Bob", color: "#059669" },
      selection: { anchor: 1, head: 3 }
    });
  });

  it("ignores malformed payloads instead of throwing", () => {
    const { ydoc } = createText();
    expect(parseAwarenessState(1, null, ydoc)).toBeNull();
    expect(parseAwarenessState(1, { user: { name: "" } }, ydoc)).toBeNull();
    expect(
      parseAwarenessState(1, { user: { name: "Ok", color: "red" } }, ydoc)
        ?.user.color
    ).toBe(colorForCollaborator("Ok", 1));
  });

  it("lists remotes and skips the local client", () => {
    const { ydoc, ytext } = createText("abc");
    const states = new Map<number, unknown>([
      [1, { user: { name: "Roshan", color: "#2563eb" }, cursor: encodeCursor(ytext, 0, 0) }],
      [2, { user: { name: "Bob", color: "#d97706" } }],
      [3, { user: { name: "" } }]
    ]);
    const remotes = listCollaborators(states, ydoc, { excludeClientId: 1 });
    expect(remotes.map((item) => item.user.name)).toEqual(["Bob"]);
    expect(listCollaborators(states, ydoc)).toHaveLength(2);
  });

  it("converts hex colors to translucent highlights", () => {
    expect(colorWithAlpha("#2563eb", 0.2)).toBe("rgba(37, 99, 235, 0.2)");
  });
});
