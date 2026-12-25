CREATE TABLE `desktop_moves` (
	`generation` text PRIMARY KEY NOT NULL,
	`source` text NOT NULL,
	`node` text NOT NULL,
	`revision` integer NOT NULL,
	`owner` text NOT NULL,
	`destination` text NOT NULL,
	`home` text NOT NULL,
	`usr_local` text NOT NULL,
	`personal_memory` text,
	`state` text NOT NULL,
	FOREIGN KEY (`source`) REFERENCES `placements`(`generation`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`destination`) REFERENCES `placement_nodes`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `desktop_moves_reserved` ON `desktop_moves` (`source`) WHERE "desktop_moves"."state" = 'reserved';