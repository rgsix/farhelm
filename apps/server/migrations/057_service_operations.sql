CREATE TABLE IF NOT EXISTS service_operations(
 task_id TEXT PRIMARY KEY REFERENCES tasks(id),
 device_id TEXT NOT NULL REFERENCES devices(id),
 unit TEXT NOT NULL,
 reason TEXT NOT NULL,
 before_json TEXT NOT NULL,
 binding_json TEXT NOT NULL,
 verification_json TEXT NOT NULL,
 settle_by INTEGER,
 created_at INTEGER NOT NULL
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS service_pending ON service_operations(device_id,unit) WHERE settle_by IS NOT NULL;
CREATE INDEX IF NOT EXISTS service_history ON service_operations(device_id,unit,created_at DESC);
CREATE INDEX IF NOT EXISTS service_settle ON service_operations(settle_by) WHERE settle_by IS NOT NULL;
