CREATE TABLE `site_audit` (
	`site` text NOT NULL,
	`at` integer NOT NULL,
	`event` text NOT NULL,
	`host` text,
	FOREIGN KEY (`site`) REFERENCES `hosted_sites`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `site_audit_site` ON `site_audit` (`site`);--> statement-breakpoint
CREATE TABLE `site_domains` (
	`id` text PRIMARY KEY NOT NULL,
	`site` text NOT NULL,
	`host` text NOT NULL,
	`proof` text NOT NULL,
	`status` text NOT NULL,
	`created_at` integer NOT NULL,
	`checked_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`release_at` integer NOT NULL,
	`epoch` text NOT NULL,
	FOREIGN KEY (`site`) REFERENCES `hosted_sites`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `site_domains_host_unique` ON `site_domains` (`host`);--> statement-breakpoint
CREATE INDEX `site_domains_site` ON `site_domains` (`site`);--> statement-breakpoint
CREATE TABLE `site_viewers` (
	`site` text NOT NULL,
	`viewer` text NOT NULL,
	PRIMARY KEY(`site`, `viewer`),
	FOREIGN KEY (`site`) REFERENCES `hosted_sites`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`viewer`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `site_viewers_user` ON `site_viewers` (`viewer`);
--> statement-breakpoint
-- Include changes made by older writers, even with foreign_keys disabled.
CREATE TRIGGER IF NOT EXISTS site_access_delete BEFORE DELETE ON hosted_sites
BEGIN
  DELETE FROM site_viewers WHERE site=OLD.id;
  DELETE FROM site_domains WHERE site=OLD.id;
  DELETE FROM site_audit WHERE site=OLD.id;
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS site_viewer_delete BEFORE DELETE ON users
BEGIN
  DELETE FROM site_viewers WHERE viewer=OLD.id;
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS site_access_pause AFTER UPDATE OF disabled,must_change_password ON users
WHEN NEW.disabled<>0 OR NEW.must_change_password<>0
BEGIN
  DELETE FROM site_viewers WHERE viewer=OLD.id OR site IN (SELECT id FROM hosted_sites WHERE owner=OLD.id);
  INSERT INTO site_audit(site,at,event,host)
    SELECT site,CAST(strftime('%s','now') AS INTEGER)*1000,'domain-detach',host
    FROM site_domains WHERE site IN (SELECT id FROM hosted_sites WHERE owner=OLD.id);
  DELETE FROM site_domains WHERE site IN (SELECT id FROM hosted_sites WHERE owner=OLD.id);
END;
--> statement-breakpoint
-- A revoked grant must invalidate cookies even when the same user is re-added.
CREATE TRIGGER IF NOT EXISTS site_viewer_revoked AFTER DELETE ON site_viewers
BEGIN
  UPDATE hosted_sites SET generation=generation+1 WHERE id=OLD.site;
  INSERT INTO site_audit(site,at,event) VALUES (OLD.site,CAST(strftime('%s','now') AS INTEGER)*1000,'viewer-remove');
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS site_promotion AFTER UPDATE OF active,public ON hosted_sites
WHEN NEW.active IS NOT NULL
BEGIN
  INSERT INTO site_audit(site,at,event) VALUES (NEW.id,CAST(strftime('%s','now') AS INTEGER)*1000,
    CASE WHEN NEW.public=1 THEN 'promote-public' ELSE 'promote-private' END);
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS site_deploy_key AFTER UPDATE OF token_digest ON hosted_sites
WHEN NEW.token_digest IS NOT OLD.token_digest
BEGIN
  INSERT INTO site_audit(site,at,event) VALUES (NEW.id,CAST(strftime('%s','now') AS INTEGER)*1000,
    CASE WHEN NEW.token_digest IS NULL THEN 'token-revoke' ELSE 'token-rotate' END);
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS site_audit_retention AFTER INSERT ON site_audit
BEGIN
  DELETE FROM site_audit WHERE site=NEW.site AND rowid IN
    (SELECT rowid FROM site_audit WHERE site=NEW.site ORDER BY rowid DESC LIMIT -1 OFFSET 50);
END;
