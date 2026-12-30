CREATE TABLE IF NOT EXISTS docker_stacks (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 63 AND name GLOB '[a-z0-9]*' AND name NOT GLOB '*[^a-z0-9_-]*'),
  description TEXT NOT NULL DEFAULT '',
  template_id TEXT,
  template_version TEXT,
  compose_yaml TEXT NOT NULL,
  env_enc TEXT,
  registry_ids_json TEXT NOT NULL DEFAULT '[]',
  current_revision INTEGER NOT NULL DEFAULT 1,
  last_task_id TEXT,
  last_operation TEXT,
  last_status TEXT NOT NULL DEFAULT 'CREATED',
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  UNIQUE(device_id, name)
);
CREATE TABLE IF NOT EXISTS docker_stack_revisions (
  id TEXT PRIMARY KEY,
  stack_id TEXT NOT NULL REFERENCES docker_stacks(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  compose_yaml TEXT NOT NULL,
  env_enc TEXT,
  registry_ids_json TEXT NOT NULL DEFAULT '[]',
  note TEXT NOT NULL DEFAULT '',
  task_id TEXT,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(stack_id, revision)
);
CREATE TABLE IF NOT EXISTS docker_registries (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  server_address TEXT NOT NULL,
  username TEXT NOT NULL,
  secret_enc TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1
);
-- The UNIQUE indexes above also cover device and revision lookups.
CREATE INDEX IF NOT EXISTS tasks_compose_pending ON tasks(created_at)
 WHERE status IN ('SENT','ACCEPTED','RUNNING') AND json_extract(task_json,'$.action')='docker.compose';
