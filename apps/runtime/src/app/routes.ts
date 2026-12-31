import type { FastifyInstance } from 'fastify';

import { registerAccessRoutes, type Access } from '../access/index.js';
import {
  registerBrowserRoutes,
  registerCdpProxy,
  registerDevToolsProxy,
} from '../browser/index.js';
import { registerCommandsRoutes } from '../commands/index.js';
import { registerFluidcastRoutes, registerGuiRoutes } from '../controllers/index.js';
import { registerEditorRoutes } from '../editor/index.js';
import { registerEnvironmentRoutes } from '../environment/index.js';
import { registerHarnessesRoutes } from '../harnesses/index.js';
import type { RouteRuntime } from '../platform/http/index.js';
import { registerQuotasRoutes } from '../quotas/index.js';
// Imported directly from `runtime-config/api.js` rather than `runtime-config/index.js` because
// `api.ts` composes `HarnessControlPlane` (which depends on `runtime-config/index.js`).
import { registerRuntimeConfigRoutes } from '../runtime-config/api.js';
import { registerRuntimeEventsRoutes } from '../runtime-events/index.js';
import { registerToolsRoutes } from '../tools/index.js';
import { registerWorkflowsRoutes } from '../workflows/index.js';
import { registerWorkspaceRoutes } from '../workspace/index.js';
import { registerHealthRoutes } from './health.js';
import type { RuntimeServices } from './layer.js';

/**
 * Every runtime route: the runtime's own health route, the auth routes, then each module's routes. Each registrar takes the narrower
 * `RouteRuntime` its module needs; the server's runtime provides every service, so it fits all of them.
 */
export function registerRuntimeRoutes(
  fastify: FastifyInstance,
  runtime: RouteRuntime<RuntimeServices>,
  access: Access['Service'],
) {
  registerHealthRoutes(fastify, runtime);
  registerAccessRoutes(fastify, runtime, access);
  registerEnvironmentRoutes(fastify, runtime);
  registerRuntimeConfigRoutes(fastify, runtime);
  registerHarnessesRoutes(fastify, runtime);
  registerCommandsRoutes(fastify, runtime);
  registerWorkspaceRoutes(fastify, runtime);
  registerRuntimeEventsRoutes(fastify, runtime);
  registerToolsRoutes(fastify, runtime);
  registerEditorRoutes(fastify, runtime);
  registerBrowserRoutes(fastify, runtime);
  registerDevToolsProxy(fastify, runtime);
  registerCdpProxy(fastify, runtime);
  registerWorkflowsRoutes(fastify, runtime);
  registerFluidcastRoutes(fastify, runtime);
  registerGuiRoutes(fastify, runtime);
  registerQuotasRoutes(fastify, runtime);
}
