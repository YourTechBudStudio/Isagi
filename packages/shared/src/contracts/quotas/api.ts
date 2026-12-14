import { apiInfrastructureErrorSchema } from '../api/responses.js';
import type { ApiEndpoint } from '../api/types.js';
import { quotasSnapshotOutputSchema, refreshQuotasInputSchema } from './types.js';

export const quotasEndpoints = {
  get: {
    id: 'quotas.get',
    method: 'GET',
    path: '/quotas',
    output: quotasSnapshotOutputSchema,
    errors: apiInfrastructureErrorSchema,
  },
  refresh: {
    id: 'quotas.refresh',
    method: 'POST',
    path: '/quotas/refresh',
    body: refreshQuotasInputSchema,
    output: quotasSnapshotOutputSchema,
    errors: apiInfrastructureErrorSchema,
  },
} as const satisfies {
  readonly get: ApiEndpoint<
    undefined,
    typeof quotasSnapshotOutputSchema,
    typeof apiInfrastructureErrorSchema
  >;
  readonly refresh: ApiEndpoint<
    typeof refreshQuotasInputSchema,
    typeof quotasSnapshotOutputSchema,
    typeof apiInfrastructureErrorSchema
  >;
};
