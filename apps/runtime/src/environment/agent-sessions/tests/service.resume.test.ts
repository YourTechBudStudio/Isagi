import assert from 'node:assert/strict';
import test from 'node:test';

import { ToolFault } from '@yourtechbudstudio/fluidcast-harness';
import { Effect, Exit, Layer } from 'effect';

import type { AgentHarness, AgentSessionInteractionOrigin } from '@isagi/shared/contracts';

import { ProcessTokens } from '../../../access/index.js';
import { makeFakeFluidcastSessions } from '../../../controllers/fluidcast/testing.js';
import { ControllerRegistry } from '../../../controllers/registry/index.js';
import { TerminalController } from '../../../controllers/terminal/index.js';
import {
  AgentObservations,
  HarnessAdapterError,
  HarnessLaunchers,
  ResumableSessionsUnavailableError,
  ResumableTargetError,
  type NativeRef,
} from '../../../harnesses/index.js';
import {
  AllowAllHarnessControlPlaneLayer,
  makeFakeLiveSdkSession,
  resumePlanForTest,
  resumedIdForTest,
} from '../../../harnesses/testing.js';
import { InternalEvents, type InternalEvent } from '../../../platform/events/index.js';
import { EntityLock } from '../../../platform/locks/index.js';
import { LaunchEnvironment, PtyService } from '../../../pty-processes/index.js';
import { RuntimeConfig } from '../../../runtime-config/index.js';
import { defaultRuntimeConfig } from '../../../runtime-config/testing.js';
import { SessionLifecycle } from '../../sessions/lifecycle.js';
import type { AgentSessionRow } from '../../sessions/types.js';
import { AgentSessionRepository } from '../repository.js';
import { AgentSessionService } from '../service.js';

function guiRow(id: number, harness: AgentHarness = 'claude'): AgentSessionRow {
  return {
    id,
    worktreeId: 1,
    harness,
    cwd: '/repo/wt1',
    interfaceMode: 'gui',
    activePtyProcessId: null,
    activePtyProcess: null,
    marker: { status: 'valid', diagnostic: null },
    resumeHint: { _tag: 'fresh' },
    nativeSessionIdForDiagnostics: null,
    lastSeenAt: '2026-12-15T00:00:00.000Z',
    createdAt: '2026-12-15T00:00:00.000Z',
    updatedAt: '2026-12-15T00:00:00.000Z',
  };
}

function makeHarness(options: {
  readonly rows: readonly AgentSessionRow[];
  readonly identities: ReadonlyMap<number, string | null>;
  readonly listResult?: Effect.Effect<
    readonly { readonly token: string; readonly title: string; readonly updatedAt: string }[],
    ResumableSessionsUnavailableError
  >;
  readonly prepareResult?: Effect.Effect<
    { readonly _tag: 'Resume'; readonly native: NativeRef },
    ResumableSessionsUnavailableError | ResumableTargetError
  >;
  readonly startShouldFail?: boolean;
  readonly snapshotShouldFail?: boolean;
  readonly backgroundTasks?: number;
  readonly swarmWorking?: boolean;
  readonly onList?: (inUse: readonly NativeRef[], env: NodeJS.ProcessEnv) => void;
  readonly onSdkStart?: (explicitResume: boolean | undefined) => void;
}) {
  const recordedEvents: InternalEvent[] = [];
  const eventsLayer = Layer.succeed(InternalEvents, {
    publish: (event) =>
      Effect.sync(() => {
        recordedEvents.push(event);
      }),
    subscribe: () => Effect.die('subscribe is not used'),
  });
  const rowsById = new Map(options.rows.map((r) => [r.id, r]));
  let startCount = 0;

  const launchers = HarnessLaunchers.of({
    terminal: () => Effect.die('unused'),
    headless: () => Effect.die('unused'),
    readHarnessQuota: () => Effect.die('unused'),
    listResumableSessions: (input) => {
      options.onList?.(input.inUse, input.environment);
      return options.listResult ?? Effect.succeed([]);
    },
    prepareResume: (input) => {
      options.onList?.(input.inUse, input.environment);
      return (
        options.prepareResult ??
        Effect.succeed({
          _tag: 'Resume' as const,
          native: (
            resumePlanForTest('target-1') as { readonly _tag: 'Resume'; readonly native: NativeRef }
          ).native,
          origin: 'user_switch' as const,
        })
      );
    },
    sdkSession: (input) =>
      Effect.gen(function* () {
        startCount += 1;
        options.onSdkStart?.(
          input.resume._tag === 'Resume' && input.resume.origin === 'user_switch',
        );
        if (options.startShouldFail && startCount > 1) {
          return yield* new HarnessAdapterError('sdk_start_timeout', 'simulated start failure');
        }
        const fake = yield* makeFakeLiveSdkSession({
          executionId: input.executionId,
          harness: input.session.harness,
          sessionId: resumedIdForTest(input.resume) ?? 'initial-ses',
        });
        if (startCount === 1 && options.snapshotShouldFail) {
          return {
            ...fake.session,
            snapshot: Effect.fail(new ToolFault({ reason: 'SnapshotUnavailable' })),
          };
        }
        const bg = startCount === 1 ? (options.backgroundTasks ?? 0) : 0;
        const swarmWorking = startCount === 1 && options.swarmWorking === true;
        if (bg === 0 && !swarmWorking) return fake.session;
        return {
          ...fake.session,
          snapshot: Effect.map(fake.session.snapshot, (snap) => ({
            ...snap,
            backgroundTasks: bg,
            ...(swarmWorking
              ? {
                  swarm: {
                    title: 'Swarm',
                    anchorToolUseId: null,
                    status: 'live' as const,
                    working: true,
                    span: { state: 'running' as const, startedAt: 1 },
                    members: [],
                    messages: [],
                  },
                }
              : {}),
          })),
        };
      }),
  });

  const launchersLayer = Layer.succeed(HarnessLaunchers, launchers);
  const launchEnvLayer = Layer.succeed(LaunchEnvironment, {
    userEnvironment: { CUSTOM_ENV: 'from-user-shell' },
    forProcess: () => Effect.succeed({ CUSTOM_ENV: 'from-user-shell' }),
  });

  const registryLayer = ControllerRegistry.layerNoDeps.pipe(
    Layer.provide(launchersLayer),
    Layer.provide(launchEnvLayer),
    Layer.provide(ProcessTokens.layer),
    Layer.provide(eventsLayer),
  );

  const repositoryLayer = Layer.succeed(AgentSessionRepository, {
    create: () => Effect.die('unused'),
    find: (id) => Effect.succeed(rowsById.get(id) ?? null),
    findPlacement: (id) =>
      Effect.succeed(rowsById.has(id) ? { surfaceId: 10, paneId: 100 + id } : null),
    findProjectId: () => Effect.succeed(1),
    listPlaced: (filter) =>
      Effect.succeed(
        options.rows
          .filter((row) => filter.worktreeId === undefined || row.worktreeId === filter.worktreeId)
          .map((session) => ({ session, surfaceId: 10, paneId: 100 + session.id })),
      ),
    setActivePtyProcess: () => Effect.void,
    setInterfaceMode: () => Effect.void,
    findByActivePtyProcessId: () => Effect.die('unused'),
    listOrphans: () => Effect.die('unused'),
    listIds: Effect.die('unused'),
    delete: () => Effect.die('unused'),
  });

  const observationsLayer = Layer.succeed(AgentObservations, {
    view: () => Effect.die('unused'),
    refresh: () => Effect.die('unused'),
    resumePlan: (session) => {
      const id = options.identities.get(session.id) ?? null;
      return Effect.succeed(id === null ? ({ _tag: 'Fresh' } as const) : resumePlanForTest(id));
    },
    terminalAdmission: () => Effect.die('unused'),
    readConversation: () => Effect.die('unused'),
    recordConversationReset: () => Effect.die('unused'),
  });

  const ptyLayer = Layer.succeed(
    PtyService,
    new Proxy({} as PtyService['Service'], {
      get: () => () => Effect.die('PtyService is not used'),
    }),
  );

  const terminalControllerLayer = Layer.succeed(TerminalController, {
    launch: () => Effect.die('unused'),
    stopForHandoff: () => Effect.die('unused'),
    stopBestEffort: () => Effect.die('unused'),
  });

  const runtimeConfigLayer = Layer.succeed(RuntimeConfig, {
    get: Effect.succeed(defaultRuntimeConfig),
    patchConfig: () => Effect.die('unused'),
    updateHarnessInterface: () => Effect.succeed(defaultRuntimeConfig),
    updateClientSettings: () => Effect.succeed(defaultRuntimeConfig),
  });

  const fluidcast = makeFakeFluidcastSessions({ availability: 'disabled' });

  const serviceLayer = AgentSessionService.layerNoDeps.pipe(
    Layer.provide(repositoryLayer),
    Layer.provide(ptyLayer),
    Layer.provide(terminalControllerLayer),
    Layer.provide(runtimeConfigLayer),
    Layer.provide(observationsLayer),
    Layer.provide(SessionLifecycle.layerNoDeps.pipe(Layer.provide(EntityLock.layer))),
    Layer.provide(eventsLayer),
    Layer.provide(AllowAllHarnessControlPlaneLayer),
    Layer.provide(registryLayer),
    Layer.provide(fluidcast.layer),
    Layer.provide(launchersLayer),
    Layer.provide(launchEnvLayer),
  );

  return {
    events: recordedEvents,
    run: <A, E>(body: Effect.Effect<A, E, AgentSessionService>) =>
      Effect.runPromise(Effect.scoped(body).pipe(Effect.provide(serviceLayer))),
  };
}

test('listResumableGuiSessions passes dormant and live pane identities in inUse and uses LaunchEnvironment', async () => {
  let seenInUse: string[] = [];
  let seenEnv: NodeJS.ProcessEnv = {};
  const harness = makeHarness({
    rows: [guiRow(1), guiRow(2)],
    // Pane 2 is dormant (never opened), yet its recorded identity must still be marked in-use.
    identities: new Map([
      [1, 'ses-pane-1'],
      [2, 'ses-dormant-2'],
    ]),
    onList: (inUse, env) => {
      seenInUse = inUse.map((ref) => resumedIdForTest({ _tag: 'Resume', native: ref }) ?? '');
      seenEnv = env;
    },
  });

  await harness.run(
    Effect.gen(function* () {
      const agents = yield* AgentSessionService;
      yield* agents.listResumableGuiSessions({ agentSessionId: 1 });
    }),
  );

  assert.deepEqual(seenInUse.sort(), ['ses-dormant-2', 'ses-pane-1']);
  assert.equal(seenEnv.CUSTOM_ENV, 'from-user-shell');
});

test('listResumableGuiSessions maps probe failures to gui_resume_listing_unavailable', async () => {
  const harness = makeHarness({
    rows: [guiRow(1)],
    identities: new Map([[1, null]]),
    listResult: Effect.fail(
      new ResumableSessionsUnavailableError({ reason: 'probe_failed', diagnostic: 'lsof ENOENT' }),
    ),
  });

  const exit = await harness.run(
    Effect.exit(
      AgentSessionService.use((agents) => agents.listResumableGuiSessions({ agentSessionId: 1 })),
    ),
  );
  assert.equal(Exit.isFailure(exit), true);
  if (Exit.isFailure(exit)) {
    const err = exit.cause.reasons[0];
    assert.equal(err?._tag, 'Fail');
    if (err?._tag === 'Fail') {
      assert.equal((err.error as { code?: string }).code, 'gui_resume_listing_unavailable');
      assert.equal((err.error as { reason?: string }).reason, 'probe_failed');
    }
  }
});

test('resumeGuiSession refuses stale controller origin with interaction_changed before side effects', async () => {
  let prepareCalled = false;
  const harness = makeHarness({
    rows: [guiRow(1)],
    identities: new Map([[1, 'ses-1']]),
    onList: () => {
      prepareCalled = true;
    },
  });

  const staleFrom: AgentSessionInteractionOrigin = {
    generation: 99,
    fluidcastSessionId: null,
    processIncarnation: null,
  };

  const exit = await harness.run(
    Effect.exit(
      AgentSessionService.use((agents) =>
        agents.resumeGuiSession({
          agentSessionId: 1,
          token: 'tok',
          from: staleFrom,
          executionId: null,
        }),
      ),
    ),
  );
  assert.equal(prepareCalled, false);
  assert.equal(Exit.isFailure(exit), true);
  if (Exit.isFailure(exit)) {
    const err = exit.cause.reasons[0];
    assert.equal(err?._tag, 'Fail');
    if (err?._tag === 'Fail') {
      assert.equal((err.error as { code?: string }).code, 'interaction_changed');
    }
  }
});

test('resumeGuiSession refuses when backgroundTasks are running', async () => {
  const targetPlan = resumePlanForTest('ses-target');
  assert.equal(targetPlan._tag, 'Resume');
  const harness = makeHarness({
    rows: [guiRow(1)],
    identities: new Map([[1, 'ses-1']]),
    backgroundTasks: 2,
    prepareResult: Effect.succeed(targetPlan),
  });

  const exit = await harness.run(
    Effect.gen(function* () {
      const agents = yield* AgentSessionService;
      const opened = yield* agents.openGuiSession({ agentSessionId: 1 });
      return yield* Effect.exit(
        agents.resumeGuiSession({
          agentSessionId: 1,
          token: 'tok',
          from: {
            generation: opened.generation,
            fluidcastSessionId: null,
            processIncarnation: null,
          },
          executionId: opened.executionId,
        }),
      );
    }),
  );

  assert.equal(Exit.isFailure(exit), true);
  if (Exit.isFailure(exit)) {
    const err = exit.cause.reasons[0];
    assert.equal(err?._tag, 'Fail');
    if (err?._tag === 'Fail') {
      assert.equal((err.error as { code?: string }).code, 'gui_session_busy');
    }
  }
});

test('resumeGuiSession refuses with gui_session_busy when swarm is working even if chat is idle', async () => {
  const targetPlan = resumePlanForTest('ses-target');
  assert.equal(targetPlan._tag, 'Resume');
  const harness = makeHarness({
    rows: [guiRow(1)],
    identities: new Map([[1, 'ses-1']]),
    swarmWorking: true,
    prepareResult: Effect.succeed(targetPlan),
  });

  const exit = await harness.run(
    Effect.gen(function* () {
      const agents = yield* AgentSessionService;
      const opened = yield* agents.openGuiSession({ agentSessionId: 1 });
      return yield* Effect.exit(
        agents.resumeGuiSession({
          agentSessionId: 1,
          token: 'tok',
          from: {
            generation: opened.generation,
            fluidcastSessionId: null,
            processIncarnation: null,
          },
          executionId: opened.executionId,
        }),
      );
    }),
  );

  assertFailCode(exit, 'gui_session_busy');
});

test('resumeGuiSession passes user_switch plan origin and publishes controller ended on start failure', async () => {
  const basePlan = resumePlanForTest('ses-target');
  assert.equal(basePlan._tag, 'Resume');
  const targetPlan = { ...basePlan, origin: 'user_switch' as const };
  const explicitFlags: (boolean | undefined)[] = [];
  const harness = makeHarness({
    rows: [guiRow(1)],
    identities: new Map([[1, 'ses-1']]),
    prepareResult: Effect.succeed(targetPlan),
    startShouldFail: true,
    onSdkStart: (flag) => explicitFlags.push(flag),
  });

  const exit = await harness.run(
    Effect.gen(function* () {
      const agents = yield* AgentSessionService;
      const opened = yield* agents.openGuiSession({ agentSessionId: 1 });
      return yield* Effect.exit(
        agents.resumeGuiSession({
          agentSessionId: 1,
          token: 'tok',
          from: {
            generation: opened.generation,
            fluidcastSessionId: null,
            processIncarnation: null,
          },
          executionId: opened.executionId,
        }),
      );
    }),
  );

  assert.equal(Exit.isFailure(exit), true);
  assert.deepEqual(explicitFlags, [false, true]);
  const endedEvents = harness.events.filter(
    (e) =>
      e.type === 'agent_session_execution_changed' &&
      e.change._tag === 'switched' &&
      e.change.interval.incarnation === null,
  );
  assert.equal(endedEvents.length, 1);
});

function assertFailCode(exit: Exit.Exit<unknown, unknown>, expectedCode: string): void {
  assert.equal(Exit.isFailure(exit), true, `expected Failure(${expectedCode}), got Success`);
  if (Exit.isFailure(exit)) {
    const reason = exit.cause.reasons[0];
    assert.equal(reason?._tag, 'Fail', `expected Fail reason, got ${reason?._tag}`);
    if (reason?._tag === 'Fail') {
      assert.equal((reason.error as { code?: string }).code, expectedCode);
    }
  }
}

test('resumeGuiSession refuses executionId mismatch, gui_mode_required, snapshot failure, in_use, and not_found', async () => {
  // 1. executionId mismatch -> interaction_changed
  const mismatchHarness = makeHarness({ rows: [guiRow(1)], identities: new Map() });
  const mismatchExit = await mismatchHarness.run(
    Effect.gen(function* () {
      const agents = yield* AgentSessionService;
      const opened = yield* agents.openGuiSession({ agentSessionId: 1 });
      return yield* Effect.exit(
        agents.resumeGuiSession({
          agentSessionId: 1,
          token: 'tok',
          from: {
            generation: opened.generation,
            fluidcastSessionId: null,
            processIncarnation: null,
          },
          executionId: 'stale-exec-id',
        }),
      );
    }),
  );
  assertFailCode(mismatchExit, 'interaction_changed');

  // 2. terminal session -> gui_mode_required
  const terminalRow: AgentSessionRow = { ...guiRow(1), interfaceMode: 'terminal' };
  const terminalHarness = makeHarness({ rows: [terminalRow], identities: new Map() });
  const terminalExit = await terminalHarness.run(
    Effect.gen(function* () {
      const agents = yield* AgentSessionService;
      return yield* Effect.exit(
        agents.resumeGuiSession({
          agentSessionId: 1,
          token: 'tok',
          from: {
            generation: 0,
            fluidcastSessionId: null,
            processIncarnation: null,
          },
          executionId: null,
        }),
      );
    }),
  );
  assertFailCode(terminalExit, 'gui_mode_required');

  // 3. pre-switch snapshot failure -> gui_action_failed
  const snapshotFailHarness = makeHarness({
    rows: [guiRow(1)],
    identities: new Map(),
    snapshotShouldFail: true,
  });
  const snapshotFailExit = await snapshotFailHarness.run(
    Effect.gen(function* () {
      const agents = yield* AgentSessionService;
      const opened = yield* agents.openGuiSession({ agentSessionId: 1 });
      return yield* Effect.exit(
        agents.resumeGuiSession({
          agentSessionId: 1,
          token: 'tok',
          from: {
            generation: opened.generation,
            fluidcastSessionId: null,
            processIncarnation: null,
          },
          executionId: opened.executionId,
        }),
      );
    }),
  );
  assertFailCode(snapshotFailExit, 'gui_action_failed');

  // 4. in_use and not_found map to GuiResumeError codes
  for (const [reason, expectedCode] of [
    ['in_use', 'gui_resume_session_in_use'],
    ['not_found', 'gui_resume_session_not_found'],
  ] as const) {
    const h = makeHarness({
      rows: [guiRow(1)],
      identities: new Map(),
      prepareResult: Effect.fail(new ResumableTargetError({ reason, message: reason })),
    });
    const ex = await h.run(
      Effect.gen(function* () {
        const agents = yield* AgentSessionService;
        const opened = yield* agents.openGuiSession({ agentSessionId: 1 });
        return yield* Effect.exit(
          agents.resumeGuiSession({
            agentSessionId: 1,
            token: 'tok',
            from: {
              generation: opened.generation,
              fluidcastSessionId: null,
              processIncarnation: null,
            },
            executionId: opened.executionId,
          }),
        );
      }),
    );
    assertFailCode(ex, expectedCode);
  }
});

test('resumeGuiSession bumps generation and swaps executionId on success', async () => {
  const okHarness = makeHarness({ rows: [guiRow(1)], identities: new Map() });
  const result = await okHarness.run(
    Effect.gen(function* () {
      const agents = yield* AgentSessionService;
      const opened = yield* agents.openGuiSession({ agentSessionId: 1 });
      const resumed = yield* agents.resumeGuiSession({
        agentSessionId: 1,
        token: 'tok',
        from: {
          generation: opened.generation,
          fluidcastSessionId: null,
          processIncarnation: null,
        },
        executionId: opened.executionId,
      });
      return { opened, resumed };
    }),
  );
  assert.equal(result.resumed.generation, result.opened.generation + 1);
  assert.notEqual(result.resumed.executionId, result.opened.executionId);
});
