export {
  colorForName,
  COLLABORATOR_COLORS,
  DEFAULT_HOST,
  DEFAULT_PORT,
  DEFAULT_WS_URL,
  LOCAL_ORIGIN,
  MESSAGE_AUTH,
  MESSAGE_AWARENESS,
  MESSAGE_QUERY_AWARENESS,
  MESSAGE_SYNC,
  planInitialSync,
  YTEXT_FIELD,
  type CollaboratorPresence,
  type InitialSyncPlan
} from "./protocol.js";

export {
  AWARENESS_THROTTLE_MS,
  MAX_AWARENESS_UPDATE_BYTES,
  MAX_DISPLAY_NAME_LENGTH,
  buildLocalAwarenessState,
  colorForCollaborator,
  colorWithAlpha,
  pickCollaboratorColor,
  decodeCursor,
  decodeRelativeIndex,
  encodeCursor,
  encodeRelativeIndex,
  listCollaborators,
  parseAwarenessState,
  publishLocalAwareness,
  sanitizeColor,
  sanitizeDisplayName,
  type AwarenessUser,
  type CollaboratorAwareness,
  type EncodedCursor
} from "./awareness.js";

export {
  generateSessionId,
  isValidSessionId,
  normalizeSessionId,
  roomNameForSession,
  SESSION_ID_PATTERN
} from "./ids.js";

export {
  applyContentChangesToYText,
  isLocalOrigin,
  yTextDeltaToReplaces,
  type ContentChange,
  type TextReplace,
  type YTextDelta
} from "./textBinding.js";
