import assert from 'node:assert/strict';
import test from 'node:test';

import { Effect } from 'effect';

import { type WorktreeCommandsOutput } from '@isagi/shared/contracts';

import { DatabaseError } from '../../platform/persistence/index.js';
import { CommandError } from '../errors.js';
import { commandService, idleAction, idleLogMetadata, withCommandsApi } from './test-support.js';

test('command route returns configured command reads through the contract path', async () => {
  await withCommandsApi(
    {
      listForWorktree: (worktreeId) =>
        Effect.succeed({
          status: 'configured',
          worktreeId,
          commands: [
            {
              name: 'dev',
              status: 'running',
              ports: [
                {
                  port: 5173,
                  envVar: null,
                  urls: [{ label: 'app', path: '/', url: 'http://localhost:5173/' }],
                },
              ],
            },
          ],
          temporaryCommands: [],
          removedCommands: [],
        }),
      readLogMetadata: () => Effect.succeed(idleLogMetadata),
      readLogs: () => Effect.succeed({ ...idleLogMetadata, lines: [], truncated: false }),
      run: () => Effect.succeed(idleAction),
      spawn: () => Effect.succeed(idleAction),
      stop: () => Effect.succeed(idleAction),
      restart: () => Effect.succeed(idleAction),
      delete: () => Effect.die('unused'),
      runPostCreateLifecycle: () => Effect.void,
      cleanupBeforeWorktreeDelete: () => Effect.void,
      cleanupBeforeWorktreePrune: () => Effect.void,
    },
    async (fastify) => {
      const response = await fastify.inject({
        method: 'GET',
        url: '/api/v1/worktrees/10/commands',
      });
      const payload = response.json() as { data?: WorktreeCommandsOutput };

      assert.equal(response.statusCode, 200);
      assert.deepEqual(payload.data, {
        status: 'configured',
        worktreeId: 10,
        commands: [
          {
            name: 'dev',
            status: 'running',
            ports: [
              {
                port: 5173,
                envVar: null,
                urls: [{ label: 'app', path: '/', url: 'http://localhost:5173/' }],
              },
            ],
          },
        ],
        temporaryCommands: [],
        removedCommands: [],
      });
    },
  );
});

test('command route returns command log metadata through the contract path', async () => {
  await withCommandsApi(
    {
      listForWorktree: (worktreeId) =>
        Effect.succeed({
          status: 'configured',
          worktreeId,
          commands: [{ name: 'dev', status: 'failed', ports: [] }],
          temporaryCommands: [],
          removedCommands: [],
        }),
      readLogMetadata: () =>
        Effect.succeed({
          worktreeId: 10,
          commandName: 'dev',
          status: 'failed',
          latestRun: {
            id: 1,
            startedAt: '2026-06-19T00:00:00.000Z',
            completedAt: '2026-06-19T00:00:01.000Z',
            status: 'failed',
            ptyProcessId: null,
            hasPtyProcess: false,
            diagnostic: {
              reason: 'missing_cwd',
              detail: 'missing-dir',
            },
          },
        }),
      readLogs: () => Effect.succeed({ ...idleLogMetadata, lines: [], truncated: false }),
      run: () => Effect.succeed(idleAction),
      spawn: () => Effect.succeed(idleAction),
      stop: () => Effect.succeed(idleAction),
      restart: () => Effect.succeed(idleAction),
      delete: () => Effect.die('unused'),
      runPostCreateLifecycle: () => Effect.void,
      cleanupBeforeWorktreeDelete: () => Effect.void,
      cleanupBeforeWorktreePrune: () => Effect.void,
    },
    async (fastify) => {
      const response = await fastify.inject({
        method: 'GET',
        url: '/api/v1/worktrees/10/commands/log-metadata?commandName=dev',
      });
      const payload = response.json() as {
        data?: { readonly latestRun?: { readonly diagnostic?: { readonly reason?: string } } };
      };

      assert.equal(response.statusCode, 200);
      assert.equal(payload.data?.latestRun?.diagnostic?.reason, 'missing_cwd');
    },
  );
});

test('command route maps missing worktree to command rejection envelope', async () => {
  await withCommandsApi(
    {
      listForWorktree: (worktreeId) =>
        Effect.fail(
          new CommandError({
            code: 'worktree_not_found',
            message: `Worktree ${worktreeId} was not found.`,
            worktreeId,
          }),
        ),
      readLogMetadata: () => Effect.succeed(idleLogMetadata),
      readLogs: () => Effect.succeed({ ...idleLogMetadata, lines: [], truncated: false }),
      run: () => Effect.succeed(idleAction),
      spawn: () => Effect.succeed(idleAction),
      stop: () => Effect.succeed(idleAction),
      restart: () => Effect.succeed(idleAction),
      delete: () => Effect.die('unused'),
      runPostCreateLifecycle: () => Effect.void,
      cleanupBeforeWorktreeDelete: () => Effect.void,
      cleanupBeforeWorktreePrune: () => Effect.void,
    },
    async (fastify) => {
      const response = await fastify.inject({
        method: 'GET',
        url: '/api/v1/worktrees/10/commands',
      });
      const payload = response.json() as {
        error?: { readonly code?: string; readonly data?: unknown; readonly requestId?: unknown };
      };

      assert.equal(response.statusCode, 400);
      assert.equal(payload.error?.code, 'worktree_commands_rejected');
      assert.equal(typeof payload.error?.requestId, 'string');
      assert.deepEqual(payload.error?.data, {
        reason: 'worktree_not_found',
        worktreeId: 10,
      });
    },
  );
});

test('command route maps a failed termination to a degraded-runtime 500 envelope', async () => {
  await withCommandsApi(
    {
      listForWorktree: (worktreeId) =>
        Effect.succeed({
          status: 'configured',
          worktreeId,
          commands: [],
          temporaryCommands: [],
          removedCommands: [],
        }),
      readLogMetadata: () => Effect.succeed(idleLogMetadata),
      readLogs: () => Effect.succeed({ ...idleLogMetadata, lines: [], truncated: false }),
      run: () => Effect.succeed(idleAction),
      spawn: () => Effect.succeed(idleAction),
      stop: (input) =>
        Effect.fail(
          new CommandError({
            code: 'command_action_failed',
            message: `Could not stop command ${input.commandName}.`,
            worktreeId: input.worktreeId,
            commandName: input.commandName,
          }),
        ),
      restart: () => Effect.succeed(idleAction),
      delete: () => Effect.die('unused'),
      runPostCreateLifecycle: () => Effect.void,
      cleanupBeforeWorktreeDelete: () => Effect.void,
      cleanupBeforeWorktreePrune: () => Effect.void,
    },
    async (fastify) => {
      const response = await fastify.inject({
        method: 'POST',
        url: '/api/v1/worktrees/10/commands/stop',
        payload: { commandName: 'dev' },
      });
      const payload = response.json() as {
        error?: { readonly code?: string; readonly status?: number; readonly data?: unknown };
      };

      assert.equal(response.statusCode, 500);
      assert.equal(payload.error?.code, 'worktree_commands_rejected');
      assert.equal(payload.error?.status, 500);
      assert.deepEqual(payload.error?.data, {
        reason: 'command_action_failed',
        worktreeId: 10,
        commandName: 'dev',
      });
    },
  );
});

test('command routes carry a suspended command through the unchanged contract shapes', async () => {
  await withCommandsApi(
    {
      listForWorktree: (worktreeId) =>
        Effect.succeed({
          status: 'configured',
          worktreeId,
          commands: [{ name: 'dev', status: 'suspended', ports: [] }],
          temporaryCommands: [],
          // A removed command can hold resume intent too, and stays visible.
          removedCommands: [{ name: 'old dev', status: 'suspended', ports: [] }],
        }),
      readLogMetadata: () => Effect.succeed({ ...idleLogMetadata, status: 'suspended' as const }),
      readLogs: () => Effect.succeed({ ...idleLogMetadata, lines: [], truncated: false }),
      run: () => Effect.succeed(idleAction),
      spawn: () => Effect.succeed(idleAction),
      stop: () =>
        Effect.succeed({
          worktreeId: 10,
          commandName: 'dev',
          summary: { name: 'dev', status: 'suspended' as const, ports: [] },
        }),
      restart: () => Effect.succeed(idleAction),
      delete: () => Effect.die('unused'),
      runPostCreateLifecycle: () => Effect.void,
      cleanupBeforeWorktreeDelete: () => Effect.void,
      cleanupBeforeWorktreePrune: () => Effect.void,
    },
    async (fastify) => {
      const read = await fastify.inject({ method: 'GET', url: '/api/v1/worktrees/10/commands' });
      const readPayload = read.json() as { data?: WorktreeCommandsOutput };
      assert.equal(read.statusCode, 200);
      assert.deepEqual(readPayload.data, {
        status: 'configured',
        worktreeId: 10,
        commands: [{ name: 'dev', status: 'suspended', ports: [] }],
        temporaryCommands: [],
        removedCommands: [{ name: 'old dev', status: 'suspended', ports: [] }],
      });

      const metadata = await fastify.inject({
        method: 'GET',
        url: '/api/v1/worktrees/10/commands/log-metadata?commandName=dev',
      });
      assert.equal(metadata.statusCode, 200);
      assert.equal((metadata.json() as { data?: { status?: string } }).data?.status, 'suspended');

      const stopped = await fastify.inject({
        method: 'POST',
        url: '/api/v1/worktrees/10/commands/stop',
        payload: { commandName: 'dev' },
      });
      assert.equal(stopped.statusCode, 200);
      assert.equal(
        (stopped.json() as { data?: { summary?: { status?: string } } }).data?.summary?.status,
        'suspended',
      );
    },
  );
});

test('command route reports a failed diagnostic repair as a database failure', async () => {
  // The double-fault path: the stop could not be performed *and* its diagnostic
  // could not be recorded. The database failure is what reaches the client, so
  // the route must classify it as one rather than as a rejected command action.
  await withCommandsApi(
    {
      listForWorktree: (worktreeId) =>
        Effect.succeed({
          status: 'configured',
          worktreeId,
          commands: [],
          temporaryCommands: [],
          removedCommands: [],
        }),
      readLogMetadata: () => Effect.succeed(idleLogMetadata),
      readLogs: () => Effect.succeed({ ...idleLogMetadata, lines: [], truncated: false }),
      run: () => Effect.succeed(idleAction),
      spawn: () => Effect.succeed(idleAction),
      stop: () =>
        Effect.fail(
          new DatabaseError({
            operation: 'readopt_worktree_command_incarnation',
            cause: new Error('transaction failed'),
          }),
        ),
      restart: () => Effect.succeed(idleAction),
      delete: () => Effect.die('unused'),
      runPostCreateLifecycle: () => Effect.void,
      cleanupBeforeWorktreeDelete: () => Effect.void,
      cleanupBeforeWorktreePrune: () => Effect.void,
    },
    async (fastify) => {
      const response = await fastify.inject({
        method: 'POST',
        url: '/api/v1/worktrees/10/commands/stop',
        payload: { commandName: 'dev' },
      });
      const payload = response.json() as {
        error?: {
          readonly code?: string;
          readonly status?: number;
          readonly data?: { readonly operation?: string };
        };
      };

      assert.equal(response.statusCode, 500);
      assert.equal(payload.error?.code, 'runtime_database_failed');
      assert.equal(payload.error?.data?.operation, 'readopt_worktree_command_incarnation');
    },
  );
});

test('command logs route forwards numeric commandName and tail and rejects out-of-range tail', async () => {
  const seen: { worktreeId: number; commandName: string; tail?: number | undefined }[] = [];
  await withCommandsApi(
    commandService({
      readLogs: (input) => {
        seen.push(input);
        return Effect.succeed({
          worktreeId: input.worktreeId,
          commandName: input.commandName,
          status: 'running',
          latestRun: {
            id: 2,
            startedAt: '2026-06-19T00:00:00.000Z',
            completedAt: null,
            status: 'running',
            ptyProcessId: 99,
            hasPtyProcess: true,
            diagnostic: null,
          },
          lines: ['\u001b[32mready\u001b[0m'],
          truncated: false,
        });
      },
    }),
    async (fastify) => {
      const ok = await fastify.inject({
        method: 'GET',
        url: '/api/v1/worktrees/10/commands/logs?commandName=8080&tail=50',
      });
      assert.equal(ok.statusCode, 200);
      assert.deepEqual(seen, [{ worktreeId: 10, commandName: '8080', tail: 50 }]);
      assert.deepEqual((ok.json() as { data?: { lines?: string[] } }).data?.lines, [
        '\u001b[32mready\u001b[0m',
      ]);

      for (const badTail of ['0', '2001']) {
        const bad = await fastify.inject({
          method: 'GET',
          url: `/api/v1/worktrees/10/commands/logs?commandName=dev&tail=${badTail}`,
        });
        assert.equal(bad.statusCode, 400);
        assert.equal(
          (bad.json() as { error?: { code?: string } }).error?.code,
          'api_request_decoding_failed',
        );
      }
    },
  );
});

test('command logs route maps command_not_found to 400 and command_action_failed to 500', async () => {
  await withCommandsApi(
    commandService({
      readLogs: (input) =>
        input.commandName === 'missing'
          ? Effect.fail(
              new CommandError({
                code: 'command_not_found',
                message: 'Command missing was not found.',
                worktreeId: input.worktreeId,
                commandName: input.commandName,
              }),
            )
          : Effect.fail(
              new CommandError({
                code: 'command_action_failed',
                message: 'Log read failed.',
                worktreeId: input.worktreeId,
                commandName: input.commandName,
              }),
            ),
    }),
    async (fastify) => {
      const missing = await fastify.inject({
        method: 'GET',
        url: '/api/v1/worktrees/10/commands/logs?commandName=missing',
      });
      assert.equal(missing.statusCode, 400);
      assert.deepEqual((missing.json() as { error?: { data?: unknown } }).error?.data, {
        reason: 'command_not_found',
        worktreeId: 10,
        commandName: 'missing',
      });

      const failed = await fastify.inject({
        method: 'GET',
        url: '/api/v1/worktrees/10/commands/logs?commandName=broken',
      });
      assert.equal(failed.statusCode, 500);
      assert.deepEqual((failed.json() as { error?: { data?: unknown } }).error?.data, {
        reason: 'command_action_failed',
        worktreeId: 10,
        commandName: 'broken',
      });
    },
  );
});

test('command stop and restart routes forward gracePeriodMs and force and reject both together', async () => {
  const stopCalls: Array<unknown> = [];
  const restartCalls: Array<unknown> = [];
  await withCommandsApi(
    commandService({
      stop: (input) =>
        Effect.sync(() => {
          stopCalls.push(input);
          return idleAction;
        }),
      restart: (input) =>
        Effect.sync(() => {
          restartCalls.push(input);
          return idleAction;
        }),
    }),
    async (fastify) => {
      const stopGrace = await fastify.inject({
        method: 'POST',
        url: '/api/v1/worktrees/10/commands/stop',
        payload: { commandName: 'dev', gracePeriodMs: 30_000 },
      });
      assert.equal(stopGrace.statusCode, 200);

      const stopForce = await fastify.inject({
        method: 'POST',
        url: '/api/v1/worktrees/10/commands/stop',
        payload: { commandName: 'dev', force: true },
      });
      assert.equal(stopForce.statusCode, 200);

      const restartGrace = await fastify.inject({
        method: 'POST',
        url: '/api/v1/worktrees/10/commands/restart',
        payload: { commandName: 'dev', gracePeriodMs: 15_000 },
      });
      assert.equal(restartGrace.statusCode, 200);

      const restartForce = await fastify.inject({
        method: 'POST',
        url: '/api/v1/worktrees/10/commands/restart',
        payload: { commandName: 'dev', force: true },
      });
      assert.equal(restartForce.statusCode, 200);

      const bothRejected = await fastify.inject({
        method: 'POST',
        url: '/api/v1/worktrees/10/commands/stop',
        payload: { commandName: 'dev', gracePeriodMs: 15_000, force: true },
      });
      assert.equal(bothRejected.statusCode, 400);

      const overMaxRejected = await fastify.inject({
        method: 'POST',
        url: '/api/v1/worktrees/10/commands/restart',
        payload: { commandName: 'dev', gracePeriodMs: 240_001 },
      });
      assert.equal(overMaxRejected.statusCode, 400);
    },
  );

  assert.deepEqual(stopCalls, [
    { worktreeId: 10, commandName: 'dev', gracePeriodMs: 30_000, force: undefined },
    { worktreeId: 10, commandName: 'dev', gracePeriodMs: undefined, force: true },
  ]);
  assert.deepEqual(restartCalls, [
    { worktreeId: 10, commandName: 'dev', gracePeriodMs: 15_000, force: undefined },
    { worktreeId: 10, commandName: 'dev', gracePeriodMs: undefined, force: true },
  ]);
});

test('command spawn route forwards config and maps command_already_exists to HTTP 409', async () => {
  const spawnCalls: unknown[] = [];

  await withCommandsApi(
    commandService({
      spawn: (input) => {
        spawnCalls.push(input);
        if (input.commandName === 'taken') {
          return Effect.fail(
            new CommandError({
              code: 'command_already_exists',
              message: 'Temporary command "taken" already exists in this worktree.',
              worktreeId: input.worktreeId,
              commandName: input.commandName,
            }),
          );
        }
        return Effect.succeed({
          worktreeId: input.worktreeId,
          commandName: input.commandName,
          summary: { name: input.commandName, status: 'running', ports: [] },
        });
      },
    }),
    async (fastify) => {
      const ok = await fastify.inject({
        method: 'POST',
        url: '/api/v1/worktrees/10/commands/spawn',
        payload: {
          commandName: 'preview-a1b2',
          config: { command: 'pnpm preview', gracePeriod: '30s' },
        },
      });
      assert.equal(ok.statusCode, 200);
      assert.deepEqual(
        (ok.json() as { data?: { commandName?: string; summary?: { status?: string } } }).data,
        {
          worktreeId: 10,
          commandName: 'preview-a1b2',
          summary: { name: 'preview-a1b2', status: 'running', ports: [] },
        },
      );

      const conflict = await fastify.inject({
        method: 'POST',
        url: '/api/v1/worktrees/10/commands/spawn',
        payload: {
          commandName: 'taken',
          config: { command: 'pnpm preview' },
        },
      });
      assert.equal(conflict.statusCode, 409);
      const conflictPayload = conflict.json() as {
        error?: { readonly code?: string; readonly status?: number; readonly data?: unknown };
      };
      assert.equal(conflictPayload.error?.code, 'worktree_commands_rejected');
      assert.equal(conflictPayload.error?.status, 409);
      assert.deepEqual(conflictPayload.error?.data, {
        reason: 'command_already_exists',
        worktreeId: 10,
        commandName: 'taken',
      });
    },
  );

  assert.deepEqual(spawnCalls, [
    {
      worktreeId: 10,
      commandName: 'preview-a1b2',
      config: { command: 'pnpm preview', gracePeriod: '30s' },
    },
    {
      worktreeId: 10,
      commandName: 'taken',
      config: { command: 'pnpm preview' },
    },
  ]);
});

test('command delete route returns what it deleted and maps command_running to HTTP 409', async () => {
  await withCommandsApi(
    commandService({
      delete: (input) =>
        input.commandName === 'busy'
          ? Effect.fail(
              new CommandError({ code: 'command_running', message: 'Still running.', ...input }),
            )
          : Effect.succeed(input),
    }),
    async (fastify) => {
      const remove = (commandName: string) =>
        fastify.inject({
          method: 'POST',
          url: '/api/v1/worktrees/10/commands/delete',
          payload: { commandName },
        });
      const ok = await remove('preview');
      assert.equal(ok.statusCode, 200);
      assert.deepEqual((ok.json() as { data?: unknown }).data, {
        worktreeId: 10,
        commandName: 'preview',
      });

      const busy = await remove('busy');
      assert.equal(busy.statusCode, 409);
      assert.equal(
        (busy.json() as { error?: { data?: { reason?: string } } }).error?.data?.reason,
        'command_running',
      );
    },
  );
});
