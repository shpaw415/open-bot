ALTER TABLE `cron_jobs` ADD `claimed_due_at` integer;--> statement-breakpoint
ALTER TABLE `cron_jobs` ADD `dispatch_id` text;