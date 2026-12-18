CREATE TABLE `thread_drafts` (
	`user_id` text NOT NULL,
	`id` text NOT NULL,
	`text` text DEFAULT '' NOT NULL,
	`persona_id` text DEFAULT 'assistant' NOT NULL,
	`dir_id` text,
	`project_id` text,
	`unlimited_steps` integer DEFAULT 0 NOT NULL,
	`sandbox_profile` text,
	`model_key` text,
	`effort` text,
	`version` integer DEFAULT 1 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	PRIMARY KEY(`user_id`, `id`)
);
--> statement-breakpoint
CREATE INDEX `thread_drafts_user_updated` ON `thread_drafts` (`user_id`,`updated_at`);
