ALTER TABLE manager_codex_turns ADD COLUMN owner_boot_id TEXT;
ALTER TABLE manager_codex_turns ADD COLUMN child_pid INTEGER;
ALTER TABLE manager_codex_turns ADD COLUMN child_started_at TEXT;
ALTER TABLE manager_codex_turns ADD COLUMN resolved_at INTEGER;
ALTER TABLE manager_codex_turns ADD COLUMN resolved_by TEXT;

DROP INDEX manager_codex_one_turn;
CREATE UNIQUE INDEX manager_codex_one_turn ON manager_codex_turns(session_id)
  WHERE state = 'running' OR (state = 'uncertain' AND resolved_at IS NULL);
