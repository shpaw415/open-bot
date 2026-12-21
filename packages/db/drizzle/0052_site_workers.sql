CREATE TABLE `site_notes` (
	`site` text PRIMARY KEY NOT NULL,
	`notes` text NOT NULL,
	FOREIGN KEY (`site`) REFERENCES `hosted_sites`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `site_programs` (
	`build` text PRIMARY KEY NOT NULL,
	`metadata` text NOT NULL,
	`source` text NOT NULL,
	FOREIGN KEY (`build`) REFERENCES `site_builds`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `site_room_events` (
	`site` text NOT NULL,
	`sequence` integer NOT NULL,
	`count` integer NOT NULL,
	`receipt` text NOT NULL,
	`amount` integer NOT NULL,
	PRIMARY KEY(`site`, `sequence`),
	FOREIGN KEY (`site`) REFERENCES `site_rooms`(`site`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `site_room_receipt` ON `site_room_events` (`site`,`receipt`);--> statement-breakpoint
CREATE TABLE `site_rooms` (
	`site` text PRIMARY KEY NOT NULL,
	`sequence` integer NOT NULL,
	`count` integer NOT NULL,
	`cursor_key` text NOT NULL,
	FOREIGN KEY (`site`) REFERENCES `hosted_sites`(`id`) ON UPDATE no action ON DELETE cascade
);

--> statement-breakpoint
-- Keep older writers safe even with foreign_keys disabled.
CREATE TRIGGER IF NOT EXISTS site_program_delete BEFORE DELETE ON site_builds
BEGIN
  DELETE FROM site_programs WHERE build=OLD.id;
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS site_worker_delete BEFORE DELETE ON hosted_sites
BEGIN
  DELETE FROM site_room_events WHERE site=OLD.id;
  DELETE FROM site_rooms WHERE site=OLD.id;
  DELETE FROM site_notes WHERE site=OLD.id;
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS site_program_immutable BEFORE UPDATE ON site_programs
BEGIN
  SELECT RAISE(ABORT, 'Immutable site program');
END;
