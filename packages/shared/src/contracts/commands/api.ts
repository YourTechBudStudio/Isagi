import { worktreeCommandsApiErrorSchema } from '../api/errors.js';
import type { ApiEndpoint } from '../api/types.js';
import {
  commandLogStreamOutputMessageSchema,
  commandActionOutputSchema,
  commandLogMetadataOutputSchema,
  commandLogsOutputSchema,
  deleteCommandOutputSchema,
  worktreeCommandActionInputSchema,
  worktreeCommandSpawnInputSchema,
  worktreeCommandStopInputSchema,
  worktreeCommandLogsQuerySchema,
  worktreeCommandQuerySchema,
  worktreeCommandsOutputSchema,
  worktreeCommandsRouteParamsSchema,
} from './types.js';

export const commandLogStreamWebSocketEndpoint = {
  id: 'commands.logStream',
  path: '/worktrees/:worktreeId/commands/log-stream',
  params: worktreeCommandsRouteParamsSchema,
  query: worktreeCommandQuerySchema,
  serverMessages: commandLogStreamOutputMessageSchema,
} as const;

export const commandsEndpoints = {
  listForWorktree: {
    id: 'commands.listForWorktree',
    method: 'GET',
    path: '/worktrees/:worktreeId/commands',
    params: worktreeCommandsRouteParamsSchema,
    output: worktreeCommandsOutputSchema,
    errors: worktreeCommandsApiErrorSchema,
  },
  logMetadata: {
    id: 'commands.logMetadata',
    method: 'GET',
    path: '/worktrees/:worktreeId/commands/log-metadata',
    params: worktreeCommandsRouteParamsSchema,
    query: worktreeCommandQuerySchema,
    output: commandLogMetadataOutputSchema,
    errors: worktreeCommandsApiErrorSchema,
  },
  logs: {
    id: 'commands.logs',
    method: 'GET',
    path: '/worktrees/:worktreeId/commands/logs',
    params: worktreeCommandsRouteParamsSchema,
    query: worktreeCommandLogsQuerySchema,
    output: commandLogsOutputSchema,
    errors: worktreeCommandsApiErrorSchema,
  },
  run: {
    id: 'commands.run',
    method: 'POST',
    path: '/worktrees/:worktreeId/commands/run',
    params: worktreeCommandsRouteParamsSchema,
    body: worktreeCommandActionInputSchema,
    output: commandActionOutputSchema,
    errors: worktreeCommandsApiErrorSchema,
  },
  spawn: {
    id: 'commands.spawn',
    method: 'POST',
    path: '/worktrees/:worktreeId/commands/spawn',
    params: worktreeCommandsRouteParamsSchema,
    body: worktreeCommandSpawnInputSchema,
    output: commandActionOutputSchema,
    errors: worktreeCommandsApiErrorSchema,
  },
  stop: {
    id: 'commands.stop',
    method: 'POST',
    path: '/worktrees/:worktreeId/commands/stop',
    params: worktreeCommandsRouteParamsSchema,
    body: worktreeCommandStopInputSchema,
    output: commandActionOutputSchema,
    errors: worktreeCommandsApiErrorSchema,
  },
  restart: {
    id: 'commands.restart',
    method: 'POST',
    path: '/worktrees/:worktreeId/commands/restart',
    params: worktreeCommandsRouteParamsSchema,
    body: worktreeCommandStopInputSchema,
    output: commandActionOutputSchema,
    errors: worktreeCommandsApiErrorSchema,
  },
  /** Forgets a spawned (temporary) command that is not running, with its run history. */
  delete: {
    id: 'commands.delete',
    method: 'POST',
    path: '/worktrees/:worktreeId/commands/delete',
    params: worktreeCommandsRouteParamsSchema,
    body: worktreeCommandActionInputSchema,
    output: deleteCommandOutputSchema,
    errors: worktreeCommandsApiErrorSchema,
  },
} as const satisfies {
  readonly listForWorktree: ApiEndpoint<
    undefined,
    typeof worktreeCommandsOutputSchema,
    typeof worktreeCommandsApiErrorSchema,
    typeof worktreeCommandsRouteParamsSchema
  >;
  readonly logMetadata: ApiEndpoint<
    undefined,
    typeof commandLogMetadataOutputSchema,
    typeof worktreeCommandsApiErrorSchema,
    typeof worktreeCommandsRouteParamsSchema,
    typeof worktreeCommandQuerySchema
  >;
  readonly logs: ApiEndpoint<
    undefined,
    typeof commandLogsOutputSchema,
    typeof worktreeCommandsApiErrorSchema,
    typeof worktreeCommandsRouteParamsSchema,
    typeof worktreeCommandLogsQuerySchema
  >;
  readonly run: ApiEndpoint<
    typeof worktreeCommandActionInputSchema,
    typeof commandActionOutputSchema,
    typeof worktreeCommandsApiErrorSchema,
    typeof worktreeCommandsRouteParamsSchema
  >;
  readonly spawn: ApiEndpoint<
    typeof worktreeCommandSpawnInputSchema,
    typeof commandActionOutputSchema,
    typeof worktreeCommandsApiErrorSchema,
    typeof worktreeCommandsRouteParamsSchema
  >;
  readonly stop: ApiEndpoint<
    typeof worktreeCommandStopInputSchema,
    typeof commandActionOutputSchema,
    typeof worktreeCommandsApiErrorSchema,
    typeof worktreeCommandsRouteParamsSchema
  >;
  readonly restart: ApiEndpoint<
    typeof worktreeCommandStopInputSchema,
    typeof commandActionOutputSchema,
    typeof worktreeCommandsApiErrorSchema,
    typeof worktreeCommandsRouteParamsSchema
  >;
  readonly delete: ApiEndpoint<
    typeof worktreeCommandActionInputSchema,
    typeof deleteCommandOutputSchema,
    typeof worktreeCommandsApiErrorSchema,
    typeof worktreeCommandsRouteParamsSchema
  >;
};
