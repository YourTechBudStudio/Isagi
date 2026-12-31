import { toolsApiErrorSchema } from '../api/errors.js';
import type { ApiEndpoint } from '../api/types.js';
import { toolRouteParamsSchema, toolStateSchema } from './types.js';

export const toolsEndpoints = {
  /**
   * Re-enters provisioning for one tool and returns its settled state. Rejects
   * with `400 tool_rejected` (`tool_provisioning_busy`) if that tool already has
   * an attempt running.
   */
  retry: {
    id: 'tools.retry',
    method: 'POST',
    path: '/tools/:toolId/retry',
    params: toolRouteParamsSchema,
    output: toolStateSchema,
    errors: toolsApiErrorSchema,
  },
} as const satisfies {
  readonly retry: ApiEndpoint<
    undefined,
    typeof toolStateSchema,
    typeof toolsApiErrorSchema,
    typeof toolRouteParamsSchema
  >;
};
