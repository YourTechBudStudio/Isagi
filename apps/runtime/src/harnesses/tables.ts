import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

/**
 * Last-used GUI session settings (model, effort, approval mode) recorded by Isagi per harness,
 * each with its own update timestamp so new sessions can compare them against each harness's
 * native state/transcripts and pick whichever surface was used most recently.
 */
export const harnessLastUsedSettings = sqliteTable('harness_last_used_settings', {
  harness: text('harness').primaryKey(),
  model: text('model'),
  modelUpdatedAtMs: integer('model_updated_at_ms'),
  effort: text('effort'),
  effortUpdatedAtMs: integer('effort_updated_at_ms'),
  approvalMode: text('approval_mode'),
  approvalModeUpdatedAtMs: integer('approval_mode_updated_at_ms'),
});
