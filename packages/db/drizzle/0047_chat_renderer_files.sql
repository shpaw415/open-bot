CREATE TABLE `chat_renderer_files` (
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
