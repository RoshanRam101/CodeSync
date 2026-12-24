ALTER TABLE sessions
  ADD COLUMN IF NOT EXISTS session_kind TEXT NOT NULL DEFAULT 'file';

COMMENT ON COLUMN sessions.session_kind IS 'file = single-document Y.Text("content"); project = shared manifest plus per-file Y.Text objects in one Y.Doc snapshot.';
