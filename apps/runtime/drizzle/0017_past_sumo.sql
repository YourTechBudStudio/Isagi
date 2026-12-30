CREATE TABLE `browser_sessions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`worktree_id` integer NOT NULL,
	`last_url` text,
	`title` text,
	`profile_id` text DEFAULT 'default' NOT NULL,
	`origin_artifact_key` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`worktree_id`) REFERENCES `worktrees`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `browser_sessions_worktree_id_idx` ON `browser_sessions` (`worktree_id`);--> statement-breakpoint
CREATE INDEX `browser_sessions_worktree_artifact_idx` ON `browser_sessions` (`worktree_id`,`origin_artifact_key`);