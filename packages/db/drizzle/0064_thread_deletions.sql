CREATE TABLE `thread_deletions` (
	`user_id` text PRIMARY KEY NOT NULL,
	`id` text NOT NULL,
	`ids` text NOT NULL,
	`done` integer NOT NULL,
	`failed` text NOT NULL,
	`phase` text NOT NULL,
	`expires_at` integer
);
