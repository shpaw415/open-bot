CREATE TABLE `worker_bundles` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`plugin_id` text NOT NULL,
	`digest` text NOT NULL,
	`payload` text NOT NULL,
	`phase` text NOT NULL,
	`parent_revision` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `worker_bundle_slot` ON `worker_bundles` (`user_id`,`plugin_id`,`phase`);--> statement-breakpoint
CREATE TABLE `worker_deployments` (
	`installation_id` text PRIMARY KEY NOT NULL,
	`bundle_id` text NOT NULL,
	`revision` text NOT NULL,
	`authority` text,
	`endpoint_digest` text
);
--> statement-breakpoint
CREATE TABLE `worker_grants` (
	`consumer` text NOT NULL,
	`consumer_revision` text NOT NULL,
	`provider` text NOT NULL,
	`provider_revision` text NOT NULL,
	`binding` text NOT NULL,
	`operation` text NOT NULL,
	PRIMARY KEY(`consumer`, `binding`, `operation`)
);

--> statement-breakpoint
-- 0046 also rotates frame_revision for writers running older binaries.
CREATE TRIGGER IF NOT EXISTS worker_revision AFTER UPDATE OF frame_revision ON installed_plugins
WHEN OLD.frame_revision <> NEW.frame_revision
BEGIN
  UPDATE worker_deployments SET authority=NULL, endpoint_digest=NULL WHERE installation_id=OLD.id;
  DELETE FROM worker_grants WHERE consumer=OLD.id OR provider=OLD.id;
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS worker_remove AFTER DELETE ON installed_plugins
BEGIN
  DELETE FROM worker_grants WHERE consumer=OLD.id OR provider=OLD.id;
  DELETE FROM worker_deployments WHERE installation_id=OLD.id;
  DELETE FROM worker_bundles WHERE user_id=OLD.user_id AND plugin_id=OLD.plugin_id;
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS worker_user_remove AFTER DELETE ON users
BEGIN
  DELETE FROM worker_bundles WHERE user_id=OLD.id;
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS worker_user_disabled AFTER UPDATE OF disabled ON users
WHEN NEW.disabled=1
BEGIN
  UPDATE installed_plugins SET enabled=0, frame_revision=lower(hex(randomblob(16))) WHERE user_id=OLD.id AND id IN (SELECT installation_id FROM worker_deployments);
  DELETE FROM worker_bundles WHERE user_id=OLD.id AND phase='staged';
END;
--> statement-breakpoint
-- A downgraded writer may install an ordinary plugin over the inert marker.
-- Its desktop payload must never be claimed by a stale Worker descriptor.
CREATE TRIGGER IF NOT EXISTS worker_replaced AFTER UPDATE OF manifest ON installed_plugins
WHEN EXISTS(SELECT 1 FROM worker_deployments WHERE installation_id=OLD.id)
 AND CASE WHEN json_valid(NEW.manifest) THEN json_type(NEW.manifest,'$.worker') IS NOT 'object' ELSE 1 END
BEGIN
  DELETE FROM worker_grants WHERE consumer=OLD.id OR provider=OLD.id;
  DELETE FROM worker_deployments WHERE installation_id=OLD.id;
  DELETE FROM worker_bundles WHERE user_id=OLD.user_id AND plugin_id=OLD.plugin_id;
END;
