CREATE TABLE IF NOT EXISTS network_diagnostic_runs(
 id TEXT PRIMARY KEY,device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
 actor_id TEXT NOT NULL,kind TEXT NOT NULL,revision INTEGER NOT NULL,target TEXT NOT NULL,
 started_at INTEGER NOT NULL, finished_at INTEGER, state TEXT NOT NULL, stages TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS network_runs_device ON network_diagnostic_runs(device_id,started_at DESC);
CREATE INDEX IF NOT EXISTS network_runs_expiry ON network_diagnostic_runs(started_at);
UPDATE network_diagnostic_runs SET state='unknown',finished_at=unixepoch()*1000 WHERE state='running';
CREATE TABLE IF NOT EXISTS network_state_events(
 id INTEGER PRIMARY KEY,device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
 at INTEGER NOT NULL,source TEXT NOT NULL,subject TEXT NOT NULL,state TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS network_states_device ON network_state_events(device_id,source,subject,id DESC);
CREATE INDEX IF NOT EXISTS network_states_time ON network_state_events(device_id,at DESC);
CREATE INDEX IF NOT EXISTS network_states_expiry ON network_state_events(at);
CREATE TRIGGER IF NOT EXISTS network_health_first AFTER INSERT ON health_results
BEGIN
 INSERT INTO network_state_events(device_id,at,source,subject,state)
 VALUES(NEW.device_id,NEW.received_at,'health',NEW.check_id,CASE NEW.healthy WHEN 1 THEN 'healthy' WHEN 0 THEN 'unhealthy' ELSE 'unknown' END);
END;
CREATE TRIGGER IF NOT EXISTS network_health_transition AFTER UPDATE ON health_results
WHEN OLD.healthy IS NOT NEW.healthy OR OLD.revision!=NEW.revision
BEGIN
 INSERT INTO network_state_events(device_id,at,source,subject,state)
 VALUES(NEW.device_id,NEW.received_at,'health',NEW.check_id,CASE NEW.healthy WHEN 1 THEN 'healthy' WHEN 0 THEN 'unhealthy' ELSE 'unknown' END);
END;
