import type { FastifyInstance } from 'fastify';

import { apiEndpoints } from '@isagi/shared/contracts';

import { registerApiEndpoint, type RouteRuntime } from '../platform/http/index.js';
import { QuotaService } from './service.js';

export function registerQuotasRoutes(
  fastify: FastifyInstance,
  runtime: RouteRuntime<QuotaService>,
) {
  registerApiEndpoint(fastify, runtime, apiEndpoints.quotas.get, () =>
    QuotaService.use((quotas) => quotas.getSnapshot),
  );

  registerApiEndpoint(fastify, runtime, apiEndpoints.quotas.refresh, (request) =>
    QuotaService.use((quotas) => quotas.refresh(request.body.harness)),
  );
}
