-- Alarm identities are scoped to an individual device and source, never to a viewer.
CREATE TABLE IF NOT EXISTS alert_rules (
 id TEXT PRIMARY KEY, revision INTEGER NOT NULL, body TEXT NOT NULL, updated_at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS alerts (
 id TEXT PRIMARY KEY,device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
 kind TEXT NOT NULL, subject TEXT NOT NULL, label TEXT NOT NULL,
 rule_id TEXT NOT NULL, rule_json TEXT NOT NULL, severity TEXT NOT NULL,
 first_at INTEGER NOT NULL, opened_at INTEGER NOT NULL, last_at INTEGER NOT NULL, last_bad_at INTEGER NOT NULL,
 value REAL NOT NULL, peak REAL NOT NULL, samples INTEGER NOT NULL, reason TEXT NOT NULL,
 ack_at INTEGER, ack_by TEXT, closed_at INTEGER, disposition TEXT, muted INTEGER NOT NULL DEFAULT 0,
 reminded_at INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 1
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS alerts_active ON alerts(device_id,kind,subject) WHERE closed_at IS NULL;
CREATE INDEX IF NOT EXISTS alerts_history ON alerts(closed_at,opened_at);
CREATE INDEX IF NOT EXISTS alerts_device ON alerts(device_id,opened_at DESC);
CREATE INDEX IF NOT EXISTS alerts_rules ON alerts(rule_id,closed_at);
CREATE TABLE IF NOT EXISTS alert_rule_states (
 alert_id TEXT PRIMARY KEY REFERENCES alerts(id) ON DELETE CASCADE, at INTEGER NOT NULL, evidence TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS alert_events (
 id INTEGER PRIMARY KEY AUTOINCREMENT,alert_id TEXT NOT NULL REFERENCES alerts(id) ON DELETE CASCADE,
 at INTEGER NOT NULL, event TEXT NOT NULL,actor TEXT, note TEXT NOT NULL, value REAL, severity TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS alert_events_history ON alert_events(alert_id,id DESC);
CREATE INDEX IF NOT EXISTS alert_events_time ON alert_events(at);
CREATE TABLE IF NOT EXISTS alert_silences (
 id TEXT PRIMARY KEY,scope TEXT NOT NULL,target TEXT NOT NULL,device_id TEXT,kind TEXT, starts_at INTEGER NOT NULL,
 ends_at INTEGER NOT NULL,actor TEXT NOT NULL, reason TEXT NOT NULL, cancelled_at INTEGER, temporary INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS alert_silence_scope ON alert_silences(scope,target,ends_at);
CREATE INDEX IF NOT EXISTS alert_silence_end ON alert_silences(ends_at);
CREATE TABLE IF NOT EXISTS alert_notifications (
 id INTEGER PRIMARY KEY REFERENCES alert_events(id) ON DELETE CASCADE, at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS alert_notification_time ON alert_notifications(at);
CREATE TABLE IF NOT EXISTS alert_notification_reads (
 user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, notification_id INTEGER NOT NULL REFERENCES alert_notifications(id) ON DELETE CASCADE,
 PRIMARY KEY(user_id, notification_id)
) STRICT;
CREATE INDEX IF NOT EXISTS alert_read_event ON alert_notification_reads(notification_id);
