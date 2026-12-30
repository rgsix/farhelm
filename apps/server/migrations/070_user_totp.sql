ALTER TABLE users ADD COLUMN auth_revision INTEGER NOT NULL DEFAULT 0;
CREATE TABLE user_totp (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  secret_enc TEXT,
  pending_secret_enc TEXT,
  pending_created_at INTEGER,
  enabled INTEGER NOT NULL DEFAULT 0,
  enabled_at INTEGER,
  last_step INTEGER,
  recovery_hashes_json TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL
);
