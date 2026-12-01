ALTER TABLE nodes ADD COLUMN snapshot_machine_id TEXT;
-- A device registration has a new identity after deletion or an SSH destination change.
CREATE TABLE fleet_session_sources (
  node_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
  generation TEXT NOT NULL UNIQUE DEFAULT (lower(hex(randomblob(16))))
);
INSERT INTO fleet_session_sources(node_id) SELECT id FROM nodes;
CREATE TRIGGER fleet_session_source_insert AFTER INSERT ON nodes BEGIN
  INSERT INTO fleet_session_sources(node_id) VALUES(NEW.id);
END;
CREATE TRIGGER fleet_session_source_change AFTER UPDATE OF ssh_host, ssh_user, ssh_port, snapshot_machine_id ON nodes
WHEN OLD.ssh_host IS NOT NEW.ssh_host OR OLD.ssh_user IS NOT NEW.ssh_user OR OLD.ssh_port IS NOT NEW.ssh_port
  OR OLD.snapshot_machine_id IS NOT NEW.snapshot_machine_id
BEGIN
  UPDATE fleet_session_sources SET generation=lower(hex(randomblob(16))) WHERE node_id=NEW.id;
END;
-- Retired bindings keep old files out of the catalog without deleting session history.
CREATE TABLE fleet_session_machines (machine_id TEXT PRIMARY KEY, generation TEXT NOT NULL UNIQUE);
