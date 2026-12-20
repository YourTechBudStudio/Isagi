import { Schema } from 'effect';

import { apiInfrastructureErrorSchema } from '../api/responses.js';
import type { ApiEndpoint } from '../api/types.js';
import { patchConfigInputSchema, patchConfigOutputSchema } from './types.js';

export const configPatchInvalidErrorSchema = Schema.Struct({
  code: Schema.Literal('config_patch_invalid'),
  status: Schema.Literal(400),
  message: Schema.String,
  requestId: Schema.String,
  data: Schema.optional(Schema.Unknown),
});

export const patchConfigErrorSchema = Schema.Union([
  apiInfrastructureErrorSchema,
  configPatchInvalidErrorSchema,
  Schema.Struct({
    code: Schema.Literal('harness_policy_conflict'),
    status: Schema.Literal(409),
    message: Schema.String,
    requestId: Schema.String,
    data: Schema.optional(Schema.Unknown),
  }),
  Schema.Struct({
    code: Schema.Literal('harness_config_invalid'),
    status: Schema.Literal(409),
    message: Schema.String,
    requestId: Schema.String,
    data: Schema.optional(Schema.Unknown),
  }),
  Schema.Struct({
    code: Schema.Literal('control_plane_not_ready'),
    status: Schema.Literal(503),
    message: Schema.String,
    requestId: Schema.String,
    data: Schema.optional(Schema.Unknown),
  }),
]);

export const configEndpoints = {
  patch: {
    id: 'config.patch',
    method: 'PATCH',
    path: '/config',
    body: patchConfigInputSchema,
    output: patchConfigOutputSchema,
    errors: patchConfigErrorSchema,
  },
} as const satisfies {
  readonly patch: ApiEndpoint<
    typeof patchConfigInputSchema,
    typeof patchConfigOutputSchema,
    typeof patchConfigErrorSchema
  >;
};

export type ConfigPatchInvalidError = typeof configPatchInvalidErrorSchema.Type;
export type PatchConfigError = typeof patchConfigErrorSchema.Type;
