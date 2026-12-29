-- Role permissions only gate features. No device/unit grants are created here.
UPDATE access_roles SET permissions=json_insert(permissions,'$[#]','services.read','$[#]','services.restart','$[#]','services.manage','$[#]','logs.read'),revision=revision+1
WHERE id='admin' AND builtin=1 AND NOT EXISTS(SELECT 1 FROM json_each(permissions) WHERE value='services.read');
CREATE TABLE IF NOT EXISTS service_favorites (
  device_id TEXT NOT NULL REFERENCES devices(id), user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  unit TEXT NOT NULL, PRIMARY KEY(device_id,user_id,unit)
) STRICT;
CREATE TABLE IF NOT EXISTS service_authorizations (
  device_id TEXT NOT NULL REFERENCES devices(id),unit TEXT NOT NULL,revision INTEGER NOT NULL,
  grants_json TEXT NOT NULL,PRIMARY KEY(device_id,unit)
) STRICT;
CREATE TABLE IF NOT EXISTS service_health_bindings (
  device_id TEXT NOT NULL REFERENCES devices(id),unit TEXT NOT NULL,revision INTEGER NOT NULL,
  health_revision INTEGER NOT NULL,checks_json TEXT NOT NULL,PRIMARY KEY(device_id,unit)
) STRICT;
