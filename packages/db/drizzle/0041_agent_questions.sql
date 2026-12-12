CREATE TABLE `agent_questions` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`source` text NOT NULL,
	`run_id` text NOT NULL,
	`message_id` text NOT NULL,
	`label` text NOT NULL,
	`thread_id` text NOT NULL,
	`spec` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`shown_at` integer,
	`state` text DEFAULT 'pending' NOT NULL,
	`answer` text,
	`answered_at` integer,
	`sent_at` integer
);
--> statement-breakpoint
CREATE INDEX `questions_inbox` ON `agent_questions` (`user_id`,`state`);--> statement-breakpoint
CREATE UNIQUE INDEX `questions_turn` ON `agent_questions` (`source`,`run_id`,`message_id`);--> statement-breakpoint
ALTER TABLE `cron_notices` ADD `run_context` text;