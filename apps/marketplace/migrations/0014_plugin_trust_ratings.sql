-- Community trust ratings for plugins, scoped per (plugin_id, version, user_id)
-- so each authenticated marketplace user gets one vote per published version
-- and a new version never inherits prior trust (nor does a republished version).
CREATE TABLE IF NOT EXISTS plugin_trust_ratings (
  plugin_id TEXT NOT NULL,
  version TEXT NOT NULL,
  user_id TEXT NOT NULL,
  verdict TEXT NOT NULL CHECK (verdict IN ('trustworthy', 'untrustworthy')),
  reason TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (plugin_id, version, user_id)
);

-- PRIMARY KEY (plugin_id, version, user_id) already indexes (plugin_id, version).
-- This index serves recent untrustworthy reports and plugin-wide verdict counts.
CREATE INDEX IF NOT EXISTS idx_plugin_trust_ratings_verdict
  ON plugin_trust_ratings (plugin_id, verdict, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_plugin_trust_ratings_user
  ON plugin_trust_ratings (user_id, updated_at DESC);

-- Sliding-window rate-limit log for trust rating mutations (POST/DELETE).
CREATE TABLE IF NOT EXISTS plugin_trust_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_plugin_trust_events_user
  ON plugin_trust_events (user_id, created_at);
