BEGIN IMMEDIATE;
ALTER TABLE device_disks ADD COLUMN interval_minutes INTEGER CHECK(interval_minutes IN (15,30));
ALTER TABLE device_disks ADD COLUMN mounts_json TEXT;
ALTER TABLE device_disks ADD COLUMN risk_json TEXT;
COMMIT;
