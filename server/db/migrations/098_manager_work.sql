CREATE TABLE manager_work (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES assistant_threads(id) ON DELETE CASCADE,
  turn_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  binding TEXT NOT NULL,
  directory TEXT NOT NULL,
  project_name TEXT NOT NULL,
  node_name TEXT NOT NULL,
  target TEXT NOT NULL,
  session_id TEXT,
  incarnation_id TEXT,
  instruction TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  stage TEXT NOT NULL DEFAULT 'proposed',
  outcome TEXT,
  summary TEXT,
  UNIQUE(thread_id,turn_id,target,instruction)
);
CREATE INDEX manager_work_thread ON manager_work(thread_id,created_at);
CREATE UNIQUE INDEX manager_work_direct ON manager_work(thread_id,turn_id) WHERE turn_id GLOB 'direct-*';
CREATE TABLE manager_work_requests (
  work_id TEXT NOT NULL REFERENCES manager_work(id) ON DELETE CASCADE,
  step TEXT NOT NULL,
  request_key TEXT NOT NULL UNIQUE,
  PRIMARY KEY(work_id,step)
);
