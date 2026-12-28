CREATE TABLE `chrome_bindings` (
	`user_id` text NOT NULL,
	`session_id` text NOT NULL,
	`selected` text NOT NULL,
	`generation` integer NOT NULL,
	`epoch` text NOT NULL,
	`phase` text NOT NULL,
	`operation_id` text,
	PRIMARY KEY(`user_id`, `session_id`)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `chrome_profile_writer` ON `chrome_bindings` (`user_id`,`selected`) WHERE selected NOT IN ('default','paused') AND phase NOT IN ('idle','paused');--> statement-breakpoint
CREATE TABLE `chrome_operations` (
	`user_id` text NOT NULL,
	`id` text NOT NULL,
	`session_id` text NOT NULL,
	`source` text NOT NULL,
	`target` text NOT NULL,
	`generation` integer NOT NULL,
	`fingerprint` text NOT NULL,
	`purpose` text NOT NULL,
	`state` text NOT NULL,
	`expires_at` integer NOT NULL,
	PRIMARY KEY(`user_id`, `id`)
);
--> statement-breakpoint
CREATE TABLE `chrome_profiles` (
	`user_id` text NOT NULL,
	`id` text NOT NULL,
	`nonce` text NOT NULL,
	`label` text NOT NULL,
	`normalized` text NOT NULL,
	`revision` integer NOT NULL,
	`state` text NOT NULL,
	`checked_at` integer,
	PRIMARY KEY(`user_id`, `id`)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `chrome_profile_label` ON `chrome_profiles` (`user_id`,`normalized`);
