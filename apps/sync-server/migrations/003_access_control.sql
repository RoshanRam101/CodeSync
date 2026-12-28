CREATE TABLE IF NOT EXISTS session_access (
  session_id TEXT PRIMARY KEY,
  host_participant_id TEXT,
  invitation_hash TEXT,
  invitation_generation INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS session_participants (
  session_id TEXT NOT NULL,
  participant_id TEXT NOT NULL,
  public_key TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL,
  status TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (session_id, participant_id)
);

CREATE INDEX IF NOT EXISTS session_participants_status_idx
  ON session_participants (session_id, status);

COMMENT ON TABLE session_access IS 'Host identity and invitation hash for a session. Invitation plaintext is never stored.';
COMMENT ON COLUMN session_access.invitation_hash IS 'SHA-256 hex of the current invitation token.';
COMMENT ON TABLE session_participants IS 'Authenticated participant identities. Status is approved, pending, revoked, or denied. Display names are labels only.';
