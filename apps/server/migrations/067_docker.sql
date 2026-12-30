UPDATE access_roles SET permissions=json_insert(permissions,'$[#]','docker.read','$[#]','docker.manage'),revision=revision+1
 WHERE id='admin' AND builtin=1 AND NOT EXISTS(SELECT 1 FROM json_each(permissions) WHERE value='docker.read');

CREATE INDEX IF NOT EXISTS tasks_docker_pending ON tasks(created_at)
 WHERE status IN ('SENT','ACCEPTED','RUNNING') AND json_extract(task_json,'$.action')='docker.container';
