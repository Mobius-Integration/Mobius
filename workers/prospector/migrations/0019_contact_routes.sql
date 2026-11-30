ALTER TABLE prospects ADD COLUMN c_route TEXT;        -- email | form | deep | none
ALTER TABLE prospects ADD COLUMN c_email_source TEXT; -- site | site-deep | search | directory:<name>

CREATE TABLE form_jobs (
  id INTEGER PRIMARY KEY,
  prospect_id INTEGER NOT NULL UNIQUE,
  outreach_id INTEGER,
  form_url TEXT NOT NULL,
  site_key TEXT,
  form_site_key TEXT,
  claim_token TEXT,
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

-- Flag changes revoke undispatched approvals. An in-flight POST owns the dispatch
-- lock until its result is recorded or the interrupted claim is reconciled.
CREATE TRIGGER forms_stop_insert AFTER INSERT ON meta
WHEN (NEW.key = 'forms_live' AND NEW.value IS NOT '1') OR (NEW.key = 'forms_paused' AND NEW.value = '1')
BEGIN
  SELECT RAISE(ABORT, 'Form dispatch in progress')
    WHERE EXISTS (SELECT 1 FROM form_jobs WHERE reason = 'live_started');
  UPDATE form_jobs SET state = 'queued', reason = NULL, claim_token = NULL, claimed_at = NULL
    WHERE state = 'claimed' AND reason IN ('live_claim', 'live_approved');
END;
CREATE TRIGGER forms_stop_update AFTER UPDATE ON meta
WHEN (NEW.key = 'forms_live' AND NEW.value IS NOT '1') OR (NEW.key = 'forms_paused' AND NEW.value = '1') OR (OLD.key = 'forms_live' AND NEW.key <> OLD.key)
BEGIN
  SELECT RAISE(ABORT, 'Form dispatch in progress')
    WHERE EXISTS (SELECT 1 FROM form_jobs WHERE reason = 'live_started');
  UPDATE form_jobs SET state = 'queued', reason = NULL, claim_token = NULL, claimed_at = NULL
    WHERE state = 'claimed' AND reason IN ('live_claim', 'live_approved');
END;
CREATE TRIGGER forms_stop_delete AFTER DELETE ON meta
WHEN OLD.key = 'forms_live'
BEGIN
  SELECT RAISE(ABORT, 'Form dispatch in progress')
    WHERE EXISTS (SELECT 1 FROM form_jobs WHERE reason = 'live_started');
  UPDATE form_jobs SET state = 'queued', reason = NULL, claim_token = NULL, claimed_at = NULL
    WHERE state = 'claimed' AND reason IN ('live_claim', 'live_approved');
END;
