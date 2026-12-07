PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mode TEXT NOT NULL CHECK (mode IN ('auto', 'dry', 'retry_review', 'radar', 'external_dry', 'external_auto', 'sources')),
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT,
  status TEXT NOT NULL CHECK (
    status IN ('running', 'completed', 'aborted_captcha', 'aborted_rate_limit', 'aborted_selector_error', 'interrupted', 'failed')
  ),
  discovered_count INTEGER NOT NULL DEFAULT 0,
  applied_count INTEGER NOT NULL DEFAULT 0,
  needs_review_count INTEGER NOT NULL DEFAULT 0,
  skipped_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  error_message TEXT
);

CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  linkedin_job_id TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  company TEXT NOT NULL,
  location TEXT,
  url TEXT NOT NULL,
  description TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'discovered' CHECK (
    status IN ('discovered', 'queued', 'skipped_low_match', 'applied', 'already_applied', 'expired', 'needs_review', 'failed')
  ),
  match_score INTEGER CHECK (match_score BETWEEN 0 AND 100),
  match_reason TEXT,
  matched_skills_json TEXT,
  missing_skills_json TEXT,
  screenshot_path TEXT,
  last_error TEXT,
  apply_type TEXT NOT NULL DEFAULT 'easy_apply' CHECK (apply_type IN ('easy_apply', 'external')),
  source TEXT NOT NULL DEFAULT 'linkedin',
  external_apply_url TEXT,
  ats_platform TEXT,
  follow_up_status TEXT DEFAULT 'watching' CHECK (
    follow_up_status IN ('watching', 'email_received', 'interview', 'offer', 'rejected', 'archived')
  ),
  follow_up_notes TEXT,
  follow_up_updated_at TEXT,
  discovered_run_id INTEGER REFERENCES runs(id),
  applied_run_id INTEGER REFERENCES runs(id),
  discovered_at TEXT NOT NULL DEFAULT (datetime('now')),
  applied_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS application_answers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  question_label TEXT NOT NULL,
  field_type TEXT NOT NULL,
  is_required INTEGER NOT NULL DEFAULT 1 CHECK (is_required IN (0, 1)),
  options_json TEXT,
  answer_value TEXT,
  source TEXT NOT NULL CHECK (source IN ('prefilled', 'profile_rule', 'llm_derived', 'unmapped')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (job_id, question_label)
);

CREATE TRIGGER IF NOT EXISTS trg_jobs_updated_at
AFTER UPDATE ON jobs
FOR EACH ROW
BEGIN
  UPDATE jobs SET updated_at = datetime('now') WHERE id = OLD.id;
END;

CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);
CREATE INDEX IF NOT EXISTS idx_jobs_applied_at ON jobs(applied_at);
CREATE INDEX IF NOT EXISTS idx_answers_job_id ON application_answers(job_id);
CREATE INDEX IF NOT EXISTS idx_answers_unmapped ON application_answers(source) WHERE source = 'unmapped';
