ALTER TABLE `worker_room_log_v1` ADD `peak` integer;--> statement-breakpoint
ALTER TABLE `worker_rooms_v1` ADD `peak` integer;--> statement-breakpoint
ALTER TABLE `worker_rooms_v1` ADD `state_version` integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE `worker_rooms_v1` ADD `can_decrement` integer DEFAULT false NOT NULL;
--> statement-breakpoint
-- A previous control binary must not regrant a migrated room after rollback.
-- Revocation and offline snapshot recovery may still pause any version.
CREATE TRIGGER IF NOT EXISTS worker_room_version_guard BEFORE UPDATE ON worker_rooms_v1
WHEN NEW.state_version < OLD.state_version OR (
  NEW.state_version = 2 AND NEW.period IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM worker_deployments d JOIN worker_bundles b ON b.id=d.bundle_id
    WHERE d.installation_id=NEW.installation AND d.revision=NEW.revision
      AND json_extract(b.payload,'$.snapshot.manifest.worker.objects[0].version')=2
  )
)
BEGIN
  SELECT RAISE(ABORT, 'Room version mismatch');
END;
--> statement-breakpoint
-- Old writers cannot commit a v1 batch into an already authorized v2 room.
CREATE TRIGGER IF NOT EXISTS worker_room_event_guard BEFORE INSERT ON worker_room_log_v1
WHEN NEW.peak IS NULL AND EXISTS (
  SELECT 1 FROM worker_rooms_v1 WHERE installation=NEW.installation
    AND room=NEW.room AND state_version=2
)
BEGIN
  SELECT RAISE(ABORT, 'Room event version mismatch');
END;
