CREATE TABLE `hosted_sites` (
	`id` text PRIMARY KEY NOT NULL,
	`owner` text NOT NULL,
	`name` text NOT NULL,
	`generation` integer NOT NULL,
	`active` text,
	`public` integer NOT NULL,
	`token_digest` text,
	FOREIGN KEY (`owner`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `hosted_sites_owner` ON `hosted_sites` (`owner`);--> statement-breakpoint
CREATE TABLE `site_builds` (
	`id` text PRIMARY KEY NOT NULL,
	`site` text NOT NULL,
	`name` text NOT NULL,
	`digest` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`spa_fallback` integer NOT NULL,
	`last_promotion` integer,
	FOREIGN KEY (`site`) REFERENCES `hosted_sites`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `site_builds_site` ON `site_builds` (`site`);--> statement-breakpoint
CREATE TABLE `site_files` (
	`build` text NOT NULL,
	`path` text NOT NULL,
	`digest` text NOT NULL,
	`bytes` blob NOT NULL,
	PRIMARY KEY(`build`, `path`),
	FOREIGN KEY (`build`) REFERENCES `site_builds`(`id`) ON UPDATE no action ON DELETE cascade
);

--> statement-breakpoint
-- Legacy writers can open SQLite without PRAGMA foreign_keys.
CREATE TRIGGER IF NOT EXISTS hosted_owner_delete BEFORE DELETE ON users
BEGIN
  DELETE FROM hosted_sites WHERE owner=OLD.id;
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS hosted_site_delete BEFORE DELETE ON hosted_sites
BEGIN
  DELETE FROM site_builds WHERE site=OLD.id;
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS hosted_build_delete BEFORE DELETE ON site_builds
BEGIN
  DELETE FROM site_files WHERE build=OLD.id;
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS hosted_owner_pause AFTER UPDATE OF disabled,must_change_password ON users
WHEN NEW.disabled<>0 OR NEW.must_change_password<>0
BEGIN
  UPDATE hosted_sites SET generation=generation+1, active=NULL, public=0, token_digest=NULL WHERE owner=OLD.id;
  UPDATE site_builds SET expires_at=0 WHERE site IN (SELECT id FROM hosted_sites WHERE owner=OLD.id);
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS hosted_file_immutable BEFORE UPDATE ON site_files
BEGIN
  SELECT RAISE(ABORT, 'Immutable site file');
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS hosted_build_immutable BEFORE UPDATE OF id,site,name,digest,created_at,spa_fallback ON site_builds
BEGIN
  SELECT RAISE(ABORT, 'Immutable site build');
END;
