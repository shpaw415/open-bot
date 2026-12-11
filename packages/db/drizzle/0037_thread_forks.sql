CREATE TABLE `thread_forks` (
	`user_id` text NOT NULL,
	`session_id` text NOT NULL,
	`source_session_id` text NOT NULL,
	`message_id` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`user_id`, `session_id`)
);
--> statement-breakpoint
CREATE INDEX `thread_forks_user_source` ON `thread_forks` (`user_id`,`source_session_id`);