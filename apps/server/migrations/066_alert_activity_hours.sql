-- Only additive fields. Visibility is evaluated by the caller on every read.
-- Event kind, timestamp and source are immutable. Notification expiry is not.
BEGIN IMMEDIATE;
CREATE TABLE IF NOT EXISTS alert_activity_hours (
 kind TEXT NOT NULL, hour INTEGER NOT NULL, event TEXT NOT NULL,
 events INTEGER NOT NULL CHECK(events >= 0),
 notifications INTEGER NOT NULL CHECK(notifications BETWEEN 0 AND events),
 PRIMARY KEY(kind,hour,event)
) STRICT, WITHOUT ROWID;

INSERT OR REPLACE INTO alert_activity_hours(kind,hour,event,events,notifications)
 SELECT kind,at/3600000,event,count(*),sum(notified)
 FROM alert_activity
 WHERE NOT EXISTS (SELECT 1 FROM meta WHERE key='alert_activity_hours_v1')
 GROUP BY kind,at/3600000,event;
INSERT OR IGNORE INTO meta(key,value) VALUES('alert_activity_hours_v1','1');

CREATE TRIGGER IF NOT EXISTS alert_hour_add AFTER INSERT ON alert_activity BEGIN
 INSERT INTO alert_activity_hours VALUES(NEW.kind,NEW.at/3600000,NEW.event,1,NEW.notified)
 ON CONFLICT(kind,hour,event) DO UPDATE SET events=events+1,notifications=notifications+NEW.notified;
END;
CREATE TRIGGER IF NOT EXISTS alert_hour_notify AFTER UPDATE OF notified ON alert_activity BEGIN
 UPDATE alert_activity_hours SET notifications=notifications+NEW.notified-OLD.notified
 WHERE kind=NEW.kind AND hour=NEW.at/3600000 AND event=NEW.event;
END;
CREATE TRIGGER IF NOT EXISTS alert_hour_remove AFTER DELETE ON alert_activity BEGIN
 UPDATE alert_activity_hours SET events=events-1,notifications=notifications-OLD.notified
 WHERE kind=OLD.kind AND hour=OLD.at/3600000 AND event=OLD.event;
 DELETE FROM alert_activity_hours
 WHERE kind=OLD.kind AND hour=OLD.at/3600000 AND event=OLD.event AND events=0;
END;
COMMIT;
