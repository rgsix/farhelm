-- Existing ordinary roles and API tokens require an explicit grant.
UPDATE access_roles SET permissions=json_insert(permissions,'$[#]','metrics.read'), revision=revision+1
WHERE id='admin' AND builtin=1 AND NOT EXISTS (SELECT 1 FROM json_each(permissions) WHERE value='metrics.read');
