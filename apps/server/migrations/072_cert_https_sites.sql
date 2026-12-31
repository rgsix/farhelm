CREATE TABLE IF NOT EXISTS https_proxy_gateways (
  device_id TEXT PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
  stack_id TEXT REFERENCES docker_stacks(id) ON DELETE SET NULL,
  root_id TEXT NOT NULL REFERENCES file_roots(id) ON DELETE CASCADE,
  certs_subdir TEXT NOT NULL DEFAULT 'farhelm-gateway',
  bind_address TEXT NOT NULL DEFAULT '0.0.0.0',
  http_port INTEGER NOT NULL DEFAULT 80 CHECK(http_port BETWEEN 1 AND 65535),
  https_port INTEGER NOT NULL DEFAULT 443 CHECK(https_port BETWEEN 1 AND 65535),
  revision INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK(http_port <> https_port)
) STRICT;

CREATE TABLE IF NOT EXISTS https_proxy_sites (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES https_proxy_gateways(device_id) ON DELETE CASCADE,
  cert_id TEXT NOT NULL REFERENCES managed_certificates(id) ON DELETE RESTRICT,
  deployment_id TEXT REFERENCES cert_deployments(id) ON DELETE SET NULL,
  domain TEXT NOT NULL,
  upstream TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
  revision INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(device_id, domain)
) STRICT;
CREATE INDEX IF NOT EXISTS idx_https_sites_cert ON https_proxy_sites(cert_id);
CREATE INDEX IF NOT EXISTS idx_https_sites_device ON https_proxy_sites(device_id);
