CREATE TABLE `worker_ledgers` (
	`installation` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`table_name` text NOT NULL
);
--> statement-breakpoint
ALTER TABLE `worker_grants` ADD `grant_id` text DEFAULT '' NOT NULL;
--> statement-breakpoint
-- Only fresh owner decisions have an invocation generation.
DELETE FROM worker_grants WHERE grant_id='';
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS worker_ledger_user_remove AFTER DELETE ON users
BEGIN
  DELETE FROM worker_ledgers WHERE user_id=OLD.id;
END;
