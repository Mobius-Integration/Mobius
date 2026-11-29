CREATE TABLE site_events (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  client_at TEXT NOT NULL,
  host TEXT NOT NULL,
  sid TEXT NOT NULL,
  name TEXT NOT NULL,
  path TEXT NOT NULL,
  label TEXT NOT NULL,
  section TEXT NOT NULL,
  extra TEXT NOT NULL,
  ref_host TEXT NOT NULL,
  country TEXT NOT NULL,
  device TEXT NOT NULL,
  likely_bot INTEGER NOT NULL
);

CREATE INDEX site_events_at ON site_events(at);
CREATE INDEX site_events_client_at ON site_events(client_at);
CREATE INDEX site_events_name_at ON site_events(name, at);
CREATE INDEX site_events_sid ON site_events(sid);
