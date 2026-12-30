-- The trend windows slide with each read. Count each half-open interval by
-- kind and event without sorting the entire visible history into buckets.
CREATE INDEX IF NOT EXISTS alert_activity_by_kind_time
 ON alert_activity(kind,event,at) WHERE event IN ('opened','recovered');
CREATE INDEX IF NOT EXISTS alert_notifications_by_kind
 ON alert_activity(kind) WHERE notified=1;
