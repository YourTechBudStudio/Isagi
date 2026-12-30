import { Effect } from 'effect';
import type { FastifyInstance } from 'fastify';

import { apiEndpoints } from '@isagi/shared/contracts';

import { registerApiEndpoint, type Rejection, type RouteRuntime } from '../platform/http/index.js';
import {
  BrowserHostSetupRequired,
  BrowserLaunchFailed,
  BrowserRejected,
  BrowserUnavailable,
  type BrowserDomainError,
} from './errors.js';
import { BrowserService } from './session/service.js';

type BrowserTargetRejection = Rejection<typeof apiEndpoints.browser.navigate>;

export function mapBrowserRejectedError(error: BrowserRejected) {
  return {
    code: 'browser_rejected' as const,
    status: 400 as const,
    message: error.message,
    data: {
      reason: error.reason,
      ...(error.targetId === undefined ? {} : { targetId: error.targetId }),
      ...(error.diagnostic === undefined ? {} : { diagnostic: error.diagnostic }),
    },
  };
}

export function mapBrowserDomainError(error: BrowserDomainError): BrowserTargetRejection {
  if (error instanceof BrowserRejected) {
    return mapBrowserRejectedError(error);
  }
  if (error instanceof BrowserUnavailable) {
    return {
      code: 'browser_rejected',
      status: 400,
      message: 'Chromium is not ready yet.',
      data: {
        reason: 'browser_unavailable',
        ...(error.diagnostic === null ? {} : { diagnostic: error.diagnostic }),
      },
    };
  }
  if (error instanceof BrowserLaunchFailed) {
    return {
      code: 'browser_launch_failed',
      status: error.status ?? 503,
      message: 'Could not start or reach Chromium.',
      data: {
        reason: error.reason,
        diagnostic: error.diagnostic,
      },
    };
  }
  if (error instanceof BrowserHostSetupRequired) {
    return {
      code: 'browser_host_setup_required',
      status: 503,
      message: 'Host setup is required before Chromium can run.',
      data: {
        reason: error.reason,
        missingLibraries: [...error.missingLibraries],
        diagnostic: error.diagnostic,
      },
    };
  }
  const exhaustive: never = error;
  return exhaustive;
}

/**
 * Registers the browser-target routes owned by `BrowserService`.
 * `POST /api/v1/browser/open` is registered in `environment/surfaces/api.ts` because
 * `SurfaceService` owns placement and `browser/` never imports `environment/`.
 */
export function registerBrowserRoutes(
  fastify: FastifyInstance,
  runtime: RouteRuntime<BrowserService>,
): void {
  registerApiEndpoint(fastify, runtime, apiEndpoints.browser.navigate, (request) =>
    BrowserService.use((s) => s.navigate(request.params.targetId, request.body.url)).pipe(
      Effect.catchTags({
        BrowserRejected: (e) => request.reject(mapBrowserDomainError(e)),
        BrowserUnavailable: (e) => request.reject(mapBrowserDomainError(e)),
        BrowserLaunchFailed: (e) => request.reject(mapBrowserDomainError(e)),
        BrowserHostSetupRequired: (e) => request.reject(mapBrowserDomainError(e)),
      }),
    ),
  );

  registerApiEndpoint(fastify, runtime, apiEndpoints.browser.goBack, (request) =>
    BrowserService.use((s) => s.goBack(request.params.targetId)).pipe(
      Effect.catchTag('BrowserRejected', (e) => request.reject(mapBrowserDomainError(e))),
    ),
  );

  registerApiEndpoint(fastify, runtime, apiEndpoints.browser.goForward, (request) =>
    BrowserService.use((s) => s.goForward(request.params.targetId)).pipe(
      Effect.catchTag('BrowserRejected', (e) => request.reject(mapBrowserDomainError(e))),
    ),
  );

  registerApiEndpoint(fastify, runtime, apiEndpoints.browser.reload, (request) =>
    BrowserService.use((s) => s.reload(request.params.targetId, request.body.hard)).pipe(
      Effect.catchTag('BrowserRejected', (e) => request.reject(mapBrowserDomainError(e))),
    ),
  );

  registerApiEndpoint(fastify, runtime, apiEndpoints.browser.restartTarget, (request) =>
    BrowserService.use((s) => s.restartTarget(request.params.targetId)).pipe(
      Effect.catchTags({
        BrowserRejected: (e) => request.reject(mapBrowserDomainError(e)),
        BrowserUnavailable: (e) => request.reject(mapBrowserDomainError(e)),
        BrowserLaunchFailed: (e) => request.reject(mapBrowserDomainError(e)),
        BrowserHostSetupRequired: (e) => request.reject(mapBrowserDomainError(e)),
      }),
    ),
  );
}
