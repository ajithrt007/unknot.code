CREATE TABLE `edges` (
	`project_id` text NOT NULL,
	`revision` text NOT NULL,
	`scope_key` text NOT NULL,
	`source` text NOT NULL,
	`target` text NOT NULL,
	`kind` text NOT NULL,
	PRIMARY KEY(`project_id`, `scope_key`, `revision`, `source`, `target`, `kind`),
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `edges_source_idx` ON `edges` (`project_id`,`source`);--> statement-breakpoint
CREATE INDEX `edges_target_idx` ON `edges` (`project_id`,`target`);--> statement-breakpoint
CREATE TABLE `nodes` (
	`project_id` text NOT NULL,
	`revision` text NOT NULL,
	`scope_key` text NOT NULL,
	`id` text NOT NULL,
	`kind` text NOT NULL,
	`language` text NOT NULL,
	`name` text NOT NULL,
	`display_name` text NOT NULL,
	`containing_type` text NOT NULL,
	`file_path` text NOT NULL,
	`source_text` text NOT NULL,
	`data` text NOT NULL,
	PRIMARY KEY(`project_id`, `scope_key`, `revision`, `id`),
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `nodes_id_idx` ON `nodes` (`project_id`,`id`);--> statement-breakpoint
CREATE INDEX `nodes_file_idx` ON `nodes` (`project_id`,`file_path`);--> statement-breakpoint
CREATE INDEX `nodes_names_idx` ON `nodes` (`project_id`,`containing_type`,`name`);--> statement-breakpoint
ALTER TABLE `projects` ADD `active_scopes` text DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE `projects` ADD `index_status` text DEFAULT 'idle' NOT NULL;--> statement-breakpoint
ALTER TABLE `projects` ADD `last_error` text;--> statement-breakpoint
ALTER TABLE `projects` ADD `last_indexed_at` integer;