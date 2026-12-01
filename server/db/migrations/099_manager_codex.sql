ALTER TABLE manager_work ADD COLUMN provider TEXT NOT NULL DEFAULT 'claude'
  CHECK (provider IN ('claude','codex'));

CREATE TABLE manager_codex_sessions (
  id TEXT PRIMARY KEY,
  incarnation TEXT NOT NULL,
  binding TEXT NOT NULL,
  directory TEXT NOT NULL,
  start_key TEXT NOT NULL UNIQUE,
  vendor_thread TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX manager_codex_binding ON manager_codex_sessions(binding,created_at);
CREATE TABLE manager_codex_turns (
  seq INTEGER PRIMARY KEY,
  request_key TEXT NOT NULL UNIQUE,
  session_id TEXT NOT NULL REFERENCES manager_codex_sessions(id) ON DELETE CASCADE,
  instruction TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('running','completed','failed','uncertain')),
  owner_pid INTEGER NOT NULL,
  result TEXT,
  created_at INTEGER NOT NULL,
  ended_at INTEGER
);
CREATE INDEX manager_codex_history ON manager_codex_turns(session_id,seq);
CREATE UNIQUE INDEX manager_codex_one_turn ON manager_codex_turns(session_id)
  WHERE state IN ('running','uncertain');
