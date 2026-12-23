CREATE TABLE `scaling_nodes` (
	`node` text PRIMARY KEY NOT NULL,
	`policy` text NOT NULL,
	`machine` text,
	`phase` text NOT NULL,
	`slot` integer DEFAULT 1 NOT NULL,
	CONSTRAINT "scaling_single_slot" CHECK("scaling_nodes"."slot" = 1)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `scaling_nodes_machine_unique` ON `scaling_nodes` (`machine`);--> statement-breakpoint
CREATE UNIQUE INDEX `scaling_in_progress` ON `scaling_nodes` (`slot`) WHERE "scaling_nodes"."phase" <> 'removed';
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS scaling_keep_drained
BEFORE UPDATE OF draining ON placement_nodes
WHEN NEW.draining = 0 AND EXISTS (
  SELECT 1 FROM scaling_nodes WHERE node = NEW.id AND phase <> 'ready'
)
BEGIN
  SELECT RAISE(ABORT, 'Scaling node retired or draining');
END;
