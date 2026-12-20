ALTER TABLE `installed_plugins` ADD `frame_revision` text DEFAULT '' NOT NULL;
--> statement-breakpoint
UPDATE installed_plugins SET frame_revision = lower(hex(randomblob(16)));
--> statement-breakpoint
-- Cover every writer, including older control planes after a rollback.
CREATE TRIGGER IF NOT EXISTS installed_plugins_revision_insert AFTER INSERT ON installed_plugins
BEGIN
  UPDATE installed_plugins SET frame_revision = lower(hex(randomblob(16))) WHERE id = NEW.id;
END;
--> statement-breakpoint
-- An upsert can preserve both the install ID and the release version.
CREATE TRIGGER IF NOT EXISTS installed_plugins_revision_replace AFTER UPDATE OF manifest, version, source, local_path ON installed_plugins
BEGIN
  UPDATE installed_plugins SET frame_revision = lower(hex(randomblob(16))) WHERE id = NEW.id;
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS installed_plugins_revision_enabled AFTER UPDATE OF enabled ON installed_plugins
WHEN NEW.enabled <> OLD.enabled
BEGIN
  UPDATE installed_plugins SET frame_revision = lower(hex(randomblob(16))) WHERE id = NEW.id;
END;
