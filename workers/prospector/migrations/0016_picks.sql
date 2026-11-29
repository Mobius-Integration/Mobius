CREATE TABLE picks (
  id INTEGER PRIMARY KEY,
  ymd TEXT NOT NULL,
  batch INTEGER NOT NULL,
  n INTEGER NOT NULL,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  why TEXT,
  state TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT DEFAULT (datetime('now')),
  UNIQUE (batch, n)
);
CREATE INDEX picks_ymd ON picks(ymd);

-- SQLite requires rebuilding the tables to expand their CHECK constraints.
ALTER TABLE library RENAME TO library_before_picks;
CREATE TABLE library (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  source TEXT NOT NULL CHECK(source IN ('standup','builder','picks')),
  source_ref TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'ready' CHECK(state IN ('ready','used','archived')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  used_at TEXT
);
INSERT INTO library (id, kind, title, body, source, source_ref, state, created_at, used_at)
SELECT id, kind, title, body, source, source_ref, state, created_at, used_at FROM library_before_picks;
INSERT INTO sqlite_sequence (name, seq)
SELECT 'library', seq FROM sqlite_sequence WHERE name='library_before_picks' AND NOT EXISTS (
  SELECT 1 FROM sqlite_sequence WHERE name='library'
);
UPDATE sqlite_sequence SET seq=MAX(seq, COALESCE(
  (SELECT seq FROM sqlite_sequence WHERE name='library_before_picks'), 0
)) WHERE name='library';
DROP TABLE library_before_picks;

ALTER TABLE studio_turns RENAME TO studio_turns_before_picks;
CREATE TABLE studio_turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  input TEXT NOT NULL,
  deep INTEGER NOT NULL DEFAULT 0 CHECK (deep IN (0, 1)),
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'claimed', 'done', 'fallback', 'failed')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  claimed_at TEXT,
  done_at TEXT,
  note TEXT,
  kind TEXT NOT NULL DEFAULT 'studio',
  run_id INTEGER,
  role TEXT,
  step TEXT,
  prompt TEXT,
  schema_json TEXT,
  source_seq INTEGER NOT NULL DEFAULT 0
);
INSERT INTO studio_turns (id, input, deep, state, created_at, claimed_at, done_at, note, kind, run_id, role, step, prompt, schema_json, source_seq)
SELECT id, input, deep, state, created_at, claimed_at, done_at, note, kind, run_id, role, step, prompt, schema_json, source_seq
FROM studio_turns_before_picks;
INSERT INTO sqlite_sequence (name, seq)
SELECT 'studio_turns', seq FROM sqlite_sequence WHERE name='studio_turns_before_picks' AND NOT EXISTS (
  SELECT 1 FROM sqlite_sequence WHERE name='studio_turns'
);
UPDATE sqlite_sequence SET seq=MAX(seq, COALESCE(
  (SELECT seq FROM sqlite_sequence WHERE name='studio_turns_before_picks'), 0
)) WHERE name='studio_turns';
DROP TABLE studio_turns_before_picks;
CREATE INDEX studio_turns_state_created ON studio_turns(state, created_at);
