CREATE TABLE `thread_viking_projects` (
	`user_id` text NOT NULL,
	`session_id` text NOT NULL,
	`project_id` text NOT NULL,
	PRIMARY KEY(`user_id`, `session_id`)
);
--> statement-breakpoint
CREATE INDEX `thread_viking_projects_project` ON `thread_viking_projects` (`project_id`);--> statement-breakpoint
CREATE TABLE `viking_project_members` (
	`project_id` text NOT NULL,
	`user_id` text NOT NULL,
	`role` text DEFAULT 'editor' NOT NULL,
	`added_by` text,
	`added_at` integer NOT NULL,
	PRIMARY KEY(`project_id`, `user_id`)
);
--> statement-breakpoint
CREATE INDEX `viking_project_members_user` ON `viking_project_members` (`user_id`);--> statement-breakpoint
CREATE TABLE `viking_projects` (
	`id` text PRIMARY KEY NOT NULL,
	`slug` text NOT NULL,
	`name` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`visibility` text DEFAULT 'restricted' NOT NULL,
	`account_id` text NOT NULL,
	`created_by` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`archived_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `viking_projects_slug_unique` ON `viking_projects` (`slug`);--> statement-breakpoint
CREATE UNIQUE INDEX `viking_projects_account_id_unique` ON `viking_projects` (`account_id`);--> statement-breakpoint
CREATE INDEX `viking_projects_updated` ON `viking_projects` (`updated_at`);--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_pending_skills` (
	`user_id` text NOT NULL,
	`scope` text DEFAULT 'personal' NOT NULL,
	`name` text NOT NULL,
	`previous_name` text DEFAULT '' NOT NULL,
	`description` text NOT NULL,
	`body` text NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`last_error` text DEFAULT '' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`user_id`, `scope`, `name`)
);
--> statement-breakpoint
INSERT INTO `__new_pending_skills`("user_id", "scope", "name", "previous_name", "description", "body", "attempts", "last_error", "created_at", "updated_at") SELECT "user_id", 'personal', "name", "previous_name", "description", "body", "attempts", "last_error", "created_at", "updated_at" FROM `pending_skills`;--> statement-breakpoint
DROP TABLE `pending_skills`;--> statement-breakpoint
ALTER TABLE `__new_pending_skills` RENAME TO `pending_skills`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `pending_skills_user` ON `pending_skills` (`user_id`,`created_at`);