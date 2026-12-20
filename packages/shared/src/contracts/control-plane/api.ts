import { apiInfrastructureErrorSchema } from '../api/responses.js';
import type { ApiEndpoint } from '../api/types.js';
import { controlPlaneSnapshotSchema, refreshInventoryOutputSchema } from './types.js';

export const controlPlaneErrorSchema = apiInfrastructureErrorSchema;
export const controlPlaneEndpoints = {
  get: {
    id: 'controlPlane.get',
    method: 'GET',
    path: '/control-plane',
    output: controlPlaneSnapshotSchema,
    errors: controlPlaneErrorSchema,
  },
  refreshInventory: {
    id: 'controlPlane.refreshInventory',
    method: 'POST',
    path: '/control-plane/inventory/refresh',
    output: refreshInventoryOutputSchema,
    errors: controlPlaneErrorSchema,
  },
} as const satisfies Record<string, ApiEndpoint<any, any, any>>;
