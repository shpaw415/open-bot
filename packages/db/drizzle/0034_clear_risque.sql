ALTER TABLE `cron_jobs` ADD `target_session_id` text;--> statement-breakpoint
CREATE INDEX `cron_user_target` ON `cron_jobs` (`user_id`,`target_session_id`);