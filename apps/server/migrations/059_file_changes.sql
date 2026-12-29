UPDATE access_roles SET permissions=json_insert(permissions,'$[#]','files.write','$[#]','files.delete','$[#]','files.permissions','$[#]','files.backup','$[#]','files.restore','$[#]','files.purge'),revision=revision+1
 WHERE id='admin' AND builtin=1 AND NOT EXISTS(SELECT 1 FROM json_each(permissions) WHERE value='files.write');

CREATE TABLE IF NOT EXISTS file_operations (
 task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
 device_id TEXT NOT NULL, root_id TEXT NOT NULL, revision INTEGER NOT NULL,
 owner TEXT NOT NULL, operation TEXT NOT NULL, path TEXT NOT NULL,
 destination TEXT, record_id TEXT, settle_by INTEGER, error TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS file_operations_pending ON file_operations(settle_by) WHERE settle_by IS NOT NULL;
CREATE TABLE IF NOT EXISTS file_backup_policies(
 device_id TEXT PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
 revision INTEGER NOT NULL, config TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS file_service_bindings(
 root_id TEXT NOT NULL REFERENCES file_roots(id) ON DELETE CASCADE,
 path TEXT NOT NULL, unit TEXT NOT NULL, PRIMARY KEY(root_id,path)
) STRICT;
