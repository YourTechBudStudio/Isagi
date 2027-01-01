import assert from 'node:assert/strict';
import test from 'node:test';

import { Cause, Deferred, Duration, Effect, Exit, Fiber } from 'effect';

import { DatabaseError } from '../../platform/persistence/index.js';
import { PtyKillError } from '../../pty-processes/index.js';
import type { CommandRunRow, CommandStateRow } from '../repository.js';
import {
  commandRun,
  commandState,
  createFixture,
  fakePtyProcessRow,
  runCommandScenario,
  runCommandServiceEffect,
  waitForLog,
  writeConfig,
  type CommandRepositoryOptions,
  type CommandScenarioRecorder,
} from './test-support.js';

/**
 * The stop matrix: what a stop does depends on who asked for it and on what the
 * process actually did.
 *
 * A stop Isagi performs while leaving a worktree, which verifiably killed a live
 * process, is the *only* thing that mints `suspended`. A person's Stop clears
 * that intent. A process that was already gone binds no cause at all, because
 * nothing this call did ended it. A stop that could not establish process
 * control leaves the command honestly running, with a diagnostic saying so.
 *
 * The single-link invariant is asserted after every scenario: a command state's
 * pointer is null or equals the latest retained run's PTY link.
 */

const config = `
commands:
  - name: dev
    command: pnpm dev
`;

/** Stops a command through the API surface (cause `user`). */
async function stop(
  input: {
    readonly commandName?: string | undefined;
    readonly config?: string | undefined;
    readonly states: CommandStateRow[];
    readonly runs?: CommandRunRow[] | undefined;
  } & Pick<
    CommandRepositoryOptions,
    'pty' | 'ptyProcess' | 'ptyProcessReadFault' | 'finalizeFault' | 'latestRun' | 'readoptFault'
  >,
) {
  const fixture = createFixture();
  writeConfig(fixture.rootPath, input.config ?? config);
  const commandName = input.commandName ?? 'dev';
  try {
    const scenario = await runCommandScenario(
      fixture.rootPath,
      ({ service }) => service.stop({ worktreeId: 10, commandName }).pipe(Effect.exit),
      repositoryOptions(input),
    );
    assertSingleLink(scenario.recorder);
    return scenario;
  } finally {
    fixture.cleanup();
  }
}

/** Leaves the worktree, which is what carries cause `deactivation`. */
async function deactivate(
  input: {
    readonly config?: string | undefined;
    readonly states: CommandStateRow[];
    readonly runs?: CommandRunRow[] | undefined;
  } & Pick<CommandRepositoryOptions, 'pty' | 'ptyProcess' | 'finalizeFault' | 'latestRun'>,
) {
  const fixture = createFixture();
  writeConfig(fixture.rootPath, input.config ?? config);
  try {
    const scenario = await runCommandScenario(
      fixture.rootPath,
      ({ internalEvents, recorder }) =>
        Effect.gen(function* () {
          yield* internalEvents.publish({
            type: 'worktree_activation_change',
            previousWorktreeId: 10,
            nextWorktreeId: null,
            cause: 'active_context_changed',
          });
          yield* waitForLog(recorder, 'Command deactivation pass completed');
        }),
      repositoryOptions(input),
    );
    assertSingleLink(scenario.recorder);
    return scenario;
  } finally {
    fixture.cleanup();
  }
}

function repositoryOptions(
  input: {
    readonly states: CommandStateRow[];
    readonly runs?: CommandRunRow[] | undefined;
  } & Pick<
    CommandRepositoryOptions,
    'pty' | 'ptyProcess' | 'ptyProcessReadFault' | 'finalizeFault' | 'latestRun' | 'readoptFault'
  >,
): CommandRepositoryOptions {
  return {
    states: input.states,
    runs: input.runs ?? [],
    ...(input.pty ? { pty: input.pty } : {}),
    ...(input.ptyProcess === undefined ? {} : { ptyProcess: input.ptyProcess }),
    ...(input.ptyProcessReadFault ? { ptyProcessReadFault: input.ptyProcessReadFault } : {}),
    ...(input.finalizeFault ? { finalizeFault: input.finalizeFault } : {}),
    ...(input.latestRun === undefined ? {} : { latestRun: input.latestRun }),
    ...(input.readoptFault ? { readoptFault: input.readoptFault } : {}),
  };
}

/** The pointer is null, or it equals the latest retained run's PTY link. */
function assertSingleLink(recorder: CommandScenarioRecorder) {
  for (const name of new Set(recorder.transitions.map((entry) => entry.commandName))) {
    const pointer = recorder.transitions
      .filter((entry) => entry.commandName === name)
      .at(-1)!.activePtyProcessId;
    if (pointer === null) continue;
    const latest = recorder.runs.filter((run) => run.commandName === name).at(-1);
    assert.equal(
      pointer,
      latest?.ptyProcessId,
      `state pointer for ${name} must equal the latest run's link`,
    );
  }
  // A suspended command never keeps a pointer, and its latest run is `stopped`.
  for (const transition of recorder.transitions.filter((entry) => entry.status === 'suspended')) {
    assert.equal(transition.activePtyProcessId, null);
    const latest = recorder.runs.filter((run) => run.commandName === transition.commandName).at(-1);
    assert.equal(latest?.status, 'stopped');
  }
}

test('an explicit stop of a running command records a user stop', async () => {
  const { result, recorder } = await stop({
    states: [commandState({ commandName: 'dev', status: 'running' })],
    runs: [{ ...commandRun({ commandName: 'dev', status: 'running', ptyProcessId: 123 }), id: 1 }],
  });

  assert.deepEqual(Exit.isSuccess(result) ? result.value.summary.status : result, 'stopped');
  assert.deepEqual(recorder.terminated, [123]);
  assert.deepEqual(recorder.published, [{ commandName: 'dev', status: 'stopped' }]);
  assert.equal(recorder.runs[0]?.status, 'stopped');
});

test('a deactivation stop of a verified live command suspends it', async () => {
  const { recorder } = await deactivate({
    states: [commandState({ commandName: 'dev', status: 'running' })],
    runs: [{ ...commandRun({ commandName: 'dev', status: 'running', ptyProcessId: 123 }), id: 1 }],
  });

  assert.deepEqual(recorder.terminated, [123]);
  assert.deepEqual(recorder.published, [{ commandName: 'dev', status: 'suspended' }]);
  assert.deepEqual(recorder.transitions, [
    { commandName: 'dev', status: 'suspended', activePtyProcessId: null },
  ]);
  // The run history stays in run vocabulary: `suspended` is an entity status.
  assert.equal(recorder.runs[0]?.status, 'stopped');
  assert.ok(
    recorder.logs.some((line) =>
      line.includes(
        'Command deactivation pass completed worktreeId=10 suspended=1 consideredUnconfigured=0 failed=0',
      ),
    ),
  );
});

test('an explicit stop of a suspended command clears the intent without touching its run', async () => {
  const run = {
    ...commandRun({ commandName: 'dev', status: 'stopped', ptyProcessId: 123 }),
    id: 1,
  };
  const { result, recorder } = await stop({
    states: [commandState({ commandName: 'dev', status: 'suspended' })],
    runs: [run],
  });

  assert.deepEqual(Exit.isSuccess(result) ? result.value.summary.status : result, 'stopped');
  assert.deepEqual(recorder.terminated, []);
  assert.deepEqual(recorder.published, [{ commandName: 'dev', status: 'stopped' }]);
  assert.deepEqual(recorder.runs[0], run);
});

test('an explicit stop clears the intent of a suspended command the config no longer names', async () => {
  const { result, recorder } = await stop({
    commandName: 'old dev',
    states: [commandState({ commandName: 'old dev', status: 'suspended' })],
  });

  assert.deepEqual(Exit.isSuccess(result) ? result.value.summary.status : result, 'stopped');
  assert.deepEqual(recorder.transitions, [
    { commandName: 'old dev', status: 'stopped', activePtyProcessId: null },
  ]);
});

test('a repeated deactivation preserves an existing suspension', async () => {
  const { recorder } = await deactivate({
    states: [commandState({ commandName: 'dev', status: 'suspended' })],
  });

  assert.deepEqual(recorder.terminated, []);
  assert.deepEqual(recorder.transitions, []);
  assert.deepEqual(recorder.published, []);
  assert.ok(
    recorder.logs.some((line) =>
      line.includes('Command deactivation pass completed worktreeId=10 suspended=0 '),
    ),
  );
});

test('a restart of a suspended command consumes the intent and announces only the launch', async () => {
  const fixture = createFixture();
  writeConfig(fixture.rootPath, config);
  try {
    const { recorder } = await runCommandScenario(
      fixture.rootPath,
      ({ service }) => service.restart({ worktreeId: 10, commandName: 'dev' }),
      {
        states: [commandState({ commandName: 'dev', status: 'suspended' })],
        runs: [],
        ptyProcess: fakePtyProcessRow(),
      },
    );

    assert.deepEqual(recorder.published, [{ commandName: 'dev', status: 'running' }]);
    assert.deepEqual(recorder.launched, ['pnpm dev']);
    assert.deepEqual(
      recorder.transitions.map((entry) => entry.status),
      ['stopped', 'running', 'running'],
    );
  } finally {
    fixture.cleanup();
  }
});

test('a stop that finds no process commits nothing and binds no cause', async () => {
  const { result, recorder } = await stop({
    states: [commandState({ commandName: 'dev', status: 'running' })],
    runs: [{ ...commandRun({ commandName: 'dev', status: 'running', ptyProcessId: 123 }), id: 1 }],
    pty: { terminate: () => Effect.succeed('already_absent' as const) },
  });

  assert.deepEqual(Exit.isSuccess(result) ? result.value.summary.status : result, 'running');
  assert.deepEqual(recorder.transitions, []);
  assert.deepEqual(recorder.published, []);
  assert.equal(recorder.runs[0]?.status, 'running');
});

test('a deactivation that finds no process never suspends it', async () => {
  const { recorder } = await deactivate({
    states: [commandState({ commandName: 'dev', status: 'running' })],
    runs: [{ ...commandRun({ commandName: 'dev', status: 'running', ptyProcessId: 123 }), id: 1 }],
    pty: { terminate: () => Effect.succeed('already_absent' as const) },
  });

  assert.deepEqual(recorder.transitions, []);
  assert.deepEqual(recorder.published, []);
  assert.ok(
    recorder.logs.some((line) =>
      line.includes('Command deactivation pass completed worktreeId=10 suspended=0 '),
    ),
  );
});

test('a failed stop keeps the command running and records why', async () => {
  const { result, recorder } = await stop({
    states: [commandState({ commandName: 'dev', status: 'running' })],
    runs: [{ ...commandRun({ commandName: 'dev', status: 'running', ptyProcessId: 123 }), id: 1 }],
    pty: {
      terminate: () =>
        Effect.fail(new PtyKillError({ ptyProcessId: 123, cause: new Error('nope') })),
    },
  });

  assert.ok(Exit.isFailure(result));
  assert.equal(recorder.readopted.length, 1);
  assert.equal(recorder.readopted[0]?.diagnostic?.reason, 'process_control_failed');
  // A person pressed Stop; the detail does not need to explain why it happened,
  // but it does have to carry the backend failure underneath the tagged error —
  // a bare `PtyKillError` diagnoses nothing.
  assert.equal(
    recorder.readopted[0]?.diagnostic?.detail,
    // Composed from fields, never from the error's own text: the diagnostic is
    // durable and user-visible, so it carries coordinates rather than whatever a
    // backend or schema decoder happened to say. See `platform/diagnostics/operational-cause.ts`.
    'Could not stop the process: PTY kill error (ptyProcess=123): Error',
  );
  // Reactivity: the unchanged `running` status is republished so the client
  // refetches the metadata carrying the new diagnostic.
  assert.deepEqual(recorder.published, [{ commandName: 'dev', status: 'running' }]);
  assert.equal(recorder.runs[0]?.status, 'running');
});

test('a failed deactivation stop is logged and leaves the command running', async () => {
  const { recorder } = await deactivate({
    states: [commandState({ commandName: 'dev', status: 'running' })],
    runs: [{ ...commandRun({ commandName: 'dev', status: 'running', ptyProcessId: 123 }), id: 1 }],
    pty: {
      terminate: () =>
        Effect.fail(new PtyKillError({ ptyProcessId: 123, cause: new Error('nope') })),
    },
  });

  assert.equal(recorder.readopted[0]?.diagnostic?.reason, 'process_control_failed');
  // The detail has to say why the stop happened, or a command that was never
  // touched by the user reads as an unexplained failure.
  assert.equal(
    recorder.readopted[0]?.diagnostic?.detail,
    'Could not stop the process while leaving the worktree: PTY kill error (ptyProcess=123): Error',
  );
  assert.ok(
    recorder.logs.some((line) =>
      line.includes(
        'Command deactivation pass completed worktreeId=10 suspended=0 consideredUnconfigured=0 failed=1',
      ),
    ),
  );
});

test('an atomic finalize fault commits nothing and fails the stop', async () => {
  const { result, recorder } = await stop({
    states: [commandState({ commandName: 'dev', status: 'running' })],
    runs: [{ ...commandRun({ commandName: 'dev', status: 'running', ptyProcessId: 123 }), id: 1 }],
    finalizeFault: () =>
      new DatabaseError({
        operation: 'finalize_worktree_command_run_and_state_by_pty',
        cause: new Error('transaction failed'),
      }),
  });

  assert.ok(Exit.isFailure(result));
  assert.deepEqual(recorder.transitions, []);
  assert.deepEqual(recorder.published, []);
  assert.equal(recorder.runs[0]?.status, 'running');
});

test('a pointerless running state is repaired from its run link before stopping', async () => {
  const { result, recorder } = await stop({
    states: [
      { ...commandState({ commandName: 'dev', status: 'running' }), activePtyProcessId: null },
    ],
    runs: [{ ...commandRun({ commandName: 'dev', status: 'running', ptyProcessId: 777 }), id: 1 }],
    ptyProcess: fakePtyProcessRow({ id: 777, status: 'running' }),
  });

  assert.deepEqual(Exit.isSuccess(result) ? result.value.summary.status : result, 'stopped');
  // Repaired to the run's own link, then stopped through the ordinary flow.
  assert.deepEqual(recorder.terminated, [777]);
  assert.deepEqual(recorder.transitions, [
    { commandName: 'dev', status: 'running', activePtyProcessId: 777 },
    { commandName: 'dev', status: 'stopped', activePtyProcessId: null },
  ]);
  // The repair itself announces nothing: the status did not change.
  assert.deepEqual(recorder.published, [{ commandName: 'dev', status: 'stopped' }]);
});

test('a pointerless running state over a dead incarnation converges to that incarnation fact', async () => {
  const { result, recorder } = await stop({
    states: [
      { ...commandState({ commandName: 'dev', status: 'running' }), activePtyProcessId: null },
    ],
    runs: [{ ...commandRun({ commandName: 'dev', status: 'running', ptyProcessId: 777 }), id: 1 }],
    ptyProcess: fakePtyProcessRow({ id: 777, status: 'exited', exitCode: 0 }),
  });

  assert.deepEqual(Exit.isSuccess(result) ? result.value.summary.status : result, 'exited');
  assert.deepEqual(recorder.terminated, []);
  assert.deepEqual(recorder.published, [{ commandName: 'dev', status: 'exited' }]);
  assert.equal(recorder.runs[0]?.status, 'exited');
  // Observed after the fact, so it is a failure of nothing — not a failed launch.
  assert.equal(recorder.runs[0]?.diagnosticReason, null);
});

test('a pointerless running state with nothing to associate is marked failed, never stopped', async () => {
  const { result, recorder } = await stop({
    states: [
      { ...commandState({ commandName: 'dev', status: 'running' }), activePtyProcessId: null },
    ],
    runs: [{ ...commandRun({ commandName: 'dev', status: 'running' }), id: 1 }],
  });

  assert.deepEqual(Exit.isSuccess(result) ? result.value.summary.status : result, 'failed');
  assert.deepEqual(
    recorder.transitions.map((entry) => entry.status),
    ['failed'],
  );
  assert.equal(recorder.runs[0]?.diagnosticReason, 'process_control_failed');
});

test('a deactivation of a pointerless running state never manufactures a suspension', async () => {
  const { recorder } = await deactivate({
    states: [
      { ...commandState({ commandName: 'dev', status: 'running' }), activePtyProcessId: null },
    ],
    runs: [{ ...commandRun({ commandName: 'dev', status: 'running' }), id: 1 }],
  });

  assert.deepEqual(
    recorder.transitions.map((entry) => entry.status),
    ['failed'],
  );
  assert.ok(
    recorder.logs.some((line) =>
      line.includes('Command deactivation pass completed worktreeId=10 suspended=0 '),
    ),
  );
});

test('an unreadable PTY row during recovery propagates instead of manufacturing a dead end', async () => {
  const { result, recorder } = await stop({
    states: [
      { ...commandState({ commandName: 'dev', status: 'running' }), activePtyProcessId: null },
    ],
    runs: [{ ...commandRun({ commandName: 'dev', status: 'running', ptyProcessId: 777 }), id: 1 }],
    ptyProcessReadFault: () =>
      new DatabaseError({ operation: 'find_pty_process', cause: new Error('unreadable') }),
  });

  assert.ok(Exit.isFailure(result));
  assert.deepEqual(recorder.transitions, []);
  assert.equal(recorder.runs[0]?.status, 'running');
});

test('a pointerless state over a live incarnation is re-adopted whole, not half-repaired', async () => {
  // Defensive shape: the retained run is already terminal while its PTY row is
  // still live. Repairing only the state pointer would let the deactivation
  // write `suspended` over a run nothing can complete, so ownership is
  // re-adopted as one atomic fact before the stop proceeds.
  const { recorder } = await deactivate({
    states: [
      { ...commandState({ commandName: 'dev', status: 'running' }), activePtyProcessId: null },
    ],
    runs: [{ ...commandRun({ commandName: 'dev', status: 'failed', ptyProcessId: 777 }), id: 1 }],
    ptyProcess: fakePtyProcessRow({ id: 777, status: 'running' }),
  });

  assert.deepEqual(recorder.terminated, [777]);
  assert.equal(recorder.runs[0]?.status, 'stopped');
  assert.deepEqual(recorder.transitions.at(-1), {
    commandName: 'dev',
    status: 'suspended',
    activePtyProcessId: null,
  });
  // The repair itself is silent: only the outcome is announced.
  assert.deepEqual(recorder.published, [{ commandName: 'dev', status: 'suspended' }]);
  // Ordinary repair carries no diagnostic.
  assert.equal(recorder.readopted[0]?.diagnostic, undefined);
});

test('a re-adoption preserves an earlier diagnostic rather than clearing it', async () => {
  // `already_absent` writes nothing, so this is the branch where a preserved
  // diagnostic is observable: it survives until the incarnation's own terminal
  // fact converges.
  const { recorder } = await stop({
    states: [
      { ...commandState({ commandName: 'dev', status: 'running' }), activePtyProcessId: null },
    ],
    runs: [
      {
        ...commandRun({
          commandName: 'dev',
          status: 'failed',
          ptyProcessId: 777,
          diagnosticReason: 'process_control_failed',
          diagnosticDetail: 'earlier evidence',
        }),
        id: 1,
      },
    ],
    ptyProcess: fakePtyProcessRow({ id: 777, status: 'running' }),
    pty: { terminate: () => Effect.succeed('already_absent' as const) },
  });

  assert.equal(recorder.runs[0]?.status, 'running');
  assert.equal(recorder.runs[0]?.diagnosticReason, 'process_control_failed');
  assert.equal(recorder.runs[0]?.diagnosticDetail, 'earlier evidence');
  assert.deepEqual(recorder.published, []);
});

test('a stop whose diagnostic repair also fails propagates the database failure', async () => {
  const { result, recorder } = await stop({
    states: [commandState({ commandName: 'dev', status: 'running' })],
    runs: [{ ...commandRun({ commandName: 'dev', status: 'running', ptyProcessId: 123 }), id: 1 }],
    pty: {
      terminate: () =>
        Effect.fail(new PtyKillError({ ptyProcessId: 123, cause: new Error('nope') })),
    },
    readoptFault: () =>
      new DatabaseError({
        operation: 'readopt_worktree_command_incarnation',
        cause: new Error('transaction failed'),
      }),
  });

  // The database failure is the honest headline of a double fault, and the
  // repair is authoritative — nothing is published, because nothing committed.
  assert.ok(Exit.isFailure(result));
  assert.ok(Cause.squash(result.cause) instanceof DatabaseError);
  assert.deepEqual(recorder.published, []);
  assert.deepEqual(recorder.transitions, []);
  assert.equal(recorder.runs[0]?.status, 'running');
  assert.equal(recorder.runs[0]?.diagnosticReason, null);
  // The termination failure would otherwise be lost behind the database error.
  assert.ok(recorder.logs.some((line) => line.includes('terminationFailure=')));
});

test('a stop gives the process the graceful timeout from CommandSettings', async () => {
  const fixture = createFixture();
  writeConfig(fixture.rootPath, config);
  const requested: number[] = [];
  const pty: CommandRepositoryOptions['pty'] = {
    terminate: (input) =>
      Effect.sync(() => {
        requested.push(input.gracefulTimeoutMs ?? -1);
        return 'terminated_live' as const;
      }),
  };
  const states = () => [commandState({ commandName: 'dev', status: 'running' })];
  const runs = () => [commandRun({ commandName: 'dev', status: 'running', ptyProcessId: 123 })];
  try {
    await runCommandServiceEffect(
      fixture.rootPath,
      (service) => service.stop({ worktreeId: 10, commandName: 'dev' }),
      { states: states(), runs: runs(), pty },
    );
    await runCommandServiceEffect(
      fixture.rootPath,
      (service) => service.stop({ worktreeId: 10, commandName: 'dev' }),
      {
        states: states(),
        runs: runs(),
        pty,
        settings: { stopGracefulTimeout: Duration.millis(250) },
      },
    );
  } finally {
    fixture.cleanup();
  }

  // The production default (10s), then the provided override.
  assert.deepEqual(requested, [10_000, 250]);
});

test('stop and restart resolve gracePeriod precedence: force > explicit override > config > 10s default', async () => {
  const fixture = createFixture();
  writeConfig(
    fixture.rootPath,
    `
commands:
  - name: db
    command: postgres
    gracePeriod: 30s
  - name: web
    command: pnpm dev
`,
  );
  const calls: Array<{
    readonly ptyProcessId: number;
    readonly gracefulTimeoutMs: number;
    readonly force?: boolean | undefined;
  }> = [];
  const pty: CommandRepositoryOptions['pty'] = {
    terminate: (input) =>
      Effect.sync(() => {
        calls.push({
          ptyProcessId: input.ptyProcessId,
          gracefulTimeoutMs: input.gracefulTimeoutMs,
          ...(input.force === undefined ? {} : { force: input.force }),
        });
        return 'terminated_live' as const;
      }),
  };

  const running = (commandName: string, ptyProcessId: number) => ({
    states: [commandState({ commandName, status: 'running', activePtyProcessId: ptyProcessId })],
    runs: [commandRun({ commandName, status: 'running', ptyProcessId })],
    pty,
  });

  try {
    // 1. Default 10s when no gracePeriod is configured.
    await runCommandScenario(
      fixture.rootPath,
      ({ service }) => service.stop({ worktreeId: 10, commandName: 'web' }),
      running('web', 101),
    );
    // 2. Configured gracePeriod (30s) overrides default.
    await runCommandScenario(
      fixture.rootPath,
      ({ service }) => service.stop({ worktreeId: 10, commandName: 'db' }),
      running('db', 102),
    );
    // 3. Explicit gracePeriodMs override beats configured gracePeriod.
    await runCommandScenario(
      fixture.rootPath,
      ({ service }) => service.stop({ worktreeId: 10, commandName: 'db', gracePeriodMs: 5_000 }),
      running('db', 103),
    );
    // 4. force: true beats configured gracePeriod on stop.
    await runCommandScenario(
      fixture.rootPath,
      ({ service }) => service.stop({ worktreeId: 10, commandName: 'db', force: true }),
      running('db', 104),
    );
    // 5. restart honors configured gracePeriod, explicit override, and force.
    await runCommandScenario(
      fixture.rootPath,
      ({ service }) => service.restart({ worktreeId: 10, commandName: 'db' }),
      running('db', 105),
    );
    await runCommandScenario(
      fixture.rootPath,
      ({ service }) => service.restart({ worktreeId: 10, commandName: 'db', gracePeriodMs: 2_500 }),
      running('db', 106),
    );
    await runCommandScenario(
      fixture.rootPath,
      ({ service }) => service.restart({ worktreeId: 10, commandName: 'db', force: true }),
      running('db', 107),
    );
    // 6. Removed command falls back to 10s default unless overridden.
    await runCommandScenario(
      fixture.rootPath,
      ({ service }) => service.stop({ worktreeId: 10, commandName: 'removed' }),
      running('removed', 108),
    );
    await runCommandScenario(
      fixture.rootPath,
      ({ service }) =>
        service.stop({ worktreeId: 10, commandName: 'removed', gracePeriodMs: 1_500 }),
      running('removed', 109),
    );
  } finally {
    fixture.cleanup();
  }

  assert.deepEqual(calls, [
    { ptyProcessId: 101, gracefulTimeoutMs: 10_000 },
    { ptyProcessId: 102, gracefulTimeoutMs: 30_000 },
    { ptyProcessId: 103, gracefulTimeoutMs: 5_000 },
    { ptyProcessId: 104, gracefulTimeoutMs: 30_000, force: true },
    { ptyProcessId: 105, gracefulTimeoutMs: 30_000 },
    { ptyProcessId: 106, gracefulTimeoutMs: 2_500 },
    { ptyProcessId: 107, gracefulTimeoutMs: 30_000, force: true },
    { ptyProcessId: 108, gracefulTimeoutMs: 10_000 },
    { ptyProcessId: 109, gracefulTimeoutMs: 1_500 },
  ]);
});

test('deactivate, preDelete, and worktree delete/prune honor configured gracePeriod and fall back on removed commands', async () => {
  const fixture = createFixture();
  const lifecycleConfig = `
commands:
  - name: db
    command: postgres
    gracePeriod: 45s
  - name: keep-on-predelete
    command: emulator
    gracePeriod: 1m
    lifecycle:
      preDelete:
        stop: false
`;
  writeConfig(fixture.rootPath, lifecycleConfig);

  const calls: Array<{ readonly ptyProcessId: number; readonly gracefulTimeoutMs: number }> = [];
  const pty: CommandRepositoryOptions['pty'] = {
    terminate: (input) =>
      Effect.sync(() => {
        calls.push({
          ptyProcessId: input.ptyProcessId,
          gracefulTimeoutMs: input.gracefulTimeoutMs,
        });
        return 'terminated_live' as const;
      }),
  };

  try {
    // Deactivation honors configured gracePeriod (45s) and falls back to 10s for swept commands.
    await deactivate({
      config: lifecycleConfig,
      states: [
        commandState({ commandName: 'db', status: 'running', activePtyProcessId: 201 }),
        commandState({ commandName: 'swept', status: 'running', activePtyProcessId: 202 }),
      ],
      runs: [
        { ...commandRun({ commandName: 'db', status: 'running', ptyProcessId: 201 }), id: 1 },
        { ...commandRun({ commandName: 'swept', status: 'running', ptyProcessId: 202 }), id: 2 },
      ],
      pty,
    });

    // Worktree delete honors gracePeriod on both preDelete (`db` -> 45s) and stopAllManagedCommands (`keep-on-predelete` -> 60s, `removed` -> 10s).
    const deleteStates = [
      commandState({ commandName: 'db', status: 'running', activePtyProcessId: 301 }),
      commandState({
        commandName: 'keep-on-predelete',
        status: 'running',
        activePtyProcessId: 302,
      }),
      commandState({ commandName: 'removed', status: 'running', activePtyProcessId: 303 }),
    ];
    const deleteRunning: CommandStateRow[] = [];
    await runCommandScenario(
      fixture.rootPath,
      ({ service }) =>
        Effect.sync(() => {
          deleteRunning.push(...deleteStates.slice(1));
        }).pipe(Effect.andThen(service.cleanupBeforeWorktreeDelete({ worktreeId: 10 }))),
      {
        states: deleteStates,
        runningStates: deleteRunning,
        runs: [
          { ...commandRun({ commandName: 'db', status: 'running', ptyProcessId: 301 }), id: 1 },
          {
            ...commandRun({
              commandName: 'keep-on-predelete',
              status: 'running',
              ptyProcessId: 302,
            }),
            id: 2,
          },
          {
            ...commandRun({ commandName: 'removed', status: 'running', ptyProcessId: 303 }),
            id: 3,
          },
        ],
        pty,
      },
    );

    // Worktree prune also honors configured gracePeriod via stopAllManagedCommands.
    const pruneStates = [
      commandState({ commandName: 'db', status: 'running', activePtyProcessId: 401 }),
    ];
    const pruneRunning: CommandStateRow[] = [];
    await runCommandScenario(
      fixture.rootPath,
      ({ service }) =>
        Effect.sync(() => {
          pruneRunning.push(...pruneStates);
        }).pipe(Effect.andThen(service.cleanupBeforeWorktreePrune({ worktreeId: 10 }))),
      {
        states: pruneStates,
        runningStates: pruneRunning,
        runs: [
          { ...commandRun({ commandName: 'db', status: 'running', ptyProcessId: 401 }), id: 1 },
        ],
        pty,
      },
    );
  } finally {
    fixture.cleanup();
  }

  assert.deepEqual(calls, [
    { ptyProcessId: 201, gracefulTimeoutMs: 45_000 },
    { ptyProcessId: 202, gracefulTimeoutMs: 10_000 },
    { ptyProcessId: 301, gracefulTimeoutMs: 45_000 },
    { ptyProcessId: 302, gracefulTimeoutMs: 60_000 },
    { ptyProcessId: 303, gracefulTimeoutMs: 10_000 },
    { ptyProcessId: 401, gracefulTimeoutMs: 45_000 },
  ]);
});

test('a concurrent --force stop cuts short an in-flight graceful stop while the first stop keeps ownership', async () => {
  const fixture = createFixture();
  writeConfig(
    fixture.rootPath,
    `
commands:
  - name: db
    command: postgres
    gracePeriod: 3m
`,
  );
  const entered = Deferred.makeUnsafe<void>();
  const escalated = Deferred.makeUnsafe<void>();
  let escalatedPtyId: number | null = null;
  let terminateCalls = 0;

  try {
    const { result, recorder } = await runCommandScenario(
      fixture.rootPath,
      ({ service }) =>
        Effect.gen(function* () {
          const gracefulStop = yield* Effect.forkChild(
            service.stop({ worktreeId: 10, commandName: 'db' }),
          );
          yield* Deferred.await(entered);

          // Concurrent --force arrives while the 3m graceful stop is waiting.
          const forceStop = yield* service.stop({
            worktreeId: 10,
            commandName: 'db',
            force: true,
          });
          const firstStop = yield* Fiber.join(gracefulStop);
          return { firstStop, forceStop };
        }),
      {
        states: [commandState({ commandName: 'db', status: 'running', activePtyProcessId: 501 })],
        runs: [
          { ...commandRun({ commandName: 'db', status: 'running', ptyProcessId: 501 }), id: 1 },
        ],
        pty: {
          terminate: () =>
            Effect.gen(function* () {
              terminateCalls += 1;
              yield* Deferred.succeed(entered, undefined);
              yield* Deferred.await(escalated);
              return 'terminated_live' as const;
            }),
          escalateTermination: ({ ptyProcessId }) =>
            Effect.gen(function* () {
              escalatedPtyId = ptyProcessId;
              yield* Deferred.succeed(escalated, undefined);
              return true;
            }),
        },
      },
    );

    assert.equal(escalatedPtyId, 501);
    assert.equal(terminateCalls, 1);
    assert.equal(result.firstStop.summary.status, 'stopped');
    assert.equal(result.forceStop.summary.status, 'stopped');
    assert.deepEqual(recorder.published, [{ commandName: 'db', status: 'stopped' }]);
  } finally {
    fixture.cleanup();
  }
});

test('closing the CommandService scope during a long graceful stop escalates in-flight graces promptly', async () => {
  const fixture = createFixture();
  writeConfig(
    fixture.rootPath,
    `
commands:
  - name: db
    command: postgres
    gracePeriod: 3m
`,
  );
  const entered = Deferred.makeUnsafe<void>();
  const escalated = Deferred.makeUnsafe<void>();
  let escalateAllCount = 0;

  try {
    const startedAt = Date.now();
    await runCommandScenario(
      fixture.rootPath,
      ({ internalEvents }) =>
        Effect.gen(function* () {
          yield* internalEvents.publish({
            type: 'worktree_activation_change',
            previousWorktreeId: 10,
            nextWorktreeId: null,
            cause: 'active_context_changed',
          });
          // Wait until the deactivation fiber is blocked inside the 3m graceful stop,
          // then let `runCommandScenario` close `CommandService`'s scope immediately.
          yield* Deferred.await(entered);
        }),
      {
        states: [commandState({ commandName: 'db', status: 'running', activePtyProcessId: 601 })],
        runs: [
          { ...commandRun({ commandName: 'db', status: 'running', ptyProcessId: 601 }), id: 1 },
        ],
        pty: {
          terminate: () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(entered, undefined);
              yield* Deferred.await(escalated);
              return 'terminated_live' as const;
            }).pipe(Effect.uninterruptible),
          escalateAllTerminations: Effect.gen(function* () {
            escalateAllCount += 1;
            yield* Deferred.succeed(escalated, undefined);
          }),
        },
      },
    );
    const elapsedMs = Date.now() - startedAt;

    assert.equal(escalateAllCount, 1);
    assert.ok(
      elapsedMs < 2_000,
      `expected scope close inside shutdown budget, took ${elapsedMs}ms`,
    );
  } finally {
    fixture.cleanup();
  }
});

test('interrupting a restart caller mid-stop still finishes stopping and relaunches the command', async () => {
  const fixture = createFixture();
  writeConfig(
    fixture.rootPath,
    `
commands:
  - name: db
    command: postgres
    gracePeriod: 30s
`,
  );
  const entered = Deferred.makeUnsafe<void>();
  const releaseStop = Deferred.makeUnsafe<void>();
  const launched = Deferred.makeUnsafe<void>();

  try {
    const { recorder } = await runCommandScenario(
      fixture.rootPath,
      ({ service }) =>
        Effect.gen(function* () {
          const caller = yield* Effect.forkChild(
            service.restart({ worktreeId: 10, commandName: 'db' }),
          );
          yield* Deferred.await(entered);
          // Simulate HTTP client disconnect while the graceful stop is still waiting.
          yield* Fiber.interrupt(caller);
          // Now the graceful stop finishes; the service-owned restart fiber must still relaunch.
          yield* Deferred.succeed(releaseStop, undefined);
          yield* Deferred.await(launched);
        }),
      {
        states: [commandState({ commandName: 'db', status: 'running', activePtyProcessId: 701 })],
        runs: [
          { ...commandRun({ commandName: 'db', status: 'running', ptyProcessId: 701 }), id: 1 },
        ],
        pty: {
          terminate: () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(entered, undefined);
              yield* Deferred.await(releaseStop);
              return 'terminated_live' as const;
            }).pipe(Effect.uninterruptible),
          allocateLaunch: (input) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(launched, undefined);
              return {
                ptyProcessId: 702,
                start: Effect.succeed({
                  ptyProcessId: 702,
                  command: input.command,
                  args: input.args,
                  cwd: input.cwd,
                  logPath: null,
                }),
                abandon: Effect.void,
              };
            }),
        },
      },
    );

    assert.deepEqual(recorder.terminated, [701]);
    assert.deepEqual(recorder.launched, ['postgres']);
  } finally {
    fixture.cleanup();
  }
});

test('stopAllManagedCommands logs a warning when falling back to default grace on unreadable config', async () => {
  const fixture = createFixture();
  writeConfig(fixture.rootPath, 'commands: [not: valid: yaml');
  const runningStates: CommandStateRow[] = [];
  const state = commandState({ commandName: 'db', status: 'running', activePtyProcessId: 801 });

  try {
    const { recorder } = await runCommandScenario(
      fixture.rootPath,
      ({ service }) =>
        Effect.sync(() => {
          runningStates.push(state);
        }).pipe(Effect.andThen(service.cleanupBeforeWorktreePrune({ worktreeId: 10 }))),
      {
        states: [state],
        runningStates,
        runs: [
          { ...commandRun({ commandName: 'db', status: 'running', ptyProcessId: 801 }), id: 1 },
        ],
      },
    );

    assert.deepEqual(recorder.terminated, [801]);
    assert.ok(
      recorder.logs.some(
        (line) =>
          line.includes(
            'Command stop falling back to default grace period due to unreadable config',
          ) && line.includes('worktreeId=10'),
      ),
    );
  } finally {
    fixture.cleanup();
  }
});
