-- Migration 0001: Initial schema for InterviewTrack (Cloudflare D1 / SQLite)

CREATE TABLE IF NOT EXISTS applications (
  id TEXT PRIMARY KEY,
  company_name TEXT NOT NULL,
  job_title TEXT NOT NULL,
  salary TEXT NOT NULL DEFAULT '',
  job_url TEXT NOT NULL DEFAULT '',
  job_source TEXT NOT NULL DEFAULT '',
  location TEXT NOT NULL DEFAULT '',
  work_mode TEXT NOT NULL DEFAULT '',
  outcome TEXT NOT NULL DEFAULT 'active',
  current_step_index INTEGER NOT NULL DEFAULT 0,
  steps_json TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  starred INTEGER NOT NULL DEFAULT 0,
  applied_at TEXT NOT NULL,
  next_interview_at TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_applications_outcome ON applications(outcome);
CREATE INDEX IF NOT EXISTS idx_applications_updated_at ON applications(updated_at DESC);

CREATE TABLE IF NOT EXISTS pipeline_templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  steps_json TEXT NOT NULL,
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

-- Seed starter customizable pipeline templates
INSERT OR IGNORE INTO pipeline_templates (id, name, steps_json, is_default, created_at) VALUES
  (
    'tpl-standard-tech',
    'Standard Tech (6 steps)',
    '["Applied","Recruiter Screen","Tech Screen","System Design","Final / HM Chat","Offer"]',
    1,
    '2026-01-01T00:00:00.000Z'
  ),
  (
    'tpl-startup',
    'Fast Startup (4 steps)',
    '["Applied","Founder / Recruiter Chat","Work Trial / Tech","Offer"]',
    0,
    '2026-01-01T00:00:00.000Z'
  ),
  (
    'tpl-oa-heavy',
    'Online Assessment + Panel (6 steps)',
    '["Applied","Online Assessment","Recruiter Call","Technical Round 1","Panel / Loop","Offer"]',
    0,
    '2026-01-01T00:00:00.000Z'
  ),
  (
    'tpl-simple',
    'Simple (3 steps)',
    '["Applied","Interview","Offer"]',
    0,
    '2026-01-01T00:00:00.000Z'
  );
