CREATE TABLE `thread_screen_outcomes` (
	`user_id` text NOT NULL,
	`session_id` text NOT NULL,
	`stamp` text NOT NULL,
	`kind` text NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`user_id`, `session_id`)
);
