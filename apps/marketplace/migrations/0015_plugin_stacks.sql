CREATE TABLE IF NOT EXISTS plugin_stacks (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  author TEXT NOT NULL,
  owner_user_id TEXT,
  category TEXT NOT NULL,
  tags TEXT NOT NULL DEFAULT '[]',
  icon TEXT,
  latest_version TEXT NOT NULL,
  plugin_count INTEGER NOT NULL DEFAULT 0,
  has_tour INTEGER NOT NULL DEFAULT 0,
  has_paid INTEGER NOT NULL DEFAULT 0,
  has_unreviewed INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'approved',
  downloads INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS plugin_stacks_status_category
  ON plugin_stacks (status, category);

CREATE TABLE IF NOT EXISTS plugin_stack_versions (
  stack_id TEXT NOT NULL,
  version TEXT NOT NULL,
  manifest TEXT NOT NULL,
  notes TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (stack_id, version)
);

CREATE TABLE IF NOT EXISTS plugin_stack_members (
  stack_id TEXT NOT NULL,
  plugin_id TEXT NOT NULL,
  pinned_version TEXT,
  optional INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (stack_id, plugin_id)
);
CREATE INDEX IF NOT EXISTS plugin_stack_members_plugin
  ON plugin_stack_members (plugin_id);
