-- The pre-merge hosting pilot reached timestamps newer than main's 0047
-- without installing its renderer table. Reproduce 0047 idempotently for
-- these databases. Do not rewrite journal rows or replay earlier migrations.
CREATE TABLE IF NOT EXISTS `chat_renderer_files` (
	`install_id` text NOT NULL,
	`source` text NOT NULL,
	`content` text NOT NULL,
	PRIMARY KEY(`install_id`, `source`)
);
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS chat_renderer_delete AFTER DELETE ON installed_plugins
BEGIN
  DELETE FROM chat_renderer_files WHERE install_id = OLD.id;
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS chat_renderer_replace AFTER UPDATE OF manifest, version, source, local_path ON installed_plugins
BEGIN
  DELETE FROM chat_renderer_files WHERE install_id = OLD.id;
END;

--> statement-breakpoint
-- The pilot SDK changed. Retain installed code, ledgers and room history.
-- Rotate only Worker installations. The revision triggers revoke authority,
-- endpoint credentials and bindings and pause room membership and alarms.
UPDATE installed_plugins SET enabled=0, frame_revision=lower(hex(randomblob(16)))
WHERE id IN (SELECT installation_id FROM worker_deployments);
--> statement-breakpoint
DELETE FROM worker_bundles WHERE phase='staged';
