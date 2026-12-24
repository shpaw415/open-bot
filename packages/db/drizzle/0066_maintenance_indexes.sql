CREATE INDEX IF NOT EXISTS `questions_delivery` ON `agent_questions` (`source`,`state`,`expires_at`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `delegation_watches_recovery` ON `delegation_watches` (`woken_at`,`pending`,`user_id`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `installed_plugins_enabled_user` ON `installed_plugins` (`enabled`,`user_id`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `titles_recent` ON `thread_titles` (`user_id`,`created_at`);
