import { Effect } from 'effect';
import type { FastifyInstance } from 'fastify';

import { apiEndpoints } from '@isagi/shared/contracts';

import { registerApiEndpoint, type RouteRuntime } from '../platform/http/index.js';
import { ToolProvisioning } from './service.js';

export function registerToolsRoutes(
  fastify: FastifyInstance,
  runtime: RouteRuntime<ToolProvisioning>,
) {
  registerApiEndpoint(fastify, runtime, apiEndpoints.tools.retry, (request) =>
    ToolProvisioning.use((provisioning) => provisioning.retry(request.params.toolId)).pipe(
      Effect.catchTag('ToolProvisioningBusy', () =>
        request.reject({
          code: 'tool_rejected',
          status: 400,
          message: 'Tool provisioning is already running.',
          data: { reason: 'tool_provisioning_busy' },
        }),
      ),
    ),
  );
}
