CREATE TABLE publish_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  requester TEXT NOT NULL,
  plugin_id TEXT NOT NULL,
  version TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX publish_events_requester_time
  ON publish_events (requester, created_at);

CREATE INDEX publish_events_created_at
  ON publish_events (created_at);
