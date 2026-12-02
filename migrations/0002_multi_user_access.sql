-- Migration 0002: Multi-user tenant isolation for Cloudflare Access JWT

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);

ALTER TABLE applications ADD COLUMN user_id TEXT NOT NULL DEFAULT 'local-default';
CREATE INDEX IF NOT EXISTS idx_applications_user_updated
  ON applications(user_id, starred DESC, updated_at DESC);

ALTER TABLE pipeline_templates ADD COLUMN user_id TEXT DEFAULT NULL;
CREATE INDEX IF NOT EXISTS idx_templates_user
  ON pipeline_templates(user_id, is_default DESC, created_at ASC);
