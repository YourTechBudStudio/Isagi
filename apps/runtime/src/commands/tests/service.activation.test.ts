import assert from 'node:assert/strict';
import test from 'node:test';

import { Effect, Fiber } from 'effect';

import { type WorktreeCommandConfig } from '../../projects/index.js';
import { defaultCommandLifecycle } from '../../projects/testing.js';
import { buildActivationPlan } from '../lifecycle.js';
import type { CommandStateRow } from '../repository.js';
import {
  commandPortProbe,
  commandRun,
  commandState,
  createFixture,
  fakePtyProcessRow,
  runCommandScenario,
  systemError,
  type CommandRepositoryOptions,
  type CommandScenarioRecorder,
  waitForLog,
  writeConfig,
} from './test-support.js';

/**
 * What a worktree switch does to that worktree's commands.
 *
 * Leaving suspends what the user configured Isagi to stop, plus anything still
 * running that the config no longer names — but never a documented keep-alive
 * command, and never anything at all when the config cannot be read. Arriving
 * resumes every suspended command, and first-starts opt-ins that have never
 * run. A runtime restart counts as arriving, and also brings back interrupted
 * keep-alive commands in every other worktree. Every entry re-checks both the
 * durable state and the config inside the command's lock, so newer intent
 * always beats the plan.
 */

const configuredCommands = `
commands:
  - name: dev
    command: pnpm dev
  - name: db
    command: docker compose up
    lifecycle:
      deactivate:
        stop: false
`;

const automationCommand = `
commands:
  - name: auto
    command: pnpm auto
    lifecycle:
      activate:
        start: true
`;

async function switchWorktrees(
  input: {
    readonly config: string;
    readonly previousWorktreeId?: number | null | undefined;
    readonly nextWorktreeId?: number | null | undefined;
    readonly cause?: 'active_context_changed' | 'startup_restored' | undefined;
    readonly states?: CommandStateRow[] | undefined;
  } & Pick<
    CommandRepositoryOptions,
    'runs' | 'pty' | 'ptyProcess' | 'afterListStates' | 'beforeFindState' | 'portProbe'
  > & {
      // Receives the fixture's worktree root, so a hook can rewrite its config.
      readonly onFixture?: ((rootPath: string) => void) | undefined;
    },
) {
  const fixture = createFixture();
  writeConfig(fixture.rootPath, input.config);
  input.onFixture?.(fixture.rootPath);
  const previousWorktreeId =
    input.previousWorktreeId === undefined ? null : input.previousWorktreeId;
  const nextWorktreeId = input.nextWorktreeId === undefined ? 10 : input.nextWorktreeId;
  try {
    return await runCommandScenario(
      fixture.rootPath,
      ({ internalEvents, recorder: progress }) =>
        Effect.gen(function* () {
          yield* internalEvents.publish({
            type: 'worktree_activation_change',
            previousWorktreeId,
            nextWorktreeId,
            cause: input.cause ?? 'active_context_changed',
          });
          yield* waitForLog(
            progress,
            input.cause === 'startup_restored'
              ? 'Command keep-alive resume pass completed'
              : nextWorktreeId === null
                ? 'Command deactivation pass completed'
                : 'Command activation pass completed',
          );
        }),
      {
        states: input.states ?? [],
        runs: input.runs ?? [],
        ptyProcess: input.ptyProcess ?? fakePtyProcessRow(),
        ...(input.pty ? { pty: input.pty } : {}),
        ...(input.afterListStates ? { afterListStates: input.afterListStates } : {}),
        ...(input.beforeFindState ? { beforeFindState: input.beforeFindState } : {}),
        ...(input.portProbe ? { portProbe: input.portProbe } : {}),
      },
    );
  } finally {
    fixture.cleanup();
  }
}

function running(commandName: string, ptyProcessId: number): CommandStateRow {
  return { ...commandState({ commandName, status: 'running' }), activePtyProcessId: ptyProcessId };
}

function suspendedNames(recorder: CommandScenarioRecorder) {
  return recorder.transitions
    .filter((entry) => entry.status === 'suspended')
    .map((entry) => entry.commandName);
}

test('leaving a worktree suspends configured defaults and leaves keep-alive commands running', async () => {
  const { recorder } = await switchWorktrees({
    config: configuredCommands,
    previousWorktreeId: 10,
    nextWorktreeId: null,
    states: [running('dev', 123), running('db', 456)],
    runs: [
      { ...commandRun({ commandName: 'dev', status: 'running', ptyProcessId: 123 }), id: 1 },
      { ...commandRun({ commandName: 'db', status: 'running', ptyProcessId: 456 }), id: 2 },
    ],
  });

  // `deactivate.stop: false` is never even a candidate.
  assert.deepEqual(recorder.terminated, [123]);
  assert.deepEqual(suspendedNames(recorder), ['dev']);
  assert.deepEqual(recorder.published, [{ commandName: 'dev', status: 'suspended' }]);
});

test('the sweep suspends a running command the config no longer names', async () => {
  const { recorder } = await switchWorktrees({
    config: configuredCommands,
    previousWorktreeId: 10,
    nextWorktreeId: null,
    states: [running('old dev', 321)],
    runs: [
      { ...commandRun({ commandName: 'old dev', status: 'running', ptyProcessId: 321 }), id: 1 },
    ],
  });

  assert.deepEqual(recorder.terminated, [321]);
  assert.deepEqual(suspendedNames(recorder), ['old dev']);
  assert.ok(
    recorder.logs.some((line) =>
      line.includes(
        'Command deactivation pass completed worktreeId=10 suspended=1 consideredUnconfigured=1',
      ),
    ),
  );
});

test('an unreadable config skips the whole deactivation pass rather than risk a keep-alive command', async () => {
  const fixture = createFixture();
  writeConfig(fixture.rootPath, 'commands:\n  - name: dev\n    command: [oops\n');
  try {
    const { recorder } = await runCommandScenario(
      fixture.rootPath,
      ({ internalEvents, recorder: progress }) =>
        Effect.gen(function* () {
          yield* internalEvents.publish({
            type: 'worktree_activation_change',
            previousWorktreeId: 10,
            nextWorktreeId: null,
            cause: 'active_context_changed',
          });
          yield* waitForLog(
            progress,
            'Command lifecycle skipped for an unreadable config pass=deactivate',
          );
        }),
      {
        states: [running('dev', 123)],
        runs: [
          { ...commandRun({ commandName: 'dev', status: 'running', ptyProcessId: 123 }), id: 1 },
        ],
      },
    );

    assert.deepEqual(recorder.terminated, []);
    assert.deepEqual(recorder.transitions, []);
  } finally {
    fixture.cleanup();
  }
});

test('a user-driven return resumes only suspended commands', async () => {
  const { recorder } = await switchWorktrees({
    config: configuredCommands,
    states: [
      commandState({ commandName: 'dev', status: 'suspended' }),
      commandState({ commandName: 'db', status: 'exited' }),
    ],
  });

  assert.deepEqual(recorder.launched, ['pnpm dev']);
  assert.ok(
    recorder.logs.some((line) =>
      line.includes('Command activation launch commandName=dev reason=resume'),
    ),
  );
});

test('a runtime restart resumes a suspended command in the active worktree', async () => {
  const { recorder } = await switchWorktrees({
    config: configuredCommands,
    cause: 'startup_restored',
    states: [commandState({ commandName: 'dev', status: 'suspended' })],
  });

  // Once: the keep-alive pass that follows skips the active worktree.
  assert.deepEqual(recorder.launched, ['pnpm dev']);
  assert.ok(
    recorder.logs.some(
      (line) => line.includes('Command activation pass completed') && line.includes('resumed=1 '),
    ),
  );
});

test('a runtime restart resumes keep-alive commands outside the active worktree only', async () => {
  const { recorder } = await switchWorktrees({
    config: configuredCommands,
    cause: 'startup_restored',
    // Worktree 10 is not the active one: a suspended `dev` waits for its
    // worktree's activation, while the keep-alive `db` comes back now.
    nextWorktreeId: null,
    states: [
      commandState({ commandName: 'dev', status: 'suspended' }),
      commandState({ id: 2, commandName: 'db', status: 'suspended' }),
    ],
  });

  assert.deepEqual(recorder.launched, ['docker compose up']);
  assert.ok(
    recorder.logs.some(
      (line) =>
        line.includes('Command keep-alive resume pass completed') && line.includes('resumed=1 '),
    ),
  );
});

test('a keep-alive command whose config turned deactivate.stop on stays suspended', async () => {
  // The pass selects `db` as keep-alive, then the config changes before its
  // executor takes the lock. The newer config wins: `db` now waits for its
  // worktree's activation like any other suspended command.
  let rootPath = '';
  let flipped = false;
  const { recorder } = await switchWorktrees({
    config: configuredCommands,
    cause: 'startup_restored',
    nextWorktreeId: null,
    states: [commandState({ id: 2, commandName: 'db', status: 'suspended' })],
    onFixture: (path) => {
      rootPath = path;
    },
    beforeFindState: () => {
      if (flipped) return;
      flipped = true;
      writeConfig(rootPath, configuredCommands.replace('stop: false', 'stop: true'));
    },
  });

  assert.deepEqual(recorder.launched, []);
  assert.ok(
    recorder.logs.some((line) =>
      line.includes('Command activation entry discarded commandName=db reason=keep_alive'),
    ),
  );
});

test('activation first-starts an opt-in command that has never run', async () => {
  const { recorder } = await switchWorktrees({ config: automationCommand });

  assert.deepEqual(recorder.launched, ['pnpm auto']);
  assert.ok(
    recorder.logs.some((line) =>
      line.includes('Command activation launch commandName=auto reason=automation'),
    ),
  );
});

test('activation first-starts an idle opt-in command', async () => {
  const { recorder } = await switchWorktrees({
    config: automationCommand,
    states: [commandState({ commandName: 'auto', status: 'idle' })],
  });

  assert.deepEqual(recorder.launched, ['pnpm auto']);
});

for (const status of ['exited', 'failed', 'stopped'] as const) {
  test(`activation does not restart an opt-in command that already ${status}`, async () => {
    const { recorder } = await switchWorktrees({
      config: automationCommand,
      states: [commandState({ commandName: 'auto', status })],
    });

    assert.deepEqual(recorder.launched, []);
    assert.ok(
      recorder.logs.some(
        (line) =>
          line.includes('Command activation pass completed') &&
          line.includes('resumed=0 automated=0 '),
      ),
    );
  });
}

test('an explicit stop between the snapshot and the launch discards the resume', async () => {
  const { recorder } = await switchWorktrees({
    config: configuredCommands,
    states: [commandState({ commandName: 'dev', status: 'suspended' })],
    // The user pressed Stop while the pass was still working through its plan.
    afterListStates: (states) => {
      const state = states.find((candidate) => candidate.commandName === 'dev');
      if (state) states.splice(states.indexOf(state), 1, { ...state, status: 'stopped' });
    },
  });

  assert.deepEqual(recorder.launched, []);
  assert.ok(
    recorder.logs.some((line) =>
      line.includes(
        'Command activation entry discarded commandName=dev reason=resume because=state_changed',
      ),
    ),
  );
});

test('an activate.start flipped off after planning discards the automation entry', async () => {
  const fixture = createFixture();
  writeConfig(fixture.rootPath, automationCommand);
  try {
    const { recorder } = await runCommandScenario(
      fixture.rootPath,
      ({ internalEvents, recorder: progress }) =>
        Effect.gen(function* () {
          yield* internalEvents.publish({
            type: 'worktree_activation_change',
            previousWorktreeId: null,
            nextWorktreeId: 10,
            cause: 'active_context_changed',
          });
          yield* waitForLog(progress, 'Command activation pass completed');
        }),
      {
        states: [],
        afterListStates: () => {
          writeConfig(
            fixture.rootPath,
            `
commands:
  - name: auto
    command: pnpm auto
`,
          );
        },
      },
    );

    assert.deepEqual(recorder.launched, []);
    assert.ok(
      recorder.logs.some((line) =>
        line.includes(
          'Command activation entry discarded commandName=auto reason=automation because=config_changed',
        ),
      ),
    );
  } finally {
    fixture.cleanup();
  }
});

test('a command removed from config after planning discards its resume', async () => {
  const fixture = createFixture();
  writeConfig(fixture.rootPath, configuredCommands);
  try {
    const { recorder } = await runCommandScenario(
      fixture.rootPath,
      ({ internalEvents, recorder: progress }) =>
        Effect.gen(function* () {
          yield* internalEvents.publish({
            type: 'worktree_activation_change',
            previousWorktreeId: null,
            nextWorktreeId: 10,
            cause: 'active_context_changed',
          });
          yield* waitForLog(progress, 'Command activation pass completed');
        }),
      {
        states: [commandState({ commandName: 'dev', status: 'suspended' })],
        afterListStates: () => {
          writeConfig(fixture.rootPath, 'commands: []\n');
        },
      },
    );

    assert.deepEqual(recorder.launched, []);
    assert.ok(
      recorder.logs.some((line) =>
        line.includes(
          'Command activation entry discarded commandName=dev reason=resume because=config_removed',
        ),
      ),
    );
  } finally {
    fixture.cleanup();
  }
});

test('a suspended command missing from the config stays suspended and resumes when it returns', async () => {
  const fixture = createFixture();
  writeConfig(fixture.rootPath, 'commands: []\n');
  try {
    const { recorder } = await runCommandScenario(
      fixture.rootPath,
      ({ internalEvents, recorder: progress }) =>
        Effect.gen(function* () {
          yield* internalEvents.publish({
            type: 'worktree_activation_change',
            previousWorktreeId: null,
            nextWorktreeId: 10,
            cause: 'active_context_changed',
          });
          yield* waitForLog(progress, 'resumed=0 ');
          // The command comes back to the config; the intent was still there.
          writeConfig(fixture.rootPath, configuredCommands);
          yield* internalEvents.publish({
            type: 'worktree_activation_change',
            previousWorktreeId: null,
            nextWorktreeId: 10,
            cause: 'active_context_changed',
          });
          yield* waitForLog(progress, 'resumed=1 ');
        }),
      {
        states: [commandState({ commandName: 'dev', status: 'suspended' })],
        ptyProcess: fakePtyProcessRow(),
      },
    );

    assert.deepEqual(recorder.launched, ['pnpm dev']);
  } finally {
    fixture.cleanup();
  }
});

test('an activation event for a deleted worktree is logged without failing the pass', async () => {
  const fixture = createFixture();
  writeConfig(fixture.rootPath, configuredCommands);
  try {
    const { recorder } = await runCommandScenario(
      fixture.rootPath,
      ({ internalEvents, recorder: progress }) =>
        Effect.gen(function* () {
          yield* internalEvents.publish({
            type: 'worktree_activation_change',
            previousWorktreeId: 99,
            nextWorktreeId: 10,
            cause: 'active_context_changed',
          });
          // The pass survives the missing worktree and still activates the next.
          yield* waitForLog(progress, 'Command activation pass completed');
        }),
      { states: [] },
    );

    assert.ok(
      recorder.logs.some((line) =>
        line.includes('Command lifecycle step failed operation=deactivate'),
      ),
    );
  } finally {
    fixture.cleanup();
  }
});

test('a command with a state row is swept even when its launch is still in flight', async () => {
  const fixture = createFixture();
  writeConfig(
    fixture.rootPath,
    `
commands:
  - name: sweeper
    command: pnpm sweeper
`,
  );
  // The launch is held open at its prune step until the deactivation pass has
  // taken its snapshot — a hook, not a timer, so the ordering under test is the
  // one that actually runs.
  let releaseLaunch: (() => void) | null = null;
  try {
    const { recorder } = await runCommandScenario(
      fixture.rootPath,
      ({ service, internalEvents, recorder: progress }) =>
        Effect.gen(function* () {
          const launching = yield* Effect.forkChild(
            service.run({ worktreeId: 10, commandName: 'sweeper' }),
          );
          yield* waitForLog(progress, 'launch-gate-entered');
          // The command leaves the config while its launch is in flight.
          writeConfig(fixture.rootPath, 'commands: []\n');
          yield* internalEvents.publish({
            type: 'worktree_activation_change',
            previousWorktreeId: 10,
            nextWorktreeId: null,
            cause: 'active_context_changed',
          });
          yield* Fiber.await(launching);
          yield* waitForLog(progress, 'Command deactivation pass completed');
        }),
      {
        // A prior outcome, so the command has a state row before the pass runs.
        states: [commandState({ commandName: 'sweeper', status: 'stopped' })],
        ptyProcess: fakePtyProcessRow({ id: 902, status: 'running' }),
        // The pass has snapshotted; let the launch complete and take its lock
        // back, so the sweep's own read happens after the marker is durable.
        afterListStates: () => releaseLaunch?.(),
        pruneOutcome: () =>
          Effect.suspend(() => {
            const gate = new Promise<void>((resolve) => {
              releaseLaunch = resolve;
            });
            return Effect.logInfo('launch-gate-entered').pipe(
              Effect.andThen(Effect.promise(() => gate)),
            );
          }),
      },
    );

    // The snapshot enumerated it from its state row, the lock serialized the two,
    // and the fresh read inside the lock saw the launch's `running`.
    assert.deepEqual(suspendedNames(recorder), ['sweeper']);
  } finally {
    fixture.cleanup();
  }
});

test('a command with no state row at the snapshot survives the pass it raced', async () => {
  const fixture = createFixture();
  writeConfig(
    fixture.rootPath,
    `
commands:
  - name: sweeper
    command: pnpm sweeper
`,
  );
  let releaseLaunch: (() => void) | null = null;
  try {
    const { recorder } = await runCommandScenario(
      fixture.rootPath,
      ({ service, internalEvents, recorder: progress }) =>
        Effect.gen(function* () {
          const launching = yield* Effect.forkChild(
            service.run({ worktreeId: 10, commandName: 'sweeper' }),
          );
          yield* waitForLog(progress, 'launch-gate-entered');
          writeConfig(fixture.rootPath, 'commands: []\n');
          yield* internalEvents.publish({
            type: 'worktree_activation_change',
            previousWorktreeId: 10,
            nextWorktreeId: null,
            cause: 'active_context_changed',
          });
          yield* waitForLog(progress, 'Command deactivation pass completed');
          releaseLaunch?.();
          yield* Fiber.await(launching);
        }),
      {
        // No command-state footprint at snapshot time: the durable `running`
        // marker is the launch's linearization point, and this launch reaches it
        // afterwards. Documented policy — the command survives this pass, and
        // the next switch (which will find its state row) suspends it.
        states: [],
        ptyProcess: fakePtyProcessRow({ id: 902, status: 'running' }),
        pruneOutcome: () =>
          Effect.suspend(() => {
            const gate = new Promise<void>((resolve) => {
              releaseLaunch = resolve;
            });
            return Effect.logInfo('launch-gate-entered').pipe(
              Effect.andThen(Effect.promise(() => gate)),
            );
          }),
      },
    );

    assert.deepEqual(suspendedNames(recorder), []);
    assert.ok(
      recorder.logs.some((line) =>
        line.includes('Command deactivation pass completed worktreeId=10 suspended=0 '),
      ),
    );
    assert.deepEqual(recorder.published.at(-1), { commandName: 'sweeper', status: 'running' });
  } finally {
    fixture.cleanup();
  }
});

// The plan is a pure decision over one snapshot, so it can be read and checked
// directly — no service, no repository, no config file.

function configuredCommand(input: {
  readonly name: string;
  readonly activateStart?: boolean | undefined;
}): WorktreeCommandConfig {
  return {
    name: input.name,
    command: `pnpm ${input.name}`,
    cwd: null,
    env: {},
    envFiles: [],
    ports: [],
    gracePeriodMs: null,
    lifecycle: {
      ...defaultCommandLifecycle,
      activate: { start: input.activateStart ?? false },
    },
  };
}

test('the activation plan resumes suspended commands on every activation', () => {
  const commands = [configuredCommand({ name: 'dev' })];
  const states = [commandState({ commandName: 'dev', status: 'suspended' })];

  for (const cause of ['active_context_changed', 'startup_restored'] as const) {
    assert.deepEqual(buildActivationPlan({ commands, states, cause }), [
      { commandName: 'dev', reason: 'resume' },
    ]);
  }
});

test('the activation plan first-starts an opt-in only with no prior outcome', () => {
  const commands = [configuredCommand({ name: 'auto', activateStart: true })];
  const plan = (status: CommandStateRow['status'] | 'absent') =>
    buildActivationPlan({
      commands,
      states: status === 'absent' ? [] : [commandState({ commandName: 'auto', status })],
      cause: 'active_context_changed',
    });

  assert.deepEqual(plan('absent'), [{ commandName: 'auto', reason: 'automation' }]);
  assert.deepEqual(plan('idle'), [{ commandName: 'auto', reason: 'automation' }]);
  for (const status of ['exited', 'failed', 'stopped', 'running'] as const) {
    assert.deepEqual(plan(status), [], `${status} must not be first-started`);
  }
  // A suspended opt-in is a resume, never a second first-start: the two sets are
  // disjoint by construction, so no precedence rule is needed.
  assert.deepEqual(plan('suspended'), [{ commandName: 'auto', reason: 'resume' }]);
});

test('the activation plan ignores a suspended command the config no longer names', () => {
  assert.deepEqual(
    buildActivationPlan({
      commands: [],
      states: [commandState({ commandName: 'dev', status: 'suspended' })],
      cause: 'active_context_changed',
    }),
    [],
  );
});

test('a resumed command comes back on the port it had', async () => {
  const probe = commandPortProbe({ inactive: [51_824] });
  const { recorder } = await switchWorktrees({
    config: `
commands:
  - name: dev
    command: pnpm dev
    ports:
      - envVar: API_PORT
`,
    states: [
      commandState({
        commandName: 'dev',
        status: 'suspended',
        resolvedPorts: [{ envVar: 'API_PORT', port: 51824, paths: [] }],
      }),
    ],
    portProbe: probe.service,
  });

  // Resume is an ordinary launch, so allocation stability costs no
  // resume-specific code: the suspension preserved the snapshot by omission and
  // the relaunch preferred it. Returning to a worktree therefore does not
  // reshuffle the addresses the user has open in a browser tab.
  assert.deepEqual(recorder.launched, ['pnpm dev']);
  assert.deepEqual(probe.calls.probed, [51_824]);
  assert.equal(probe.calls.assignments(), 0);
  assert.deepEqual(
    recorder.transitions.find((entry) => entry.resolvedPorts !== undefined)?.resolvedPorts,
    [{ envVar: 'API_PORT', port: 51_824, paths: [] }],
  );
});

test('an allocation failure during resume consumes the intent rather than re-arming it', async () => {
  const config = `
commands:
  - name: dev
    command: pnpm dev
    ports:
      - envVar: API_PORT
`;
  const suspended = commandState({
    commandName: 'dev',
    status: 'suspended',
    resolvedPorts: [{ envVar: 'API_PORT', port: 51824, paths: [] }],
  });
  // Nothing is reusable and the OS refuses every fresh assignment, which is what
  // `port_allocation_failed` actually means: not brief contention — the resolver
  // would have taken a different port for that — but a persistent operational
  // problem such as descriptor exhaustion or a permissions refusal.
  const probe = commandPortProbe({ assignFailure: systemError('EMFILE') });

  const first = await switchWorktrees({ config, states: [suspended], portProbe: probe.service });

  const failed = first.recorder.transitions.at(-1);
  assert.equal(failed?.status, 'failed');
  assert.equal(first.recorder.runs.at(-1)?.diagnosticReason, 'port_allocation_failed');
  // The failed state transition is what consumes the intent — the marker was
  // never reached — and it must not name the snapshot, so the ports the command
  // had are still its preference for a later manual start.
  assert.ok(failed !== undefined && !('resolvedPorts' in failed));

  // A second activation with the command now `failed` plans nothing: `failed` is
  // not `suspended`, so the resume is not re-armed. Presenting a failed
  // diagnostic under a state meaning "waiting to resume" would assert two
  // different truths about the same command.
  const second = await switchWorktrees({
    config,
    states: [
      commandState({
        commandName: 'dev',
        status: 'failed',
        resolvedPorts: suspended.resolvedPorts,
      }),
    ],
    portProbe: probe.service,
  });

  assert.deepEqual(second.recorder.launched, []);
  assert.ok(
    second.recorder.logs.some(
      (line) => line.includes('Command activation pass completed') && line.includes('resumed=0 '),
    ),
  );
});
