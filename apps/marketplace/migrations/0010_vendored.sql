CREATE TABLE vendored_allowlist (
  name TEXT NOT NULL, version TEXT NOT NULL, path TEXT NOT NULL,
  sha256 TEXT NOT NULL, review_id TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK(status IN ('pending','approved','blocked','error')),
  reason TEXT, requester TEXT NOT NULL, month TEXT NOT NULL,
  started_at INTEGER, reviewed_at INTEGER, created_at INTEGER NOT NULL, published_at TEXT,
  reviewed_chars INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(name,version,path)
);
CREATE INDEX vendor_quota ON vendored_allowlist(requester,month,name,version);
CREATE TABLE vendor_charges (
  requester TEXT NOT NULL, month TEXT NOT NULL, name TEXT NOT NULL, version TEXT NOT NULL,
  PRIMARY KEY(requester,month,name,version)
);
CREATE TRIGGER vendor_admit AFTER INSERT ON vendored_allowlist BEGIN
  INSERT INTO vendor_charges VALUES(NEW.requester,NEW.month,NEW.name,NEW.version) ON CONFLICT DO NOTHING;
END;
CREATE TRIGGER vendor_retry AFTER UPDATE OF review_id ON vendored_allowlist BEGIN
  INSERT INTO vendor_charges VALUES(NEW.requester,NEW.month,NEW.name,NEW.version) ON CONFLICT DO NOTHING;
END;
CREATE TABLE vendored_limits (id INTEGER PRIMARY KEY CHECK(id=1), monthly INTEGER NOT NULL CHECK(monthly>=0));
INSERT INTO vendored_limits VALUES(1,10);
ALTER TABLE plugin_versions ADD COLUMN vendor_wait TEXT;
ALTER TABLE plugin_versions ADD COLUMN vendor_artifact TEXT;
ALTER TABLE plugin_versions ADD COLUMN review_requester TEXT;
CREATE INDEX vendor_waiters ON plugin_versions(vendor_wait) WHERE vendor_wait IS NOT NULL;
