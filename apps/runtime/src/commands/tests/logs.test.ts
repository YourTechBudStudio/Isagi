import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Effect, Layer, Result } from 'effect';

import { RuntimeEvents } from '../../platform/events/index.js';
import { InternalEvents } from '../../platform/events/index.js';
import { EntityLock } from '../../platform/locks/index.js';
import { LoopbackPortProbe } from '../../platform/net/index.js';
import { DataDirectory, RuntimeDatabase } from '../../platform/persistence/index.js';
import { makeTestDataDirectory } from '../../platform/persistence/testing.js';
import { ProjectRepository } from '../../projects/index.js';
import { projects, worktrees } from '../../projects/tables.js';
import { PtyService, PtyServiceError } from '../../pty-processes/index.js';
import { ptyProcesses } from '../../pty-processes/tables.js';
import { CommandError } from '../errors.js';
import { CommandRepository } from '../repository.js';
import { CommandService, sliceCommandLogLines } from '../service.js';
import { worktreeCommandRuns, worktreeCommandStates } from '../tables.js';

test('sliceCommandLogLines handles empty, CRLF, trailing newlines, ANSI, and byte/line truncation', () => {
  assert.deepEqual(sliceCommandLogLines(null, false, 200), { lines: [], truncated: false });
  assert.deepEqual(sliceCommandLogLines('', false, 200), { lines: [], truncated: false });
  assert.deepEqual(sliceCommandLogLines('a\nb\n', false, 200), {
    lines: ['a', 'b'],
    truncated: false,
  });
  assert.deepEqual(sliceCommandLogLines('a\r\nb\r\n', false, 200), {
    lines: ['a', 'b'],
    truncated: false,
  });
  assert.deepEqual(sliceCommandLogLines('\n', false, 200), {
    lines: [''],
    truncated: false,
  });
  assert.deepEqual(sliceCommandLogLines('a\n\n', false, 200), {
    lines: ['a', ''],
    truncated: false,
  });
  assert.deepEqual(sliceCommandLogLines('\u001b[31merr\u001b[0m\n', false, 200), {
    lines: ['\u001b[31merr\u001b[0m'],
    truncated: false,
  });
  // Line-count truncation
  assert.deepEqual(sliceCommandLogLines('1\n2\n3\n4\n', false, 2), {
    lines: ['3', '4'],
    truncated: true,
  });
  // Byte-truncated multi-line excerpt drops partial leading line
  assert.deepEqual(sliceCommandLogLines('partial\nline-2\nline-3\n', true, 10), {
    lines: ['line-2', 'line-3'],
    truncated: true,
  });
  // Byte-truncated single unbroken line is preserved rather than returning []
  assert.deepEqual(sliceCommandLogLines('x'.repeat(100), true, 10), {
    lines: ['x'.repeat(100)],
    truncated: true,
  });
});

function withCommandService(dataRoot: string, ptyOverrides: Partial<PtyService['Service']>) {
  const dataDirectoryLayer = Layer.succeed(DataDirectory, makeTestDataDirectory(dataRoot));
  const database = RuntimeDatabase.layer.pipe(Layer.provide(dataDirectoryLayer));
  const projectRepo = ProjectRepository.layer.pipe(Layer.provide(database));
  const commandRepo = CommandRepository.layer.pipe(Layer.provide(database));
  const events = Layer.mergeAll(InternalEvents.layer, RuntimeEvents.layer);
  const service = CommandService.layerNoDeps.pipe(
    Layer.provide(
      Layer.mergeAll(
        commandRepo,
        EntityLock.layer,
        events,
        Layer.succeed(
          LoopbackPortProbe,
          LoopbackPortProbe.of({
            probeInactive: () => Effect.succeed(true),
            obtainEphemeralPort: Effect.die('unused'),
          }),
        ),
        projectRepo,
        Layer.mock(PtyService)({
          escalateTermination: () => Effect.succeed(false),
          escalateAllTerminations: Effect.void,
          ...ptyOverrides,
        }),
      ),
    ),
  );
  return Layer.mergeAll(database, projectRepo, commandRepo, service);
}

test('CommandService.readLogs handles idle, pre-PTY failure, pruned PTY, removed command history, live tail, and log_read_failed', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-command-logs-service-'));
  const repoDir = join(dataRoot, 'repo');
  mkdirSync(join(repoDir, '.isagi'), { recursive: true });
  writeFileSync(
    join(repoDir, '.isagi', 'config.yaml'),
    'commands:\n  - name: dev\n    command: echo hi\n',
  );
  try {
    const output = await Effect.runPromise(
      Effect.gen(function* () {
        const database = yield* RuntimeDatabase;
        const commands = yield* CommandService;
        const now = new Date().toISOString();
        const worktreeId = yield* database.use('seed_command_logs_worktree', (db) => {
          const project = db
            .insert(projects)
            .values({
              name: 'Demo',
              rootPath: repoDir,
              kind: 'git',
              status: 'present',
              createdAt: now,
              updatedAt: now,
              lastSeenAt: now,
              missingReason: null,
            })
            .returning({ id: projects.id })
            .get();
          return db
            .insert(worktrees)
            .values({
              projectId: project.id,
              path: repoDir,
              branch: 'main',
              head: 'a'.repeat(40),
              firstSeenAt: now,
              createdAt: now,
              updatedAt: now,
            })
            .returning({ id: worktrees.id })
            .get().id;
        });

        const seedPty = (label: string) =>
          database.use(
            'seed_pty',
            (db) =>
              db
                .insert(ptyProcesses)
                .values({
                  backend: 'node_pty',
                  backendRefJson: '{}',
                  command: '/bin/sh',
                  argsJson: '[]',
                  cwd: repoDir,
                  status: 'exited',
                  logMode: 'backend_file',
                  logPath: `/tmp/pty-${label}.ptylog`,
                  createdAt: now,
                  updatedAt: now,
                })
                .returning({ id: ptyProcesses.id })
                .get().id,
          );

        const seedRun = (input: {
          readonly commandName: string;
          readonly status: 'running' | 'exited' | 'failed';
          readonly ptyProcessId: number | null;
          readonly diagnosticReason?: 'missing_cwd' | null;
          readonly diagnosticDetail?: string | null;
        }) =>
          database.use('seed_command_run', (db) => {
            db.insert(worktreeCommandRuns)
              .values({
                worktreeId,
                commandName: input.commandName,
                ptyProcessId: input.ptyProcessId,
                status: input.status,
                diagnosticReason: input.diagnosticReason ?? null,
                diagnosticDetail: input.diagnosticDetail ?? null,
                startedAt: now,
                completedAt: input.status === 'running' ? null : now,
                createdAt: now,
                updatedAt: now,
              })
              .run();
            db.insert(worktreeCommandStates)
              .values({
                worktreeId,
                commandName: input.commandName,
                status: input.status,
                activePtyProcessId: input.status === 'running' ? input.ptyProcessId : null,
                resolvedPortsJson: null,
                createdAt: now,
                updatedAt: now,
              })
              .onConflictDoUpdate({
                target: [worktreeCommandStates.worktreeId, worktreeCommandStates.commandName],
                set: {
                  status: input.status,
                  activePtyProcessId: input.status === 'running' ? input.ptyProcessId : null,
                  updatedAt: now,
                },
              })
              .run();
          });

        // 1. Idle command (no runs yet)
        const idle = yield* commands.readLogs({ worktreeId, commandName: 'dev' });

        // 2. Pre-PTY failed run (ptyProcessId: null)
        yield* seedRun({
          commandName: 'dev',
          status: 'failed',
          ptyProcessId: null,
          diagnosticReason: 'missing_cwd',
          diagnosticDetail: 'nope',
        });
        const prePty = yield* commands.readLogs({ worktreeId, commandName: 'dev' });

        // 3. Pruned PTY (PtyServiceError('session_not_found')) -> honest empty lines
        const prunedPtyId = yield* seedPty('pruned');
        yield* seedRun({ commandName: 'dev', status: 'exited', ptyProcessId: prunedPtyId });
        const pruned = yield* commands.readLogs({ worktreeId, commandName: 'dev' });

        // 4. Removed command with retained run history & live tail
        const removedPtyId = yield* seedPty('removed');
        yield* seedRun({ commandName: 'old', status: 'exited', ptyProcessId: removedPtyId });
        const removed = yield* commands.readLogs({
          worktreeId,
          commandName: 'old',
          tail: 2,
        });

        // 5. log_read_failed -> CommandError('command_action_failed')
        const brokenPtyId = yield* seedPty('broken');
        yield* seedRun({ commandName: 'dev', status: 'running', ptyProcessId: brokenPtyId });
        const readFailed = yield* commands
          .readLogs({ worktreeId, commandName: 'dev' })
          .pipe(Effect.result);

        return { idle, prePty, pruned, removed, readFailed };
      }).pipe(
        Effect.provide(
          withCommandService(dataRoot, {
            readLogTail: (input) => {
              if (input.ptyProcessId === 1) {
                return Effect.fail(
                  new PtyServiceError({
                    code: 'session_not_found',
                    message: 'PTY pruned.',
                  }),
                );
              }
              if (input.ptyProcessId === 3) {
                return Effect.fail(
                  new PtyServiceError({
                    code: 'log_read_failed',
                    message: 'EIO reading log file.',
                  }),
                );
              }
              return Effect.succeed({
                excerpt: 'one\ntwo\nthree\n',
                truncated: false,
                totalBytes: 14,
              });
            },
          }),
        ),
      ),
    );

    assert.equal(output.idle.status, 'idle');
    assert.equal(output.idle.latestRun, null);
    assert.deepEqual(output.idle.lines, []);
    assert.equal(output.idle.truncated, false);

    assert.equal(output.prePty.status, 'failed');
    assert.equal(output.prePty.latestRun?.ptyProcessId, null);
    assert.deepEqual(output.prePty.lines, []);

    assert.deepEqual(output.pruned.lines, []);
    assert.equal(output.pruned.truncated, false);

    assert.deepEqual(output.removed.lines, ['two', 'three']);
    assert.equal(output.removed.truncated, true);

    assert.ok(Result.isFailure(output.readFailed));
    assert.ok(output.readFailed.failure instanceof CommandError);
    assert.equal(output.readFailed.failure.code, 'command_action_failed');
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});
