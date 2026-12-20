import { Effect } from 'effect';
import type { FastifyInstance } from 'fastify';

import {
  apiEndpoints,
  type AgentHarness,
  type ClientSettingsOutput,
} from '@isagi/shared/contracts';

import type { ControlPlaneNotReady, HarnessControlPlane } from '../harnesses/index.js';
import type { InternalEvents } from '../platform/events/index.js';
import { registerApiEndpoint, type Rejection, type RouteRuntime } from '../platform/http/index.js';
import type { RuntimeConfigShape } from './policy.js';
import { applyConfigPatch, type ConfigPatchInvalid } from './reconcile.js';
import {
  RuntimeConfig,
  type RuntimeConfigConflict,
  type RuntimeConfigError,
  type RuntimeHarnessConfigInvalid,
} from './service.js';

type PatchConfigEndpoint = typeof apiEndpoints.config.patch;

function projectClientSettings(config: RuntimeConfigShape): ClientSettingsOutput {
  return {
    terminal: {
      scrollbackLines: config.terminal.scrollbackLines,
      cache: {
        idleTtlMinutes: config.terminal.cache.idleTtlMinutes,
        maxHiddenSessions: config.terminal.cache.maxHiddenSessions,
        maxEstimatedBufferMiB: config.terminal.cache.maxEstimatedBufferMiB,
      },
    },
    appearance: { theme: config.appearance.theme },
    chat: { verbosity: config.chat.verbosity },
  };
}

export interface RegisterRuntimeConfigRoutesOptions {
  readonly supportsSdk?: (harness: AgentHarness) => boolean;
}

/** The runtime-config module's routes: client settings and unified config patch. */
export function registerRuntimeConfigRoutes(
  fastify: FastifyInstance,
  runtime: RouteRuntime<RuntimeConfig | HarnessControlPlane | InternalEvents>,
  options?: RegisterRuntimeConfigRoutesOptions,
) {
  registerApiEndpoint(fastify, runtime, apiEndpoints.clientSettings.get, () =>
    RuntimeConfig.use((runtimeConfig) => runtimeConfig.get).pipe(Effect.map(projectClientSettings)),
  );

  registerApiEndpoint(fastify, runtime, apiEndpoints.clientSettings.update, (request) => {
    if (request.body.appearance === undefined && request.body.chat === undefined) {
      return request.reject({
        code: 'client_settings_invalid',
        status: 400,
        message: 'Provide at least one setting to update (appearance or chat).',
      });
    }
    return RuntimeConfig.use((runtimeConfig) =>
      runtimeConfig.updateClientSettings({
        appearance: request.body.appearance,
        chat: request.body.chat,
      }),
    ).pipe(
      Effect.map(projectClientSettings),
      Effect.catchTag('RuntimeConfigError', (error) =>
        request.reject(
          error.failure.reason === 'schema_invalid'
            ? {
                code: 'client_settings_invalid',
                status: 400,
                message: error.message,
              }
            : {
                code: 'runtime_config_write_failed',
                status: 500,
                message: error.message,
              },
        ),
      ),
    );
  });

  registerApiEndpoint(fastify, runtime, apiEndpoints.config.patch, (request) =>
    applyConfigPatch(request.body, options).pipe(
      Effect.catchTags({
        ConfigPatchInvalid: (error) => request.reject(patchConfigRejection(error)),
        RuntimeConfigConflict: (error) => request.reject(patchConfigRejection(error)),
        RuntimeHarnessConfigInvalid: (error) => request.reject(patchConfigRejection(error)),
        ControlPlaneNotReady: (error) => request.reject(patchConfigRejection(error)),
        RuntimeConfigError: (error) => request.reject(patchConfigRejection(error)),
      }),
    ),
  );
}

function patchConfigRejection(
  error:
    | ConfigPatchInvalid
    | RuntimeConfigConflict
    | RuntimeHarnessConfigInvalid
    | ControlPlaneNotReady
    | RuntimeConfigError,
): Rejection<PatchConfigEndpoint> {
  switch (error._tag) {
    case 'ConfigPatchInvalid':
      return {
        code: 'config_patch_invalid',
        status: 400,
        message: error.message,
        ...(error.data === undefined ? {} : { data: error.data }),
      };
    case 'RuntimeConfigConflict':
      return {
        code: 'harness_policy_conflict',
        status: 409,
        message: 'Harness policy changed before this mutation could be applied.',
        data: {
          expectedPolicyRevision: error.expectedRevision,
          actualPolicyRevision: error.actualRevision,
        },
      };
    case 'RuntimeHarnessConfigInvalid':
      return {
        code: 'harness_config_invalid',
        status: 409,
        message: 'Harness configuration is invalid and was left untouched.',
        data: { diagnostic: error.diagnostic },
      };
    case 'ControlPlaneNotReady':
      return {
        code: 'control_plane_not_ready',
        status: 503,
        message: 'The harness control plane is not ready to reconcile policy.',
        data: { reason: error.reason },
      };
    case 'RuntimeConfigError':
      return { code: 'api_unhandled_error', status: 500, message: error.message };
  }
}
