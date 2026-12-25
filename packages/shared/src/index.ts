export {
  colorForName,
  COLLABORATOR_COLORS,
  DEFAULT_HOST,
  DEFAULT_PORT,
  DEFAULT_WS_URL,
  LOCAL_ORIGIN,
  MESSAGE_AUTH,
  MESSAGE_AWARENESS,
  MESSAGE_LOCK,
  MESSAGE_QUERY_AWARENESS,
  MESSAGE_SYNC,
  planInitialSync,
  planProjectHydration,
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
  isPathPrefix,
  joinRelative,
  matchExclude,
  normalizeRelativePath,
  parentPath,
  relativeFromAbsolute,
  replacePathPrefix
} from "./paths.js";

export {
  CONTENTS_MAP,
  DEFAULT_EXCLUSIONS,
  ENTRIES_MAP,
  FILE_TEXT_PREFIX,
  MAX_FILE_BYTES,
  META_MAP,
  PROJECT_ORIGIN,
  SESSION_KIND_FILE,
  SESSION_KIND_PROJECT,
  TEXT_EXTENSIONS,
  clearFileText,
  conflictingPathIds,
  deleteEntry,
  ensureFileText,
  ensureProjectDoc,
  fileTextName,
  findEntryById,
  findEntryByPath,
  generateFileId,
  getFileText,
  importLocalTree,
  isTextPath,
  isYText,
  listEntries,
  looksBinary,
  projectPreview,
  renameEntry,
  sessionKind,
  uniqueEntriesByPath,
  upsertDir,
  upsertFile,
  type EntryKind,
  type LocalFileSeed,
  type ProjectEntry,
  type SessionKind
} from "./project.js";

export {
  duplicateFileIdentities,
  fileIdentityIndex,
  formatHydrationTrace,
  missingFileTexts,
  planProjectMaterialize,
  projectTextFiles,
  type HydrationAction,
  type HydrationTrace
} from "./projectHydration.js";

export {
  applyContentChangesToYText,
  isLocalOrigin,
  yTextDeltaToReplaces,
  type ContentChange,
  type TextReplace,
  type YTextDelta
} from "./textBinding.js";

export {
  DEFAULT_LOCK_LEASE_MS,
  DEFAULT_LOCK_RENEW_MS,
  FILE_SESSION_LOCK_ID,
  FS_ORIGIN,
  MAX_LOCK_MESSAGE_BYTES,
  changeViolatesLock,
  changedSpan,
  contentChangeSpan,
  decodeLockMessage,
  decodeRange,
  encodeLockMessage,
  encodeRange,
  encodeSyncUpdateFrame,
  entriesAffectedByFsPath,
  entryChangeViolatesLock,
  evaluateFsOp,
  generateLockId,
  generateOwnerId,
  generateRequestId,
  inspectEntryChanges,
  inspectUpdate,
  listLockTargets,
  lockFileTypeName,
  peekMessageType,
  rangesOverlap,
  spanIntersectsLock,
  type EditingLock,
  type EntryChange,
  type FsOpKind,
  type FsOpVerdict,
  type LockKind,
  type LockMessage,
  type LockRange,
  type LockView,
  type TextChange,
  type TextSpan
} from "./locks.js";
