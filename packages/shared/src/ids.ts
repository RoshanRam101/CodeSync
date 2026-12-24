import { randomBytes } from "node:crypto";

/** Session IDs are URL path segments, so they stay unreserved and readable. */
export const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{2,63}$/;

export function generateSessionId(): string {
  return `cs-${randomBytes(4).toString("hex")}`;
}

export function isValidSessionId(value: string): boolean {
  return SESSION_ID_PATTERN.test(value.trim());
}

export function normalizeSessionId(value: string): string {
  return value.trim();
}

/**
 * Room names are the server-side identity of a shared document.
 * Milestone 1 uses one document per session. Later milestones can
 * append a workspace-relative document id instead of a local path.
 */
export function roomNameForSession(sessionId: string): string {
  return normalizeSessionId(sessionId);
}
