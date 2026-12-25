import * as Y from "yjs";
import { LOCAL_ORIGIN } from "./protocol.js";

export interface ContentChange {
  rangeOffset: number;
  rangeLength: number;
  text: string;
}

export interface TextReplace {
  offset: number;
  length: number;
  text: string;
}

export type YTextDelta = Array<{
  retain?: number;
  delete?: number;
  insert?: string | object;
}>;

/**
 * Apply VS Code-style content changes to a Y.Text.
 * VS Code reports offsets against the document *before* this batch, so
 * changes are applied from the end of the document toward the start.
 */
export function applyContentChangesToYText(
  ytext: Y.Text,
  ydoc: Y.Doc,
  changes: readonly ContentChange[]
): void {
  if (changes.length === 0) {
    return;
  }

  const ordered = [...changes].sort((a, b) => b.rangeOffset - a.rangeOffset);

  ydoc.transact(() => {
    for (const change of ordered) {
      const start = Math.max(0, Math.min(change.rangeOffset, ytext.length));
      const deleteCount = Math.min(
        Math.max(0, change.rangeLength),
        ytext.length - start
      );
      if (deleteCount > 0) {
        ytext.delete(start, deleteCount);
      }
      if (change.text.length > 0) {
        ytext.insert(start, change.text);
      }
    }
  }, LOCAL_ORIGIN);
}

/**
 * Convert a Y.Text delta (old string -> new string) into replacements
 * whose offsets are relative to the original document.
 */
export function yTextDeltaToReplaces(delta: YTextDelta): TextReplace[] {
  const replaces: TextReplace[] = [];
  let oldOffset = 0;

  for (let i = 0; i < delta.length; i += 1) {
    const op = delta[i];
    if (!op) {
      continue;
    }

    if (op.retain != null) {
      oldOffset += op.retain;
      continue;
    }

    const insertText = insertToString(op.insert);
    const deleteLength = op.delete ?? 0;
    const next = delta[i + 1];

    if (deleteLength > 0 && insertText.length === 0 && next?.insert != null) {
      replaces.push({
        offset: oldOffset,
        length: deleteLength,
        text: insertToString(next.insert)
      });
      oldOffset += deleteLength;
      i += 1;
      continue;
    }

    if (insertText.length > 0 && deleteLength === 0 && next?.delete != null) {
      replaces.push({
        offset: oldOffset,
        length: next.delete,
        text: insertText
      });
      oldOffset += next.delete;
      i += 1;
      continue;
    }

    if (deleteLength > 0 || insertText.length > 0) {
      replaces.push({
        offset: oldOffset,
        length: deleteLength,
        text: insertText
      });
      oldOffset += deleteLength;
    }
  }

  return replaces;
}

export function isLocalOrigin(origin: unknown): boolean {
  return origin === LOCAL_ORIGIN;
}

/**
 * Apply `next` to `ytext` as a single prefix/suffix span instead of
 * deleting the whole CRDT string. No-op when the contents already match.
 */
export function syncYTextToString(
  ytext: Y.Text,
  ydoc: Y.Doc,
  next: string
): void {
  const before = ytext.toString();
  if (before === next) {
    return;
  }
  let start = 0;
  const minLen = Math.min(before.length, next.length);
  while (start < minLen && before[start] === next[start]) {
    start += 1;
  }
  let oldEnd = before.length;
  let newEnd = next.length;
  while (
    oldEnd > start &&
    newEnd > start &&
    before[oldEnd - 1] === next[newEnd - 1]
  ) {
    oldEnd -= 1;
    newEnd -= 1;
  }
  applyContentChangesToYText(ytext, ydoc, [
    {
      rangeOffset: start,
      rangeLength: oldEnd - start,
      text: next.slice(start, newEnd)
    }
  ]);
}

function insertToString(insert: string | object | undefined): string {
  if (insert == null) {
    return "";
  }
  return typeof insert === "string" ? insert : String(insert);
}
