ALTER TABLE prospects ADD COLUMN c_route TEXT;        -- email | form | deep | none
ALTER TABLE prospects ADD COLUMN c_email_source TEXT; -- site | site-deep | search | directory:<name>

CREATE TABLE form_jobs (
  id INTEGER PRIMARY KEY,
  prospect_id INTEGER NOT NULL UNIQUE,
  outreach_id INTEGER,
  form_url TEXT NOT NULL,
  site_key TEXT,
  form_site_key TEXT,
  state TEXT NOT NULL DEFAULT 'queued',
  reason TEXT,
  fields TEXT,
  run_at TEXT,
  claimed_at TEXT,
  done_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_form_jobs_state_run_at ON form_jobs(state, run_at);

CREATE TABLE deep_search (
  prospect_id INTEGER PRIMARY KEY,
  why TEXT,
  state TEXT NOT NULL DEFAULT 'queued',
  sources_tried TEXT,
  found_email TEXT,
  found_source TEXT,
  tries INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_deep_search_state ON deep_search(state);
