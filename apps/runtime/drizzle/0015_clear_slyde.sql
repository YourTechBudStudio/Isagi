CREATE TABLE `harness_last_used_settings` (
	`harness` text PRIMARY KEY NOT NULL,
	`model` text,
	`model_updated_at_ms` integer,
	`effort` text,
	`effort_updated_at_ms` integer,
	`approval_mode` text,
	`approval_mode_updated_at_ms` integer
);
