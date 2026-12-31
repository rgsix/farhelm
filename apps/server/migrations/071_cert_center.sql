CREATE TABLE IF NOT EXISTS dns_providers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE CHECK(length(name) BETWEEN 1 AND 80),
  provider TEXT NOT NULL CHECK(provider IN ('cloudflare','aliyun','tencent')),
  credentials_enc TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS managed_certificates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 80),
  source TEXT NOT NULL CHECK(source IN ('manual','acme_dns')),
  domains_json TEXT NOT NULL CHECK(json_type(domains_json)='array' AND json_array_length(domains_json) BETWEEN 1 AND 32),
  dns_provider_id TEXT REFERENCES dns_providers(id),
  acme_email TEXT, acme_account_key_enc TEXT,
  auto_renew INTEGER NOT NULL DEFAULT 1 CHECK(auto_renew IN (0,1)),
  renew_before_days INTEGER NOT NULL DEFAULT 30 CHECK(renew_before_days BETWEEN 7 AND 60),
  status TEXT NOT NULL CHECK(status IN ('pending','valid','issuing','renewing','expiring','expired','error')),
  cert_pem TEXT, key_enc TEXT,
  subject TEXT, issuer TEXT, fingerprint TEXT, valid_from INTEGER, expires_at INTEGER,
  last_error TEXT, last_attempt_at INTEGER, next_attempt_at INTEGER, retry_allowed_at INTEGER,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  CHECK((source='manual' AND dns_provider_id IS NULL AND acme_email IS NULL AND acme_account_key_enc IS NULL AND auto_renew=0)
    OR (source='acme_dns' AND dns_provider_id IS NOT NULL AND acme_email IS NOT NULL AND acme_account_key_enc IS NOT NULL)),
  CHECK((cert_pem IS NULL)=(key_enc IS NULL))
) STRICT;
CREATE INDEX IF NOT EXISTS cert_provider ON managed_certificates(dns_provider_id);
CREATE INDEX IF NOT EXISTS cert_renewal ON managed_certificates(next_attempt_at)
  WHERE source='acme_dns' AND auto_renew=1;

CREATE TABLE IF NOT EXISTS cert_deployments (
  id TEXT PRIMARY KEY,
  cert_id TEXT NOT NULL REFERENCES managed_certificates(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  root_id TEXT NOT NULL REFERENCES file_roots(id) ON DELETE CASCADE,
  -- Automatic delivery must recheck the configuring administrator's current grants.
  actor_id TEXT NOT NULL REFERENCES users(id),
  target_dir TEXT NOT NULL,
  cert_filename TEXT NOT NULL DEFAULT 'fullchain.pem',
  key_filename TEXT NOT NULL DEFAULT 'privkey.pem',
  auto_deploy INTEGER NOT NULL DEFAULT 1 CHECK(auto_deploy IN (0,1)),
  reload_kind TEXT NOT NULL CHECK(reload_kind IN ('none','docker_container','docker_stack','systemd_service')),
  reload_target TEXT, reload_action TEXT,
  last_status TEXT NOT NULL DEFAULT 'idle' CHECK(last_status IN ('idle','deploying','succeeded','partial','failed')),
  last_deployed_at INTEGER, last_cert_fingerprint TEXT, last_error TEXT, last_task_id TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  CHECK(cert_filename<>key_filename),
  CHECK((reload_kind='none' AND reload_target IS NULL AND reload_action IS NULL)
    OR (reload_target IS NOT NULL AND reload_action IS NOT NULL AND
      ((reload_kind='systemd_service' AND reload_action IN ('reload','restart'))
       OR (reload_kind IN ('docker_container','docker_stack') AND reload_action='restart'))))
) STRICT;
CREATE INDEX IF NOT EXISTS cert_targets ON cert_deployments(cert_id);
CREATE INDEX IF NOT EXISTS cert_root ON cert_deployments(root_id);
CREATE INDEX IF NOT EXISTS cert_reload ON cert_deployments(last_task_id) WHERE last_task_id IS NOT NULL;
