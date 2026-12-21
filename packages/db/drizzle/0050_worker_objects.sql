CREATE TABLE `worker_room_alarms_v1` (
	`installation` text NOT NULL,
	`room` text NOT NULL,
	`generation` text NOT NULL,
	`delivery` text NOT NULL,
	`actor` text NOT NULL,
	`revision` text NOT NULL,
	`period` text NOT NULL,
	`effect` text NOT NULL,
	`due` integer NOT NULL,
	`attempts` integer NOT NULL,
	`status` text NOT NULL,
	PRIMARY KEY(`installation`, `room`)
);
--> statement-breakpoint
CREATE INDEX `room_due` ON `worker_room_alarms_v1` (`actor`,`status`,`due`);--> statement-breakpoint
CREATE TABLE `worker_room_log_v1` (
	`installation` text NOT NULL,
	`room` text NOT NULL,
	`sequence` integer NOT NULL,
	`actor` text NOT NULL,
	`period` text NOT NULL,
	`event_id` text NOT NULL,
	`fingerprint` text NOT NULL,
	`count` integer NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`installation`, `room`, `sequence`)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `room_receipt` ON `worker_room_log_v1` (`installation`,`room`,`actor`,`period`,`event_id`);--> statement-breakpoint
CREATE INDEX `room_expiry` ON `worker_room_log_v1` (`installation`,`created_at`);--> statement-breakpoint
CREATE TABLE `worker_rooms_v1` (
	`installation` text NOT NULL,
	`room` text NOT NULL,
	`generation` text NOT NULL,
	`count` integer NOT NULL,
	`sequence` integer NOT NULL,
	`period` text,
	`revision` text,
	`floor` integer NOT NULL,
	`alarms` integer NOT NULL,
	PRIMARY KEY(`installation`, `room`)
);

--> statement-breakpoint
-- Older control binaries rotate frame_revision through migration 0046 too.
CREATE TRIGGER IF NOT EXISTS worker_room_pause AFTER UPDATE OF frame_revision ON installed_plugins
WHEN OLD.frame_revision <> NEW.frame_revision
BEGIN
  UPDATE worker_rooms_v1 SET period=NULL, revision=NULL, alarms=0 WHERE installation=OLD.id;
  UPDATE worker_room_alarms_v1 SET status='paused' WHERE installation=OLD.id;
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS worker_room_purge AFTER DELETE ON worker_rooms_v1
BEGIN
  DELETE FROM worker_room_log_v1 WHERE installation=OLD.installation AND room=OLD.room;
  DELETE FROM worker_room_alarms_v1 WHERE installation=OLD.installation AND room=OLD.room;
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS worker_room_uninstall AFTER DELETE ON installed_plugins
BEGIN
  DELETE FROM worker_rooms_v1 WHERE installation=OLD.id;
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS worker_room_owner_remove BEFORE DELETE ON users
BEGIN
  DELETE FROM worker_rooms_v1 WHERE installation IN (SELECT id FROM installed_plugins WHERE user_id=OLD.id);
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS worker_room_owner_revoke AFTER UPDATE OF role,must_change_password ON users
WHEN NEW.role<>'admin' OR NEW.must_change_password<>0
BEGIN
  UPDATE worker_rooms_v1 SET period=NULL,revision=NULL,alarms=0,generation=lower(hex(randomblob(16)))
    WHERE installation IN (SELECT id FROM installed_plugins WHERE user_id=OLD.id);
  UPDATE worker_room_alarms_v1 SET status='paused' WHERE actor=OLD.id;
END;
--> statement-breakpoint
-- Follow 0047 if an older binary installs an ordinary plugin over the marker.
-- A Worker upgrade retains the entity, even across an inert rollback.
CREATE TRIGGER IF NOT EXISTS worker_room_replaced AFTER UPDATE OF manifest ON installed_plugins
WHEN EXISTS(SELECT 1 FROM worker_rooms_v1 WHERE installation=OLD.id)
 AND CASE WHEN json_valid(NEW.manifest) THEN json_type(NEW.manifest,'$.worker') IS NOT 'object' ELSE 1 END
BEGIN
  DELETE FROM worker_rooms_v1 WHERE installation=OLD.id;
END;
