import type { Layer } from 'effect';
import type { FastifyInstance } from 'fastify';

import { apiEndpoints } from '@isagi/shared/contracts';

import { registerApiEndpoint, type RouteRuntime } from '../platform/http/index.js';
import { HarnessControlPlane } from './control-plane/service.js';
import type { HarnessesLayer } from './layer.js';

/** The harnesses module's routes: the harness control plane. */
export function registerHarnessesRoutes(
  fastify: FastifyInstance,
  runtime: RouteRuntime<Layer.Success<typeof HarnessesLayer>>,
) {
  // The snapshot is a projection of state the control plane already holds; reading it cannot fail.
  registerApiEndpoint(fastify, runtime, apiEndpoints.controlPlane.get, () =>
    HarnessControlPlane.use((controlPlane) => controlPlane.snapshot),
  );
  // Refresh is an explicit operational lifecycle: a changed trusted Docs target projection also
  // reconciles global isagi-docs integrations before this mutation completes.
  registerApiEndpoint(fastify, runtime, apiEndpoints.controlPlane.refreshInventory, () =>
    HarnessControlPlane.use((controlPlane) => controlPlane.refreshInventory),
  );
}
