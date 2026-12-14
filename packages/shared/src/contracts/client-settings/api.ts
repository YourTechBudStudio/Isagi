import { Schema } from 'effect';

import { apiInfrastructureErrorSchema } from '../api/responses.js';
import type { ApiEndpoint } from '../api/types.js';
import { clientSettingsOutputSchema, updateClientSettingsInputSchema } from './types.js';

const errorEnvelopeFields = { message: Schema.String, requestId: Schema.String } as const;

export const clientSettingsInvalidErrorSchema = Schema.Struct({
  code: Schema.Literal('client_settings_invalid'),
  status: Schema.Literal(400),
  ...errorEnvelopeFields,
});

export const runtimeConfigWriteFailedErrorSchema = Schema.Struct({
  code: Schema.Literal('runtime_config_write_failed'),
  status: Schema.Literal(500),
  ...errorEnvelopeFields,
});

export const updateClientSettingsApiErrorSchema = Schema.Union([
  apiInfrastructureErrorSchema,
  clientSettingsInvalidErrorSchema,
  runtimeConfigWriteFailedErrorSchema,
]);

export const clientSettingsEndpoints = {
  get: {
    id: 'clientSettings.get',
    method: 'GET',
    path: '/client-settings',
    output: clientSettingsOutputSchema,
    errors: apiInfrastructureErrorSchema,
  },
  update: {
    id: 'clientSettings.update',
    method: 'PATCH',
    path: '/client-settings',
    body: updateClientSettingsInputSchema,
    output: clientSettingsOutputSchema,
    errors: updateClientSettingsApiErrorSchema,
  },
} as const satisfies {
  readonly get: ApiEndpoint<
    undefined,
    typeof clientSettingsOutputSchema,
    typeof apiInfrastructureErrorSchema
  >;
  readonly update: ApiEndpoint<
    typeof updateClientSettingsInputSchema,
    typeof clientSettingsOutputSchema,
    typeof updateClientSettingsApiErrorSchema
  >;
};

export type ClientSettingsInvalidError = typeof clientSettingsInvalidErrorSchema.Type;
export type RuntimeConfigWriteFailedError = typeof runtimeConfigWriteFailedErrorSchema.Type;
export type UpdateClientSettingsApiError = typeof updateClientSettingsApiErrorSchema.Type;
