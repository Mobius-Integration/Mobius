-- Extend the status constraint in place so the tables referencing prospects keep their foreign keys.
DROP INDEX idx_prospects_status_score;
DROP INDEX idx_prospects_track;
ALTER TABLE prospects RENAME COLUMN status TO previous_status;
ALTER TABLE prospects ADD COLUMN status TEXT NOT NULL DEFAULT 'new'
  CHECK (status IN ('new','checked','unreachable','robots_skip','digested','sent','skipped','suppressed','parked'));
UPDATE prospects SET status = previous_status;
ALTER TABLE prospects DROP COLUMN previous_status;
CREATE INDEX idx_prospects_status_score ON prospects(status, score DESC);
CREATE INDEX idx_prospects_track ON prospects(track, status, score DESC);

ALTER TABLE prospects ADD COLUMN c_route TEXT;        -- email | form | deep | none
ALTER TABLE prospects ADD COLUMN c_email_source TEXT; -- site | site-deep | search | directory:<name>

CREATE TABLE form_jobs (
  id INTEGER PRIMARY KEY,
  prospect_id INTEGER NOT NULL UNIQUE,
  outreach_id INTEGER,
  form_url TEXT NOT NULL,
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
