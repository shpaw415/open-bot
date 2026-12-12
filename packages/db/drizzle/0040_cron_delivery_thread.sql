ALTER TABLE `cron_notices` ADD `delivery_session_id` text;--> statement-breakpoint
UPDATE `cron_notices` SET `delivery_session_id` = (
  SELECT `session_id` FROM `cron_jobs`
  WHERE `cron_jobs`.`id` = `cron_notices`.`job_id`
    AND `cron_jobs`.`user_id` = `cron_notices`.`user_id`
) WHERE `delivery_session_id` IS NULL;
