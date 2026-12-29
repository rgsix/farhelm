UPDATE access_roles SET permissions=json_insert(permissions,'$[#]','files.read','$[#]','files.preview','$[#]','files.download','$[#]','files.upload'), revision=revision+1
WHERE id='admin' AND builtin=1 AND NOT EXISTS(SELECT 1 FROM json_each(permissions) WHERE value='files.read');
CREATE TABLE IF NOT EXISTS file_roots (
 id TEXT PRIMARY KEY,device_id TEXT NOT NULL REFERENCES devices(id),name TEXT NOT NULL,path TEXT NOT NULL,anchor TEXT NOT NULL,
 mount TEXT,actions TEXT NOT NULL,revision INTEGER NOT NULL, UNIQUE(device_id,path),UNIQUE(device_id,anchor)
) STRICT;
CREATE TABLE IF NOT EXISTS file_authorizations (
 root_id TEXT NOT NULL REFERENCES file_roots(id) ON DELETE CASCADE, kind TEXT NOT NULL, subject TEXT NOT NULL,actions TEXT NOT NULL,
 PRIMARY KEY(root_id,kind,subject)
) STRICT;
CREATE TABLE IF NOT EXISTS file_favorites (
 root_id TEXT NOT NULL REFERENCES file_roots(id) ON DELETE CASCADE,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 path TEXT NOT NULL, PRIMARY KEY(root_id,user_id,path)
) STRICT;
CREATE TABLE IF NOT EXISTS file_transfers (
 id TEXT PRIMARY KEY,device_id TEXT NOT NULL REFERENCES devices(id),actor_id TEXT NOT NULL,owner TEXT NOT NULL,root_id TEXT NOT NULL,
 revision INTEGER NOT NULL,direction TEXT NOT NULL,size INTEGER NOT NULL,status TEXT NOT NULL,
 digest TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS file_transfers_open ON file_transfers(status,updated_at);
