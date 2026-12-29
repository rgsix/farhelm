-- Compact read projection. Events and their device/kind are immutable.
-- Never materialize grants or revocation state. Every read checks live visibility.
CREATE TABLE IF NOT EXISTS alert_activity (
 id INTEGER PRIMARY KEY REFERENCES alert_events(id) ON DELETE CASCADE,
 device_id TEXT NOT NULL, kind TEXT NOT NULL, at INTEGER NOT NULL,
 event TEXT NOT NULL, notified INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TRIGGER IF NOT EXISTS alert_activity_add AFTER INSERT ON alert_events BEGIN
 INSERT INTO alert_activity(id,device_id,kind,at,event)
 SELECT NEW.id,device_id,kind,NEW.at,NEW.event FROM alerts WHERE id=NEW.alert_id;
END;
CREATE TRIGGER IF NOT EXISTS alert_activity_notify AFTER INSERT ON alert_notifications BEGIN
 UPDATE alert_activity SET notified=1 WHERE id=NEW.id;
END;
CREATE TRIGGER IF NOT EXISTS alert_activity_expire AFTER DELETE ON alert_notifications BEGIN
 UPDATE alert_activity SET notified=0 WHERE id=OLD.id;
END;

INSERT OR IGNORE INTO alert_activity(id,device_id,kind,at,event,notified)
 SELECT e.id,a.device_id,a.kind,e.at,e.event,n.id IS NOT NULL
 FROM alert_events e JOIN alerts a ON a.id=e.alert_id LEFT JOIN alert_notifications n ON n.id=e.id
 WHERE NOT EXISTS (SELECT 1 FROM meta WHERE key='alert_activity_v1');
CREATE INDEX IF NOT EXISTS alert_activity_trend ON alert_activity(at,device_id,kind,event) WHERE event IN ('opened','recovered');
CREATE INDEX IF NOT EXISTS alert_activity_unread ON alert_activity(device_id,kind) WHERE notified=1;
CREATE INDEX IF NOT EXISTS alerts_recovered ON alerts(closed_at,device_id,kind) WHERE disposition='recovered';
INSERT OR IGNORE INTO meta(key,value) VALUES('alert_activity_v1','1');
