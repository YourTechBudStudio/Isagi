import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { eq } from 'drizzle-orm';
import { Effect, Layer, Result, Stream } from 'effect';

import { InternalEvents, RuntimeEvents } from '../../platform/events/index.js';
import { DataDirectory, RuntimeDatabase } from '../../platform/persistence/index.js';
import { makeTestDataDirectory } from '../../platform/persistence/testing.js';
import { projects, worktrees } from '../../projects/tables.js';
import { CommandError } from '../errors.js';
import { CommandRepository } from '../repository.js';
import {
  commandLaunchAllocation,
  commandPortProbe,
  commandState,
  createFixture,
  runCommandServiceEffect,
  waitUntil,
  writeConfig,
} from './test-support.js';

test('spawn creates, launches, lists, stops, logs, and restarts a temporary command with full config', async () => {
  const fixture = createFixture();
  try {
    mkdirSync(join(fixture.rootPath, 'apps', 'api'), { recursive: true });
    writeFileSync(join(fixture.rootPath, '.env.local'), 'FROM_FILE=file-val\nSHARED=from-file\n');

    const launches: {
      readonly command: string;
      readonly args: readonly string[];
      readonly cwd: string;
      readonly envOverrides?: NodeJS.ProcessEnv | undefined;
    }[] = [];
    const terminations: {
      readonly ptyProcessId: number;
      readonly gracefulTimeoutMs?: number | undefined;
      readonly force?: boolean | undefined;
    }[] = [];
    let nextPtyId = 300;
    const probe = commandPortProbe({ assign: [4123], inactive: [4123] });

    await runCommandServiceEffect(
      fixture.rootPath,
      (service) =>
        Effect.gen(function* () {
          const spawned = yield* service.spawn({
            worktreeId: 10,
            commandName: 'api-a1b2',
            config: {
              command: 'node server.js --port $PORT',
              cwd: 'apps/api',
              envFiles: ['.env.local'],
              env: { SHARED: 'from-env', EXTRA: '1' },
              ports: [{ envVar: 'PORT', paths: [{ label: 'api', path: '/health' }] }],
              gracePeriod: '30s',
              lifecycle: { deactivate: { stop: true }, preDelete: { stop: true } },
            },
          });

          assert.equal(spawned.commandName, 'api-a1b2');
          assert.equal(spawned.summary.status, 'running');
          assert.deepEqual(spawned.summary.ports, [
            {
              port: 4123,
              envVar: 'PORT',
              urls: [{ label: 'api', path: '/health', url: 'http://localhost:4123/health' }],
            },
          ]);

          assert.equal(launches.length, 1);
          assert.equal(launches[0]?.cwd, join(fixture.rootPath, 'apps', 'api'));
          assert.equal(launches[0]?.envOverrides?.FROM_FILE, 'file-val');
          assert.equal(launches[0]?.envOverrides?.SHARED, 'from-env');
          assert.equal(launches[0]?.envOverrides?.EXTRA, '1');
          assert.equal(launches[0]?.envOverrides?.PORT, '4123');

          const listedRunning = yield* service.listForWorktree(10);
          assert.equal(listedRunning.status, 'configured');
          if (listedRunning.status === 'configured') {
            assert.deepEqual(listedRunning.commands, []);
            assert.deepEqual(listedRunning.removedCommands, []);
            assert.equal(listedRunning.temporaryCommands.length, 1);
            assert.equal(listedRunning.temporaryCommands[0]?.name, 'api-a1b2');
            assert.equal(listedRunning.temporaryCommands[0]?.status, 'running');
          }

          // Stopping honors the temporary command's configured 30s gracePeriod.
          const stopped = yield* service.stop({ worktreeId: 10, commandName: 'api-a1b2' });
          assert.equal(stopped.summary.status, 'stopped');
          assert.equal(terminations.at(-1)?.gracefulTimeoutMs, 30_000);

          // Stopped temporary commands remain visible in temporaryCommands (not removedCommands)
          // and their logs remain readable.
          const listedStopped = yield* service.listForWorktree(10);
          assert.equal(listedStopped.status, 'configured');
          if (listedStopped.status === 'configured') {
            assert.deepEqual(listedStopped.temporaryCommands, [
              { name: 'api-a1b2', status: 'stopped', ports: [] },
            ]);
            assert.deepEqual(listedStopped.removedCommands, []);
          }

          const logs = yield* service.readLogs({ worktreeId: 10, commandName: 'api-a1b2' });
          assert.equal(logs.status, 'stopped');
          assert.deepEqual(logs.lines, ['listening on 4123']);

          // Re-running / restarting a stopped temporary command works cleanly.
          const restarted = yield* service.restart({ worktreeId: 10, commandName: 'api-a1b2' });
          assert.equal(restarted.summary.status, 'running');
          assert.equal(launches.length, 2);
        }),
      {
        portProbe: probe.service,
        pty: {
          allocateLaunch: (input) => {
            launches.push(input);
            return Effect.succeed(
              commandLaunchAllocation({ ptyProcessId: ++nextPtyId, cwd: input.cwd }),
            );
          },
          terminate: (input) => {
            terminations.push(input);
            return Effect.succeed('terminated_live' as const);
          },
          readLogTail: () =>
            Effect.succeed({ excerpt: 'listening on 4123\n', truncated: false, totalBytes: 18 }),
        },
      },
    );
  } finally {
    fixture.cleanup();
  }
});

test('spawn rejects collisions with configured, temporary, and active removed commands, while reusing terminal removed state', async () => {
  const fixture = createFixture();
  try {
    writeConfig(
      fixture.rootPath,
      `
commands:
  - name: dev
    command: pnpm dev
`,
    );

    let nextPtyId = 400;

    await runCommandServiceEffect(
      fixture.rootPath,
      (service) =>
        Effect.gen(function* () {
          // Collision with .isagi/config.yaml command.
          const configCollision = yield* service
            .spawn({
              worktreeId: 10,
              commandName: 'dev',
              config: { command: 'echo clash' },
            })
            .pipe(Effect.result);
          assert.ok(Result.isFailure(configCollision));
          assert.ok(configCollision.failure instanceof CommandError);
          assert.equal(configCollision.failure.code, 'command_already_exists');
          assert.match(configCollision.failure.message, /\.isagi\/config\.yaml/);

          // Collision with live removed command.
          const liveRemovedCollision = yield* service
            .spawn({
              worktreeId: 10,
              commandName: 'old-running',
              config: { command: 'echo clash' },
            })
            .pipe(Effect.result);
          assert.ok(Result.isFailure(liveRemovedCollision));
          assert.ok(liveRemovedCollision.failure instanceof CommandError);
          assert.equal(liveRemovedCollision.failure.code, 'command_already_exists');
          assert.match(liveRemovedCollision.failure.message, /still running/);

          // Collision with suspended removed command.
          const suspendedRemovedCollision = yield* service
            .spawn({
              worktreeId: 10,
              commandName: 'old-suspended',
              config: { command: 'echo clash' },
            })
            .pipe(Effect.result);
          assert.ok(Result.isFailure(suspendedRemovedCollision));
          assert.ok(suspendedRemovedCollision.failure instanceof CommandError);
          assert.equal(suspendedRemovedCollision.failure.code, 'command_already_exists');
          assert.match(suspendedRemovedCollision.failure.message, /still suspended/);

          // Terminal residual state ('stopped') may be reused cleanly.
          const reused = yield* service.spawn({
            worktreeId: 10,
            commandName: 'old-stopped',
            config: { command: 'echo fresh' },
          });
          assert.equal(reused.summary.status, 'running');

          // Second spawn with the same temporary name collides with the temporary command.
          const tempCollision = yield* service
            .spawn({
              worktreeId: 10,
              commandName: 'old-stopped',
              config: { command: 'echo duplicate' },
            })
            .pipe(Effect.result);
          assert.ok(Result.isFailure(tempCollision));
          assert.ok(tempCollision.failure instanceof CommandError);
          assert.equal(tempCollision.failure.code, 'command_already_exists');
          assert.match(tempCollision.failure.message, /Temporary command/);
        }),
      {
        states: [
          commandState({ commandName: 'old-running', status: 'running', activePtyProcessId: 11 }),
          commandState({ commandName: 'old-suspended', status: 'suspended' }),
          commandState({ commandName: 'old-stopped', status: 'stopped' }),
        ],
        pty: {
          allocateLaunch: (input) =>
            Effect.succeed(commandLaunchAllocation({ ptyProcessId: ++nextPtyId, cwd: input.cwd })),
        },
      },
    );
  } finally {
    fixture.cleanup();
  }
});

test('spawn rejects invalid config before insert and keeps row with failed diagnostics on runtime launch failure', async () => {
  const fixture = createFixture();
  try {
    await runCommandServiceEffect(fixture.rootPath, (service) =>
      Effect.gen(function* () {
        // Invalid config fails before inserting any temporary command row.
        const invalid = yield* service
          .spawn({
            worktreeId: 10,
            commandName: 'bad-cfg',
            config: { command: 'echo hi', unknownField: true },
          })
          .pipe(Effect.result);
        assert.ok(Result.isFailure(invalid));
        assert.ok(invalid.failure instanceof CommandError);
        assert.equal(invalid.failure.code, 'command_config_invalid');

        const afterInvalid = yield* service.listForWorktree(10);
        assert.equal(afterInvalid.status, 'configured');
        if (afterInvalid.status === 'configured') {
          assert.deepEqual(afterInvalid.temporaryCommands, []);
        }

        // Valid config whose cwd does not exist on disk inserts the row and records a failed run.
        const missingCwd = yield* service.spawn({
          worktreeId: 10,
          commandName: 'missing-dir-cmd',
          config: { command: 'echo hi', cwd: 'does-not-exist' },
        });
        assert.equal(missingCwd.summary.status, 'failed');

        const listed = yield* service.listForWorktree(10);
        assert.equal(listed.status, 'configured');
        if (listed.status === 'configured') {
          assert.deepEqual(listed.temporaryCommands, [
            { name: 'missing-dir-cmd', status: 'failed', ports: [] },
          ]);
        }

        const meta = yield* service.readLogMetadata({
          worktreeId: 10,
          commandName: 'missing-dir-cmd',
        });
        assert.equal(meta.status, 'failed');
        assert.equal(meta.latestRun?.diagnostic?.reason, 'missing_cwd');
      }),
    );
  } finally {
    fixture.cleanup();
  }
});

test('config.yaml takes precedence over temporary command with same name and temporary commands remain usable on config_error', async () => {
  const fixture = createFixture();
  try {
    let nextPtyId = 500;
    const launchedCommands: string[] = [];

    await runCommandServiceEffect(
      fixture.rootPath,
      (service) =>
        Effect.gen(function* () {
          yield* service.spawn({
            worktreeId: 10,
            commandName: 'web',
            config: { command: 'echo from-temp' },
          });
          yield* service.stop({ worktreeId: 10, commandName: 'web' });

          // Adding `web` to .isagi/config.yaml shadows the temporary row without deleting it.
          writeConfig(
            fixture.rootPath,
            `
commands:
  - name: web
    command: echo from-yaml
`,
          );

          const shadowed = yield* service.listForWorktree(10);
          assert.equal(shadowed.status, 'configured');
          if (shadowed.status === 'configured') {
            assert.deepEqual(shadowed.commands, [{ name: 'web', status: 'stopped', ports: [] }]);
            assert.deepEqual(shadowed.temporaryCommands, []);
          }

          yield* service.run({ worktreeId: 10, commandName: 'web' });
          assert.equal(launchedCommands.at(-1), 'echo from-yaml');
          yield* service.stop({ worktreeId: 10, commandName: 'web' });

          // Breaking .isagi/config.yaml surfaces temporaryCommands without duplicating in managedCommands,
          // and keeps the temporary command runnable and stoppable.
          writeConfig(
            fixture.rootPath,
            `
commands:
  - name: broken
    command: pnpm dev
    ports:
      - 0
`,
          );

          const broken = yield* service.listForWorktree(10);
          assert.equal(broken.status, 'config_error');
          if (broken.status === 'config_error') {
            assert.deepEqual(broken.temporaryCommands, [
              { name: 'web', status: 'stopped', ports: [] },
            ]);
            assert.deepEqual(broken.managedCommands, []);
          }

          const ranUnderError = yield* service.run({ worktreeId: 10, commandName: 'web' });
          assert.equal(ranUnderError.summary.status, 'running');
          assert.equal(launchedCommands.at(-1), 'echo from-temp');

          // Removing .isagi/config.yaml entry makes the temporary command visible again cleanly.
          writeConfig(fixture.rootPath, 'commands: []\n');
          const unshadowed = yield* service.listForWorktree(10);
          assert.equal(unshadowed.status, 'configured');
          if (unshadowed.status === 'configured') {
            assert.deepEqual(unshadowed.commands, []);
            assert.deepEqual(unshadowed.temporaryCommands, [
              { name: 'web', status: 'running', ports: [] },
            ]);
          }
        }),
      {
        pty: {
          allocateLaunch: (input) => {
            launchedCommands.push(input.args[1] ?? '');
            return Effect.succeed(
              commandLaunchAllocation({ ptyProcessId: ++nextPtyId, cwd: input.cwd }),
            );
          },
          terminate: () => Effect.succeed('terminated_live' as const),
        },
      },
    );
  } finally {
    fixture.cleanup();
  }
});

test('temporary commands participate in deactivate/activate lifecycle and preDelete teardown with their gracePeriod', async () => {
  const fixture = createFixture();
  try {
    let nextPtyId = 600;
    const terminations: { readonly gracefulTimeoutMs?: number | undefined }[] = [];

    await runCommandServiceEffect(
      fixture.rootPath,
      (service) =>
        Effect.gen(function* () {
          yield* service.spawn({
            worktreeId: 10,
            commandName: 'temp-srv',
            config: { command: 'node srv.js', gracePeriod: '45s' },
          });

          // Deactivating worktree 10 suspends the temporary command using its 45s gracePeriod.
          const internalEvents = yield* InternalEvents;
          yield* internalEvents.publish({
            type: 'worktree_activation_change',
            previousWorktreeId: 10,
            nextWorktreeId: null,
            cause: 'active_context_changed',
          });
          yield* Effect.promise(() => waitUntil(() => terminations.length === 1, 'deactivate'));
          assert.equal(terminations[0]?.gracefulTimeoutMs, 45_000);

          const suspended = yield* service.listForWorktree(10);
          assert.equal(suspended.status, 'configured');
          if (suspended.status === 'configured') {
            assert.deepEqual(suspended.temporaryCommands, [
              { name: 'temp-srv', status: 'suspended', ports: [] },
            ]);
          }

          // Re-activating worktree 10 resumes the suspended temporary command.
          yield* internalEvents.publish({
            type: 'worktree_activation_change',
            previousWorktreeId: null,
            nextWorktreeId: 10,
            cause: 'active_context_changed',
          });
          yield* Effect.promise(() => waitUntil(() => nextPtyId === 602, 'reactivate'));

          // Worktree delete cleanup stops the temporary command honoring its 45s gracePeriod.
          yield* service.cleanupBeforeWorktreeDelete({ worktreeId: 10 });
          assert.equal(terminations.length, 2);
          assert.equal(terminations[1]?.gracefulTimeoutMs, 45_000);
        }),
      {
        pty: {
          allocateLaunch: (input) =>
            Effect.succeed(commandLaunchAllocation({ ptyProcessId: ++nextPtyId, cwd: input.cwd })),
          terminate: (input) => {
            terminations.push(input);
            return Effect.succeed('terminated_live' as const);
          },
          terminateMany: () => Effect.succeed([]),
        },
      },
    );
  } finally {
    fixture.cleanup();
  }
});

test('temporary commands persist in SQLite across repository sessions and cascade-delete with the worktree', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-temp-cmds-db-'));
  const now = '2026-06-19T00:00:00.000Z';

  const makeLayer = () => {
    const dataDirectoryLayer = Layer.succeed(DataDirectory, makeTestDataDirectory(dataRoot));
    const dbLayer = RuntimeDatabase.layer.pipe(Layer.provide(dataDirectoryLayer));
    const repoLayer = CommandRepository.layer.pipe(Layer.provide(dbLayer));
    return Layer.mergeAll(dbLayer, repoLayer);
  };

  try {
    // Session 1: create project + worktree + temporary command.
    const worktreeId = await Effect.gen(function* () {
      const db = yield* RuntimeDatabase;
      const repo = yield* CommandRepository;
      const insertedWorktreeId = yield* db.use('seed_worktree', (drizzle) => {
        const project = drizzle
          .insert(projects)
          .values({
            name: 'test-proj',
            rootPath: '/tmp/test-proj',
            status: 'present',
            createdAt: now,
            updatedAt: now,
          })
          .returning({ id: projects.id })
          .get();
        const wt = drizzle
          .insert(worktrees)
          .values({
            projectId: project.id,
            branch: 'main',
            path: '/tmp/test-proj',
            createdAt: now,
            updatedAt: now,
            firstSeenAt: now,
          })
          .returning({ id: worktrees.id })
          .get();
        return wt.id;
      });

      yield* repo.createTemporaryCommand({
        worktreeId: insertedWorktreeId,
        commandName: 'persisted-a1b2',
        configJson: JSON.stringify({ name: 'persisted-a1b2', command: 'echo hello' }),
      });

      return insertedWorktreeId;
    }).pipe(Effect.provide(makeLayer()), Effect.scoped, Effect.runPromise);

    // Session 2 (simulating runtime restart): row survives, then cascade-deletes when worktree is deleted.
    await Effect.gen(function* () {
      const db = yield* RuntimeDatabase;
      const repo = yield* CommandRepository;

      const rows = yield* repo.listTemporaryCommandsForWorktree(worktreeId);
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.commandName, 'persisted-a1b2');

      // Deleting one command removes its definition, state and runs, and nobody else's.
      const doomed = { worktreeId, commandName: 'doomed-c3d4' };
      const kept = { worktreeId, commandName: 'persisted-a1b2' };
      yield* repo.createTemporaryCommand({ ...doomed, configJson: '{}' });
      for (const command of [doomed, kept]) {
        yield* repo.ensureState({ ...command, status: 'exited' });
        yield* repo.createRun({ ...command, status: 'exited' });
      }
      yield* repo.deleteTemporaryCommand(doomed);
      assert.equal(yield* repo.findTemporaryCommand(doomed), null);
      assert.equal(yield* repo.findState(doomed), null);
      assert.equal(yield* repo.findLatestRun(doomed), null);
      assert.ok(yield* repo.findTemporaryCommand(kept));
      assert.ok(yield* repo.findState(kept));
      assert.ok(yield* repo.findLatestRun(kept));

      yield* db.use('delete_worktree', (drizzle) => {
        drizzle.delete(worktrees).where(eq(worktrees.id, worktreeId)).run();
      });

      const afterDelete = yield* repo.listTemporaryCommandsForWorktree(worktreeId);
      assert.deepEqual(afterDelete, []);
    }).pipe(Effect.provide(makeLayer()), Effect.scoped, Effect.runPromise);
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('undecodable stored temporary command stays visible as failed and fails honestly on run and spawn', async () => {
  const fixture = createFixture();
  try {
    await runCommandServiceEffect(
      fixture.rootPath,
      (service) =>
        Effect.gen(function* () {
          const listed = yield* service.listForWorktree(10);
          assert.equal(listed.status, 'configured');
          if (listed.status === 'configured') {
            assert.deepEqual(listed.temporaryCommands, [
              { name: 'corrupt-cmd', status: 'failed', ports: [] },
            ]);
            assert.deepEqual(listed.removedCommands, []);
          }

          const ran = yield* service
            .run({ worktreeId: 10, commandName: 'corrupt-cmd' })
            .pipe(Effect.result);
          assert.ok(Result.isFailure(ran));
          assert.ok(ran.failure instanceof CommandError);
          assert.equal(ran.failure.code, 'command_config_invalid');
          assert.match(ran.failure.message, /Stored temporary command "corrupt-cmd" is invalid/);

          const spawned = yield* service
            .spawn({
              worktreeId: 10,
              commandName: 'corrupt-cmd',
              config: { command: 'echo replacement' },
            })
            .pipe(Effect.result);
          assert.ok(Result.isFailure(spawned));
          assert.ok(spawned.failure instanceof CommandError);
          assert.equal(spawned.failure.code, 'command_already_exists');
          assert.match(spawned.failure.message, /invalid stored definition/);
          assert.doesNotMatch(spawned.failure.message, /run\/restart/);
        }),
      {
        temporaryCommands: [
          {
            id: 1,
            worktreeId: 10,
            commandName: 'corrupt-cmd',
            configJson: JSON.stringify({
              name: 'corrupt-cmd',
              command: 'echo hi',
              unsupportedField: true,
            }),
            createdAt: '2026-06-19T00:00:00.000Z',
            updatedAt: '2026-06-19T00:00:00.000Z',
          },
        ],
        states: [commandState({ commandName: 'corrupt-cmd', status: 'stopped' })],
      },
    );
  } finally {
    fixture.cleanup();
  }
});

test('deactivation and activation skip on config_error so a shadowed temporary command cannot kill or replace a configured keep-alive process', async () => {
  const fixture = createFixture();
  try {
    let nextPtyId = 700;
    const launchedCommands: string[] = [];
    const terminatedPtyIds: number[] = [];

    await runCommandServiceEffect(
      fixture.rootPath,
      (service) =>
        Effect.gen(function* () {
          // 1. Spawn temporary `db`, then stop it.
          yield* service.spawn({
            worktreeId: 10,
            commandName: 'db',
            config: { command: 'echo from-temp' },
          });
          yield* service.stop({ worktreeId: 10, commandName: 'db' });

          // 2. Promote `db` into `.isagi/config.yaml` with `deactivate.stop: false` and run it.
          writeConfig(
            fixture.rootPath,
            `
commands:
  - name: db
    command: echo from-yaml
    lifecycle:
      deactivate:
        stop: false
`,
          );
          yield* service.run({ worktreeId: 10, commandName: 'db' });
          assert.equal(launchedCommands.at(-1), 'echo from-yaml');

          // 3. Introduce a YAML error elsewhere in `.isagi/config.yaml`, leave, and return.
          writeConfig(
            fixture.rootPath,
            `
commands:
  - name: db
    command: echo from-yaml
    ports:
      - 0
`,
          );
          const terminationsBefore = terminatedPtyIds.length;
          const launchesBefore = launchedCommands.length;

          const internalEvents = yield* InternalEvents;
          yield* internalEvents.publish({
            type: 'worktree_activation_change',
            previousWorktreeId: 10,
            nextWorktreeId: null,
            cause: 'active_context_changed',
          });
          yield* internalEvents.publish({
            type: 'worktree_activation_change',
            previousWorktreeId: null,
            nextWorktreeId: 10,
            cause: 'active_context_changed',
          });
          yield* Effect.sleep(50);

          // The live configured keep-alive `db` was neither killed nor replaced by `echo from-temp`.
          assert.equal(terminatedPtyIds.length, terminationsBefore);
          assert.equal(launchedCommands.length, launchesBefore);
        }),
      {
        pty: {
          allocateLaunch: (input) => {
            launchedCommands.push(input.args[1] ?? '');
            return Effect.succeed(
              commandLaunchAllocation({ ptyProcessId: ++nextPtyId, cwd: input.cwd }),
            );
          },
          terminate: (input) => {
            terminatedPtyIds.push(input.ptyProcessId);
            return Effect.succeed('terminated_live' as const);
          },
        },
      },
    );
  } finally {
    fixture.cleanup();
  }
});

test('delete forgets a finished temporary command, frees its name, and refuses running or configured commands', async () => {
  const fixture = createFixture();
  try {
    writeConfig(fixture.rootPath, 'commands:\n  - name: dev\n    command: pnpm dev\n');
    let nextPtyId = 700;
    await runCommandServiceEffect(
      fixture.rootPath,
      (service) =>
        Effect.gen(function* () {
          const preview = { worktreeId: 10, commandName: 'preview' };
          const rejectedCode = (commandName: string) =>
            service.delete({ worktreeId: 10, commandName }).pipe(
              Effect.flip,
              Effect.map((error) => (error instanceof CommandError ? error.code : error._tag)),
            );
          yield* service.spawn({ ...preview, config: { command: 'pnpm preview' } });

          assert.equal(yield* rejectedCode('preview'), 'command_running');
          assert.equal(yield* rejectedCode('dev'), 'command_not_found');

          yield* service.stop(preview);
          const events = yield* RuntimeEvents.use((bus) => bus.subscribe);
          assert.deepEqual(yield* service.delete(preview), preview);
          const [event] = yield* events.pipe(Stream.take(1), Stream.runCollect);
          assert.equal(event?.type, 'command_deleted');
          assert.deepEqual(event?.payload, preview);

          const listed = yield* service.listForWorktree(10);
          assert.deepEqual(listed.temporaryCommands, []);
          assert.equal(yield* rejectedCode('preview'), 'command_not_found');

          const respawned = yield* service.spawn({ ...preview, config: { command: 'echo again' } });
          assert.equal(respawned.summary.status, 'running');
        }).pipe(Effect.scoped),
      {
        pty: {
          allocateLaunch: (input) =>
            Effect.succeed(commandLaunchAllocation({ ptyProcessId: ++nextPtyId, cwd: input.cwd })),
          terminate: () => Effect.succeed('terminated_live' as const),
        },
      },
    );
  } finally {
    fixture.cleanup();
  }
});

test('delete is refused while the config is unreadable, so a shadowed configured command keeps its state', async () => {
  const fixture = createFixture();
  try {
    const web = { worktreeId: 10, commandName: 'web' };
    await runCommandServiceEffect(
      fixture.rootPath,
      (service) =>
        Effect.gen(function* () {
          yield* service.spawn({ ...web, config: { command: 'echo temporary' } });
          yield* service.stop(web);
          writeConfig(fixture.rootPath, 'commands:\n  - name: web\n    command: pnpm dev\n');
          yield* service.run(web);
          yield* service.stop(web);
          const before = yield* service.readLogMetadata(web);
          assert.equal(before.status, 'stopped');
          assert.ok(before.latestRun);

          writeConfig(fixture.rootPath, 'commands: [');
          const broken = yield* service.listForWorktree(10);
          assert.equal(broken.status, 'config_error');
          assert.deepEqual(
            broken.temporaryCommands.map((command) => command.name),
            ['web'],
          );
          const refused = yield* service.delete(web).pipe(Effect.result);
          assert.ok(Result.isFailure(refused));
          assert.ok(refused.failure instanceof CommandError);
          assert.equal(refused.failure.code, 'command_config_invalid');
          assert.deepEqual(yield* service.readLogMetadata(web), before);
        }),
      {
        pty: {
          allocateLaunch: (input) =>
            Effect.succeed(commandLaunchAllocation({ ptyProcessId: 801, cwd: input.cwd })),
          terminate: () => Effect.succeed('terminated_live' as const),
        },
      },
    );
  } finally {
    fixture.cleanup();
  }
});
