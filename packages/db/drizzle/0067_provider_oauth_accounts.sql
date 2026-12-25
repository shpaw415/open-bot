CREATE TABLE IF NOT EXISTS provider_oauth_accounts (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('personal', 'team')),
  provider TEXT NOT NULL CHECK (provider IN ('openai', 'codex', 'claude-code', 'antigravity')),
  label TEXT NOT NULL,
  account_hint TEXT,
  identity_hash TEXT NOT NULL,
  plan_type TEXT,
  active INTEGER NOT NULL DEFAULT 0 CHECK (active IN (0, 1)),
  revision TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'unknown',
  usage_json TEXT,
  last_poll_at INTEGER,
  backoff_until INTEGER,
  last_error_code TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_used_at INTEGER
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS provider_oauth_accounts_one_active
  ON provider_oauth_accounts (user_id, scope, provider)
  WHERE active = 1;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS provider_oauth_accounts_owner_provider
  ON provider_oauth_accounts (user_id, scope, provider);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS provider_oauth_accounts_identity
  ON provider_oauth_accounts (user_id, scope, provider, identity_hash);
