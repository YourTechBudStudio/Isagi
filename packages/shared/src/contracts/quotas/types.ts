import { Schema } from 'effect';

import { agentHarnessSchema } from '../surfaces/types.js';

export const quotaWindowKindSchema = Schema.Literals(['5h', 'weekly', 'monthly', 'other']);

export const quotaBucketSchema = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  window: quotaWindowKindSchema,
  windowMinutes: Schema.NullOr(Schema.Number),
  usedPercent: Schema.Number,
  resetsAt: Schema.NullOr(Schema.String),
});

export const quotaGroupSchema = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  buckets: Schema.Array(quotaBucketSchema),
});

export const quotaStatusSchema = Schema.Literals(['ok', 'unavailable', 'error']);

export const harnessQuotaSnapshotSchema = Schema.Struct({
  harness: agentHarnessSchema,
  status: quotaStatusSchema,
  planLabel: Schema.NullOr(Schema.String),
  sourceLabel: Schema.String,
  groups: Schema.Array(quotaGroupSchema),
  fetchedAt: Schema.String,
  lastAttemptAt: Schema.String,
  consecutiveFailures: Schema.Number,
  diagnostic: Schema.NullOr(Schema.String),
});

export const quotasSnapshotOutputSchema = Schema.Struct({
  harnesses: Schema.Array(harnessQuotaSnapshotSchema),
});

export const refreshQuotasInputSchema = Schema.Struct({
  harness: Schema.optional(agentHarnessSchema),
});

export type QuotaWindowKind = typeof quotaWindowKindSchema.Type;
export type QuotaBucket = typeof quotaBucketSchema.Type;
export type QuotaGroup = typeof quotaGroupSchema.Type;
export type QuotaStatus = typeof quotaStatusSchema.Type;
export type HarnessQuotaSnapshot = typeof harnessQuotaSnapshotSchema.Type;
export type QuotasSnapshotOutput = typeof quotasSnapshotOutputSchema.Type;
export type RefreshQuotasInput = typeof refreshQuotasInputSchema.Type;
