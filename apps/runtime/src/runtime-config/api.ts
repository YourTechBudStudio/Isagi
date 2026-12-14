import { Effect } from 'effect';
import type { FastifyInstance } from 'fastify';

import { apiEndpoints, type ClientSettingsOutput } from '@isagi/shared/contracts';

import { registerApiEndpoint, type RouteRuntime } from '../platform/http/index.js';
import type { RuntimeConfigShape } from './policy.js';
import { RuntimeConfig } from './service.js';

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

/** The runtime-config module's routes: client settings. It has no module layer; `RuntimeConfig` is a platform service. */
export function registerRuntimeConfigRoutes(
  fastify: FastifyInstance,
  runtime: RouteRuntime<RuntimeConfig>,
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
}
