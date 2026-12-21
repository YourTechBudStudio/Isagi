import { Schema } from 'effect';

import { appearanceThemeSchema, chatVerbositySchema } from '../client-settings/types.js';
import { docsReconciliationResultSchema } from '../control-plane/types.js';
import { harnessInterfaceSchema, type AgentHarness } from '../surfaces/types.js';

export const patchConfigHarnessEntrySchema = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean),
  installIsagiDocs: Schema.optional(Schema.Boolean),
  interface: Schema.optional(harnessInterfaceSchema),
});

const optionalPatchConfigHarnessEntry = Schema.optional(patchConfigHarnessEntrySchema);

export const patchConfigHarnessesSchema = Schema.Struct({
  antigravity: optionalPatchConfigHarnessEntry,
  claude: optionalPatchConfigHarnessEntry,
  codex: optionalPatchConfigHarnessEntry,
  opencode: optionalPatchConfigHarnessEntry,
  pi: optionalPatchConfigHarnessEntry,
} satisfies Record<AgentHarness, typeof optionalPatchConfigHarnessEntry>);

export const patchConfigInputSchema = Schema.Struct({
  expectedPolicyRevision: Schema.optional(Schema.String),
  appearance: Schema.optional(
    Schema.Struct({
      theme: Schema.optional(appearanceThemeSchema),
    }),
  ),
  chat: Schema.optional(
    Schema.Struct({
      verbosity: Schema.optional(chatVerbositySchema),
    }),
  ),
  harnesses: Schema.optional(patchConfigHarnessesSchema),
});

export const patchConfigOutputSchema = Schema.Struct({
  acceptedPolicyRevision: Schema.String,
  reconciledPolicyRevision: Schema.optional(Schema.String),
  inventoryGeneration: Schema.optional(
    Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0)),
  ),
  disposition: Schema.optional(Schema.Literals(['applied', 'superseded'])),
  reconciliation: Schema.optional(docsReconciliationResultSchema),
});

export type PatchConfigHarnessEntry = typeof patchConfigHarnessEntrySchema.Type;
export type PatchConfigHarnesses = typeof patchConfigHarnessesSchema.Type;
export type PatchConfigInput = typeof patchConfigInputSchema.Type;
export type PatchConfigOutput = typeof patchConfigOutputSchema.Type;
