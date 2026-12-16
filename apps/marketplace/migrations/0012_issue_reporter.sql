-- NULL: legacy, instance relay, or multiple reporters.
ALTER TABLE issues ADD COLUMN reporter_user_id TEXT;
CREATE INDEX issues_guard ON issues(plugin_id, status, created_at);
