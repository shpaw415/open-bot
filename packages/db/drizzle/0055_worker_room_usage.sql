CREATE TABLE IF NOT EXISTS worker_room_usage_v1 (
  scope text PRIMARY KEY NOT NULL,
  entries integer NOT NULL,
  CONSTRAINT room_usage_nonnegative CHECK (entries >= 0)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS room_expiry_global ON worker_room_log_v1 (created_at);
--> statement-breakpoint
-- Only derive counts from the durable log. Never change a receipt on upgrade.
DELETE FROM worker_room_usage_v1;
--> statement-breakpoint
INSERT INTO worker_room_usage_v1 SELECT 'global', count(*) FROM worker_room_log_v1;
--> statement-breakpoint
INSERT INTO worker_room_usage_v1
  SELECT 'i:' || installation, count(*) FROM worker_room_log_v1 GROUP BY installation;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS worker_log_charge AFTER INSERT ON worker_room_log_v1
BEGIN
  UPDATE worker_room_usage_v1 SET entries=entries+1 WHERE scope='global';
  INSERT INTO worker_room_usage_v1 VALUES ('i:' || NEW.installation, 1)
    ON CONFLICT(scope) DO UPDATE SET entries=entries+1;
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS worker_log_release AFTER DELETE ON worker_room_log_v1
BEGIN
  UPDATE worker_room_usage_v1 SET entries=entries-1
    WHERE scope IN ('global', 'i:' || OLD.installation);
  DELETE FROM worker_room_usage_v1 WHERE scope='i:' || OLD.installation AND entries=0;
END;
