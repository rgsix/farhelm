-- Existing ordinary roles and API tokens require explicit grants.
UPDATE access_roles SET permissions=json_insert(permissions,'$[#]','processes.read','$[#]','processes.terminate','$[#]','processes.force_terminate'), revision=revision+1
WHERE id='admin' AND builtin=1 AND NOT EXISTS (SELECT 1 FROM json_each(permissions) WHERE value='processes.read');
