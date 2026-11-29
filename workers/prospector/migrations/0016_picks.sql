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
