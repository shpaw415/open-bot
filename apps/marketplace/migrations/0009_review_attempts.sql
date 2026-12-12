ALTER TABLE plugin_versions ADD COLUMN review_started_at INTEGER;
ALTER TABLE plugin_versions ADD COLUMN review_attempt TEXT;
UPDATE plugin_versions SET review_started_at = unixepoch() * 1000 WHERE security_status = 'running';
CREATE INDEX review_running_age ON plugin_versions(review_started_at) WHERE security_status = 'running';

-- Expiry and the listing transition must survive a crash as one operation.
CREATE TRIGGER review_failed AFTER UPDATE OF security_status ON plugin_versions
WHEN NEW.security_status = 'error' AND OLD.security_status = 'running'
BEGIN
  UPDATE plugins SET security_status = 'error', updated_at = NEW.analyzed_at
  WHERE id = NEW.plugin_id AND latest_version = NEW.version
    AND security_status IN ('running','queued');
END;
