ALTER TABLE `harness_last_used_settings` ADD `options_json` text;--> statement-breakpoint
ALTER TABLE `harness_last_used_settings` DROP COLUMN `approval_mode`;--> statement-breakpoint
ALTER TABLE `harness_last_used_settings` DROP COLUMN `approval_mode_updated_at_ms`;