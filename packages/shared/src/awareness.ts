import * as Y from "yjs";
import { COLLABORATOR_COLORS, colorForName } from "./protocol.js";

export const MAX_DISPLAY_NAME_LENGTH = 32;
export const MAX_RELATIVE_POSITION_BYTES = 256;
export const MAX_AWARENESS_UPDATE_BYTES = 16_384;
export const AWARENESS_THROTTLE_MS = 50;

const HEX_COLOR = /^#[0-9A-Fa-f]{6}$/;

export interface AwarenessUser {
  name: string;
  color: string;
}

export interface EncodedCursor {
  anchor: number[];
  head: number[];
}

export interface CollaboratorAwareness {
  clientId: number;
  user: AwarenessUser;
  selection: { anchor: number; head: number } | null;
  fileId: string | null;
}

export function sanitizeDisplayName(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.replace(/[\u0000-\u001F\u007F]/g, "").trim();
  if (trimmed.length === 0) {
    return null;
  }
  return Array.from(trimmed).slice(0, MAX_DISPLAY_NAME_LENGTH).join("");
}

export function sanitizeColor(value: unknown): string | null {
  if (typeof value !== "string" || !HEX_COLOR.test(value)) {
    return null;
  }
  return value.toLowerCase();
}

/** Stable for a Y.Doc lifetime; unique across duplicate display names. */
export function colorForCollaborator(name: string, clientId: number): string {
  return colorForName(`${name}#${clientId}`);
}

/** Prefer an unused palette color; fall back to the hash if the palette is full. */
export function pickCollaboratorColor(
  name: string,
  clientId: number,
  taken: Iterable<string>
): string {
  const used = new Set(
    [...taken].map((color) => color.toLowerCase())
  );
  for (const color of COLLABORATOR_COLORS) {
    if (!used.has(color)) {
      return color;
    }
  }
  return colorForCollaborator(name, clientId);
}

export function colorWithAlpha(hex: string, alpha: number): string {
  const normalized = sanitizeColor(hex) ?? "#2563eb";
  const r = Number.parseInt(normalized.slice(1, 3), 16);
  const g = Number.parseInt(normalized.slice(3, 5), 16);
  const b = Number.parseInt(normalized.slice(5, 7), 16);
  const a = Math.max(0, Math.min(1, alpha));
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

export function encodeRelativeIndex(ytext: Y.Text, index: number): number[] {
  const clamped = clamp(index, 0, ytext.length);
  const relative = Y.createRelativePositionFromTypeIndex(ytext, clamped);
  return Array.from(Y.encodeRelativePosition(relative));
}

export function decodeRelativeIndex(
  ydoc: Y.Doc,
  encoded: unknown
): number | null {
  const bytes = toByteArray(encoded);
  if (!bytes) {
    return null;
  }
  try {
    const relative = Y.decodeRelativePosition(bytes);
    const absolute = Y.createAbsolutePositionFromRelativePosition(
      relative,
      ydoc
    );
    return absolute ? absolute.index : null;
  } catch {
    return null;
  }
}

export function encodeCursor(
  ytext: Y.Text,
  anchorOffset: number,
  headOffset: number
): EncodedCursor {
  return {
    anchor: encodeRelativeIndex(ytext, anchorOffset),
    head: encodeRelativeIndex(ytext, headOffset)
  };
}

export function decodeCursor(
  ydoc: Y.Doc,
  cursor: unknown
): { anchor: number; head: number } | null {
  if (!cursor || typeof cursor !== "object") {
    return null;
  }
  const record = cursor as { anchor?: unknown; head?: unknown };
  const anchor = decodeRelativeIndex(ydoc, record.anchor);
  const head = decodeRelativeIndex(ydoc, record.head);
  if (anchor == null || head == null) {
    return null;
  }
  return { anchor, head };
}

export function parseAwarenessState(
  clientId: number,
  state: unknown,
  ydoc: Y.Doc
): CollaboratorAwareness | null {
  if (!state || typeof state !== "object") {
    return null;
  }
  const record = state as { user?: unknown; cursor?: unknown; fileId?: unknown };
  const userRaw = record.user;
  if (!userRaw || typeof userRaw !== "object") {
    return null;
  }
  const userRecord = userRaw as { name?: unknown; color?: unknown };
  const name = sanitizeDisplayName(userRecord.name);
  if (!name) {
    return null;
  }
  const color =
    sanitizeColor(userRecord.color) ?? colorForCollaborator(name, clientId);
  const selection = decodeCursor(ydoc, record.cursor);
  return {
    clientId,
    user: { name, color },
    selection,
    fileId: sanitizeFileId(record.fileId)
  };
}

function sanitizeFileId(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  return /^f-[a-f0-9]{12}$/.test(value) ? value : null;
}

export function listCollaborators(
  states: Map<number, unknown>,
  ydoc: Y.Doc,
  options?: { excludeClientId?: number }
): CollaboratorAwareness[] {
  const result: CollaboratorAwareness[] = [];
  for (const [clientId, state] of states) {
    if (clientId === options?.excludeClientId) {
      continue;
    }
    const parsed = parseAwarenessState(clientId, state, ydoc);
    if (parsed) {
      result.push(parsed);
    }
  }
  result.sort(
    (a, b) =>
      a.user.name.localeCompare(b.user.name) || a.clientId - b.clientId
  );
  return result;
}

export function buildLocalAwarenessState(
  name: string,
  color: string,
  cursor: EncodedCursor | null,
  fileId?: string | null
): { user: AwarenessUser; cursor: EncodedCursor | null; fileId: string | null } {
  const sanitizedName = sanitizeDisplayName(name) ?? "Developer";
  const sanitizedColor =
    sanitizeColor(color) ?? colorForCollaborator(sanitizedName, 0);
  return {
    user: { name: sanitizedName, color: sanitizedColor },
    cursor,
    fileId: sanitizeFileId(fileId ?? null)
  };
}

/**
 * y-protocols `setLocalStateField` is a no-op when local state is null.
 * Always publish the full awareness object with `setLocalState`.
 */
export function publishLocalAwareness(
  awareness: {
    setLocalState(state: Record<string, unknown> | null): void;
  },
  name: string,
  color: string,
  cursor: EncodedCursor | null,
  fileId?: string | null
): void {
  awareness.setLocalState(buildLocalAwarenessState(name, color, cursor, fileId));
}

function toByteArray(value: unknown): Uint8Array | null {
  if (!Array.isArray(value) || value.length === 0) {
    return null;
  }
  if (value.length > MAX_RELATIVE_POSITION_BYTES) {
    return null;
  }
  const bytes = new Uint8Array(value.length);
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i];
    if (
      typeof item !== "number" ||
      !Number.isInteger(item) ||
      item < 0 ||
      item > 255
    ) {
      return null;
    }
    bytes[i] = item;
  }
  return bytes;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}
