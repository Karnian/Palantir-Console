ALTER TABLE manager_work ADD COLUMN original_request TEXT;

UPDATE manager_work
SET original_request = (
  SELECT content FROM assistant_messages
  WHERE assistant_messages.thread_id = manager_work.thread_id
    AND assistant_messages.turn_id = manager_work.turn_id
    AND role = 'user'
  ORDER BY seq LIMIT 1
)
WHERE turn_id NOT GLOB 'direct-*';

CREATE TABLE manager_work_approvals (
  work_id TEXT PRIMARY KEY REFERENCES manager_work(id) ON DELETE CASCADE,
  version_hash TEXT NOT NULL,
  actor TEXT NOT NULL,
  approved_at INTEGER NOT NULL,
  settings_hash TEXT,
  session_id TEXT,
  incarnation_id TEXT,
  CHECK ((session_id IS NULL) = (incarnation_id IS NULL)),
  CHECK (session_id IS NOT NULL OR settings_hash IS NOT NULL)
);

CREATE TABLE manager_work_decisions (
  request_key TEXT PRIMARY KEY REFERENCES manager_work_requests(request_key) ON DELETE CASCADE,
  work_id TEXT NOT NULL REFERENCES manager_work(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  incarnation_id TEXT NOT NULL,
  tool_request_id TEXT NOT NULL,
  decision_json TEXT NOT NULL,
  actor TEXT NOT NULL,
  decided_at INTEGER NOT NULL
);
