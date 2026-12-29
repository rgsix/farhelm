-- Only undecided online actions are retained here. Durable history stays in tasks/events.
CREATE TABLE IF NOT EXISTS process_pending (
  task_id TEXT PRIMARY KEY REFERENCES tasks(id),
  device_id TEXT NOT NULL UNIQUE REFERENCES devices(id),
  settle_by INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS process_pending_deadline ON process_pending(settle_by);
