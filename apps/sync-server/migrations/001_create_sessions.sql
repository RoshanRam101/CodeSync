CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  yjs_state BYTEA NOT NULL,
  content_preview TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE sessions IS 'Durable Yjs CRDT state for a CodeSync session. yjs_state is the source of truth; content_preview is derived text for inspection only.';
COMMENT ON COLUMN sessions.yjs_state IS 'Y.encodeStateAsUpdate() binary snapshot. Not a plain-text document.';
