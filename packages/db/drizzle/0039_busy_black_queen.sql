SAVEPOINT clone_persona_ids;
CREATE TABLE `__new_personas` (
	`id` text NOT NULL,
	`user_id` text NOT NULL,
	`name` text NOT NULL,
	`instruction` text NOT NULL,
	`skills` text,
	`skills_extra` text,
	`skills_none` integer DEFAULT false NOT NULL,
	`mcp` text,
	`mcp_extra` text,
	`mcp_none` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`user_id`, `id`)
);
--> statement-breakpoint
INSERT INTO `__new_personas`("id", "user_id", "name", "instruction", "skills", "skills_extra", "skills_none", "mcp", "mcp_extra", "mcp_none", "created_at") SELECT "id", "user_id", "name", "instruction", "skills", "skills_extra", "skills_none", "mcp", "mcp_extra", "mcp_none", "created_at" FROM `personas`;--> statement-breakpoint
DROP TABLE `personas`;--> statement-breakpoint
ALTER TABLE `__new_personas` RENAME TO `personas`;--> statement-breakpoint
RELEASE clone_persona_ids;
