export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 1234;
export const DEFAULT_WS_URL = `ws://${DEFAULT_HOST}:${DEFAULT_PORT}`;

/** Y.Text field that stores the shared source document. */
export const YTEXT_FIELD = "content";

/**
 * Origin attached to Yjs transactions that came from the local editor.
 * Remote observers must ignore these so local typing is not echoed back
 * into VS Code and rebroadcast in a loop.
 */
export const LOCAL_ORIGIN = "codesync-local";

export const MESSAGE_SYNC = 0;
export const MESSAGE_AWARENESS = 1;
export const MESSAGE_AUTH = 2;
export const MESSAGE_QUERY_AWARENESS = 3;
export const MESSAGE_LOCK = 4;
export const MESSAGE_ACCESS = 5;

export interface CollaboratorPresence {
  name: string;
  color: string;
}

export const COLLABORATOR_COLORS = [
  "#2563eb", // blue
  "#7c3aed", // purple
  "#db2777", // pink
  "#059669", // green
  "#d97706", // amber
  "#0891b2" // cyan
] as const;

export function colorForName(name: string): string {
  let hash = 0;
  for (let i = 0; i < name.length; i += 1) {
    hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
  }
  const index = hash % COLLABORATOR_COLORS.length;
  return COLLABORATOR_COLORS[index] ?? COLLABORATOR_COLORS[0];
}

export type InitialSyncPlan = "seed" | "apply-shared" | "none";

/**
 * First client to populate an empty room seeds the shared document.
 * After that, the server's Yjs state is authoritative. A joiner's local
 * file must not overwrite newer shared content.
 */
export function planInitialSync(
  sharedText: string,
  localText: string
): InitialSyncPlan {
  if (sharedText === localText) {
    return "none";
  }
  if (sharedText.length === 0) {
    return "seed";
  }
  return "apply-shared";
}

/**
 * Project joiners must never seed Y.Text from a stale local buffer.
 * Empty shared text still applies (blank file), rather than publishing
 * the joiner's leftover fixture contents.
 */
export function planProjectHydration(
  sharedText: string,
  localText: string,
  role: "host" | "joiner"
): InitialSyncPlan {
  if (sharedText === localText) {
    return "none";
  }
  if (role === "joiner") {
    return "apply-shared";
  }
  return planInitialSync(sharedText, localText);
}
