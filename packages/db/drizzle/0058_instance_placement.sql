CREATE TABLE `placement_nodes` (
	`id` text PRIMARY KEY NOT NULL,
	`region` text NOT NULL,
	`kinds` text NOT NULL,
	`cpu_millis` integer NOT NULL,
	`memory_mib` integer NOT NULL,
	`disk_mib` integer NOT NULL,
	`volume_slots` integer NOT NULL,
	`draining` integer DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE `placement_quotas` (
	`kind` text PRIMARY KEY NOT NULL,
	`total` integer NOT NULL,
	`per_owner` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `placements` (
	`generation` text PRIMARY KEY NOT NULL,
	`node` text NOT NULL,
	`kind` text NOT NULL,
	`workload` text NOT NULL,
	`owner` text NOT NULL,
	`cpu_millis` integer NOT NULL,
	`memory_mib` integer NOT NULL,
	`disk_mib` integer NOT NULL,
	`volumes` text NOT NULL,
	`region` text NOT NULL,
	`pinned_node` text,
	`desired` text NOT NULL,
	`observed` text NOT NULL,
	FOREIGN KEY (`node`) REFERENCES `placement_nodes`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `placements_active` ON `placements` (`kind`,`workload`) WHERE "placements"."observed" <> 'removed';