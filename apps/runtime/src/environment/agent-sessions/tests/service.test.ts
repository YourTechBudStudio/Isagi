import assert from 'node:assert/strict';
import test from 'node:test';

import { Deferred, Effect, Fiber, Layer, Result } from 'effect';
import { TestClock } from 'effect/testing';

import type { AgentHarness } from '@isagi/shared/contracts';

import { makeLogCapture } from '../../../../test/test-support.js';
import { ProcessTokens } from '../../../access/index.js';
import { makeFakeFluidcastSessions } from '../../../controllers/fluidcast/testing.js';
import {
  ControllerRegistry,
  type FluidcastSessionId,
} from '../../../controllers/registry/index.js';
import { TerminalController } from '../../../controllers/terminal/index.js';
import {
  AgentObservations,
  HarnessLaunchBlocked,
  HarnessLaunchers,
  PromptInputError,
  type ResumePlan,
  type TerminalAdmission,
} from '../../../harnesses/index.js';
import {
  AllowAllHarnessControlPlaneLayer,
  blockedHarnessControlPlaneLayer,
  observationViewForTest,
  resumePlanForTest,
  resumedIdForTest,
} from '../../../harnesses/testing.js';
import { InternalEvents } from '../../../platform/events/index.js';
import { EntityLock } from '../../../platform/locks/index.js';
import { LaunchEnvironment, PtyService, PtyWriteError } from '../../../pty-processes/index.js';
import type { PtyProcessRow } from '../../../pty-processes/index.js';
import { fakeTerminateMany } from '../../../pty-processes/testing.js';
import { RuntimeConfig } from '../../../runtime-config/index.js';
import { defaultRuntimeConfig } from '../../../runtime-config/testing.js';
import { SessionLifecycle } from '../../sessions/lifecycle.js';
import type { AgentSessionRow } from '../../sessions/types.js';
import { AgentInputWriteError } from '../prompt-admission.js';
import { AgentSessionRepository } from '../repository.js';
import { AgentSessionError, AgentSessionService } from '../service.js';

type RecordedLaunchInput = {
  readonly latestHarnessSessionId: string | null;
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
};

test('agent session lifecycle launches a fresh process before any harness session id is observed', async () => {
  const state = mutableAgentSession({ activePtyProcessId: null, activePtyProcess: null });
  const launchInputs: RecordedLaunchInput[] = [];
  const ptyLaunches: Array<{ command: string; args: readonly string[]; cwd: string }> = [];

  const ptyProcessId = await Effect.runPromise(
    Effect.gen(function* () {
      const service = yield* AgentSessionService;
      return yield* service.ensureActivePtyProcess(10);
    }).pipe(Effect.provide(testLayer({ state, launchInputs, ptyLaunches }))),
  );

  assert.equal(ptyProcessId, 99);
  assert.deepEqual(launchInputs, [{ latestHarnessSessionId: null }]);
  assert.deepEqual(ptyLaunches, [{ command: 'pi', args: [], cwd: '/repo/isagi' }]);
  assert.equal(state.session.activePtyProcessId, 99);
});

test('agent session lifecycle forwards per-invocation model and effort to launch envelope', async () => {
  const state = mutableAgentSession({ activePtyProcessId: null, activePtyProcess: null });
  const launchInputs: RecordedLaunchInput[] = [];
  const ptyLaunches: Array<{ command: string; args: readonly string[]; cwd: string }> = [];

  const ptyProcessId = await Effect.runPromise(
    Effect.gen(function* () {
      const service = yield* AgentSessionService;
      return yield* service.ensureActivePtyProcess(10, {
        model: 'gpt-5.5',
        effort: 'medium',
      });
    }).pipe(Effect.provide(testLayer({ state, launchInputs, ptyLaunches }))),
  );

  assert.equal(ptyProcessId, 99);
  assert.deepEqual(launchInputs, [
    { latestHarnessSessionId: null, model: 'gpt-5.5', effort: 'medium' },
  ]);
});

test('agent session lifecycle resumes a dead previous process with the latest observed harness session id', async () => {
  const state = mutableAgentSession({
    activePtyProcessId: 20,
    plan: resumePlanForTest('pi-session-123'),
    activePtyProcess: ptyProcess({
      id: 20,
      status: 'failed',
      statusReason: 'runtime_ephemeral_lost',
    }),
  });
  const launchInputs: RecordedLaunchInput[] = [];
  const ptyLaunches: Array<{ command: string; args: readonly string[]; cwd: string }> = [];

  const ptyProcessId = await Effect.runPromise(
    Effect.gen(function* () {
      const service = yield* AgentSessionService;
      return yield* service.ensureActivePtyProcess(10);
    }).pipe(Effect.provide(testLayer({ state, launchInputs, ptyLaunches }))),
  );

  assert.equal(ptyProcessId, 99);
  assert.deepEqual(launchInputs, [{ latestHarnessSessionId: 'pi-session-123' }]);
  assert.deepEqual(ptyLaunches, [
    { command: 'pi', args: ['--session', 'pi-session-123'], cwd: '/repo/isagi' },
  ]);
  assert.equal(state.session.activePtyProcessId, 99);
});

test('agent session lifecycle relaunches a dead previous process fresh without a harness session id', async () => {
  const state = mutableAgentSession({
    activePtyProcessId: 20,
    activePtyProcess: ptyProcess({
      id: 20,
      status: 'failed',
      statusReason: 'runtime_ephemeral_lost',
    }),
  });
  const launchInputs: RecordedLaunchInput[] = [];
  const ptyLaunches: Array<{ command: string; args: readonly string[]; cwd: string }> = [];

  const ptyProcessId = await Effect.runPromise(
    Effect.gen(function* () {
      const service = yield* AgentSessionService;
      return yield* service.ensureActivePtyProcess(10);
    }).pipe(Effect.provide(testLayer({ state, launchInputs, ptyLaunches }))),
  );

  assert.equal(ptyProcessId, 99);
  assert.deepEqual(launchInputs, [{ latestHarnessSessionId: null }]);
  assert.deepEqual(ptyLaunches, [{ command: 'pi', args: [], cwd: '/repo/isagi' }]);
  assert.equal(state.session.activePtyProcessId, 99);
});

test('agent session lifecycle refuses to launch when harness metadata is missing', async () => {
  const state = mutableAgentSession({
    activePtyProcessId: null,
    activePtyProcess: null,
    plan: { _tag: 'Unknown', code: 'harness_metadata_missing' },
  });
  const launchInputs: RecordedLaunchInput[] = [];
  const ptyLaunches: Array<{ command: string; args: readonly string[]; cwd: string }> = [];

  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const service = yield* AgentSessionService;
      return yield* service.ensureActivePtyProcess(10).pipe(Effect.result);
    }).pipe(Effect.provide(testLayer({ state, launchInputs, ptyLaunches }))),
  );

  assert.equal(Result.isFailure(result), true);
  assert.equal(
    Result.isFailure(result) && result.failure instanceof AgentSessionError
      ? result.failure.code
      : undefined,
    'harness_metadata_missing',
  );
  assert.deepEqual(launchInputs, []);
  assert.deepEqual(ptyLaunches, []);
});

test('agent session lifecycle refuses to launch when harness metadata is invalid', async () => {
  const state = mutableAgentSession({
    activePtyProcessId: null,
    activePtyProcess: null,
    plan: { _tag: 'Unknown', code: 'harness_metadata_invalid' },
  });
  const launchInputs: RecordedLaunchInput[] = [];
  const ptyLaunches: Array<{ command: string; args: readonly string[]; cwd: string }> = [];

  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const service = yield* AgentSessionService;
      return yield* service.ensureActivePtyProcess(10).pipe(Effect.result);
    }).pipe(Effect.provide(testLayer({ state, launchInputs, ptyLaunches }))),
  );

  assert.equal(Result.isFailure(result), true);
  assert.equal(
    Result.isFailure(result) && result.failure instanceof AgentSessionError
      ? result.failure.code
      : undefined,
    'harness_metadata_invalid',
  );
  assert.deepEqual(launchInputs, []);
  assert.deepEqual(ptyLaunches, []);
});

test('agent session lifecycle reuses an active running process', async () => {
  const state = mutableAgentSession({
    activePtyProcessId: 20,
    activePtyProcess: ptyProcess({ id: 20, status: 'running', statusReason: null }),
  });
  const launchInputs: RecordedLaunchInput[] = [];
  const ptyLaunches: Array<{ command: string; args: readonly string[]; cwd: string }> = [];

  const ptyProcessId = await Effect.runPromise(
    Effect.gen(function* () {
      const service = yield* AgentSessionService;
      return yield* service.ensureActivePtyProcess(10);
    }).pipe(Effect.provide(testLayer({ state, launchInputs, ptyLaunches }))),
  );

  assert.equal(ptyProcessId, 20);
  assert.deepEqual(launchInputs, []);
  assert.deepEqual(ptyLaunches, []);
});

test('agent session creation checks policy before writing a durable row', async () => {
  const state = mutableAgentSession({ activePtyProcessId: null, activePtyProcess: null });
  const createCalls: number[] = [];
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const service = yield* AgentSessionService;
      return yield* service
        .startFresh({ worktreeId: 1, harness: 'pi', cwd: '/repo/isagi' })
        .pipe(Effect.result);
    }).pipe(
      Effect.provide(
        testLayer({
          state,
          launchInputs: [],
          ptyLaunches: [],
          createCalls,
          controlPlaneLayer: blockedHarnessControlPlaneLayer('harness_disabled'),
        }),
      ),
    ),
  );
  assert.equal(Result.isFailure(result), true);
  assert.equal(
    Result.isFailure(result) && result.failure instanceof HarnessLaunchBlocked
      ? result.failure.reason
      : null,
    'harness_disabled',
  );
  assert.deepEqual(createCalls, []);
});

test('blocked policy allows reuse of a live process but rejects a relaunch', async () => {
  const running = mutableAgentSession({
    activePtyProcessId: 20,
    activePtyProcess: ptyProcess({ id: 20, status: 'running', statusReason: null }),
  });
  const blockedLayer = blockedHarnessControlPlaneLayer('harness_disabled');
  const reused = await Effect.runPromise(
    Effect.gen(function* () {
      const service = yield* AgentSessionService;
      return yield* service.ensureActivePtyProcess(10);
    }).pipe(
      Effect.provide(
        testLayer({
          state: running,
          launchInputs: [],
          ptyLaunches: [],
          controlPlaneLayer: blockedLayer,
        }),
      ),
    ),
  );
  assert.equal(reused, 20);

  running.session = {
    ...running.session,
    activePtyProcess: ptyProcess({
      id: 20,
      status: 'failed',
      statusReason: 'runtime_ephemeral_lost',
    }),
  };
  const relaunched = await Effect.runPromise(
    Effect.gen(function* () {
      const service = yield* AgentSessionService;
      return yield* service.ensureActivePtyProcess(10).pipe(Effect.result);
    }).pipe(
      Effect.provide(
        testLayer({
          state: running,
          launchInputs: [],
          ptyLaunches: [],
          controlPlaneLayer: blockedLayer,
        }),
      ),
    ),
  );
  assert.equal(Result.isFailure(relaunched), true);
  assert.equal(
    Result.isFailure(relaunched) && relaunched.failure instanceof HarnessLaunchBlocked
      ? relaunched.failure.reason
      : null,
    'harness_disabled',
  );
});

test('agent session startup restore replaces stale node-pty running process rows', async () => {
  const state = mutableAgentSession({
    activePtyProcessId: 20,
    plan: resumePlanForTest('pi-session-123'),
    activePtyProcess: ptyProcess({ id: 20, status: 'running', statusReason: null }),
  });
  const launchInputs: RecordedLaunchInput[] = [];
  const ptyLaunches: Array<{ command: string; args: readonly string[]; cwd: string }> = [];

  const ptyProcessId = await Effect.runPromise(
    Effect.gen(function* () {
      const service = yield* AgentSessionService;
      return yield* service.ensureActivePtyProcess(10, { replaceEphemeralProcess: true });
    }).pipe(Effect.provide(testLayer({ state, launchInputs, ptyLaunches }))),
  );

  assert.equal(ptyProcessId, 99);
  assert.deepEqual(launchInputs, [{ latestHarnessSessionId: 'pi-session-123' }]);
  assert.deepEqual(ptyLaunches, [
    { command: 'pi', args: ['--session', 'pi-session-123'], cwd: '/repo/isagi' },
  ]);
  assert.equal(state.session.activePtyProcessId, 99);
});

test('an automatic re-attach joins only the live incarnation it names and never launches', async () => {
  const ensure = (
    session: Parameters<typeof mutableAgentSession>[0],
    expectedIncarnation: 'pty:20' | 'pty:21',
  ) => {
    const state = mutableAgentSession(session);
    const ptyLaunches: Array<{ command: string; args: readonly string[]; cwd: string }> = [];
    return Effect.runPromise(
      Effect.gen(function* () {
        const service = yield* AgentSessionService;
        return yield* service
          .ensureActivePtyProcess(10, { expectedIncarnation })
          .pipe(Effect.result);
      }).pipe(Effect.provide(testLayer({ state, launchInputs: [], ptyLaunches }))),
    ).then((result) => ({ result, ptyLaunches }));
  };

  const joined = await ensure(
    {
      activePtyProcessId: 20,
      activePtyProcess: ptyProcess({ id: 20, status: 'running', statusReason: null }),
    },
    'pty:20',
  );
  assert.ok(Result.isSuccess(joined.result));
  assert.equal(joined.result.success, 20);

  // The named process exited, or another one is live: refused, where a plain attach would launch.
  for (const refused of [
    await ensure(
      {
        activePtyProcessId: 20,
        activePtyProcess: ptyProcess({ id: 20, status: 'exited', statusReason: null }),
      },
      'pty:20',
    ),
    await ensure(
      {
        activePtyProcessId: 20,
        activePtyProcess: ptyProcess({ id: 20, status: 'running', statusReason: null }),
      },
      'pty:21',
    ),
  ]) {
    assert.ok(Result.isFailure(refused.result));
    assert.ok(refused.result.failure instanceof AgentSessionError);
    assert.equal(refused.result.failure.code, 'process_incarnation_stale');
    assert.deepEqual(refused.ptyLaunches, []);
  }
});

test('stopUnlessPlaced leaves a placed session running and stops an unplaced one', async () => {
  const run = (input: {
    readonly placement: { readonly surfaceId: number; readonly paneId: number } | null;
    readonly terminate: PtyService['Service']['terminate'];
  }) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const service = yield* AgentSessionService;
        return yield* service.stopUnlessPlaced({
          agentSessionId: 10,
          execution: { kind: 'pty', ptyProcessId: 42, incarnation: 'pty:42' },
        });
      }).pipe(
        Effect.provide(
          testLayer({
            state: mutableAgentSession({}),
            launchInputs: [],
            ptyLaunches: [],
            placement: input.placement,
            terminate: input.terminate,
          }),
        ),
      ),
    );
  const stopped: number[] = [];
  const terminate: PtyService['Service']['terminate'] = (request) =>
    Effect.sync(() => {
      stopped.push(request.ptyProcessId);
      return 'terminated_live' as const;
    });

  assert.deepEqual(await run({ placement: { surfaceId: 9, paneId: 11 }, terminate }), {
    kind: 'placed',
    surfaceId: 9,
    paneId: 11,
  });
  assert.deepEqual(stopped, [], 'a placed session keeps its process');

  assert.deepEqual(await run({ placement: null, terminate }), { kind: 'stopped' });
  assert.deepEqual(stopped, [42]);

  const failed = await run({
    placement: null,
    terminate: () => Effect.fail(new Error('the backend refused the signal') as never),
  });
  assert.equal(failed.kind, 'stop_failed');
});

function testLayer(input: {
  readonly state: ReturnType<typeof mutableAgentSession>;
  readonly launchInputs: RecordedLaunchInput[];
  readonly ptyLaunches: Array<{ command: string; args: readonly string[]; cwd: string }>;
  readonly createCalls?: number[] | undefined;
  readonly controlPlaneLayer?: ReturnType<typeof blockedHarnessControlPlaneLayer> | undefined;
  readonly placement?: { readonly surfaceId: number; readonly paneId: number } | null | undefined;
  readonly terminate?: PtyService['Service']['terminate'] | undefined;
  readonly writeInput?: PtyService['Service']['writeInput'] | undefined;
  readonly terminalAdmission?: AgentObservations['Service']['terminalAdmission'] | undefined;
  readonly view?: AgentObservations['Service']['view'] | undefined;
  readonly registryLayer?: Layer.Layer<ControllerRegistry> | undefined;
}) {
  const ptyLayer = Layer.succeed(
    PtyService,
    fakePtyService(input.ptyLaunches, input.terminate, input.writeInput),
  );
  const launchersLayer = Layer.succeed(HarnessLaunchers, fakeLaunchers(input.launchInputs));
  const eventsLayer = InternalEvents.layer;
  const launchEnvLayer = Layer.succeed(LaunchEnvironment, {
    userEnvironment: process.env,
    forProcess: () => Effect.succeed(process.env),
  });
  const registryLayer =
    input.registryLayer ??
    ControllerRegistry.layerNoDeps.pipe(
      Layer.provide(launchersLayer),
      Layer.provide(launchEnvLayer),
      Layer.provide(ProcessTokens.layer),
      Layer.provide(eventsLayer),
    );
  const terminalControllerLayer = TerminalController.layerNoDeps.pipe(
    Layer.provide(ptyLayer),
    Layer.provide(launchersLayer),
  );
  const runtimeConfigLayer = Layer.succeed(RuntimeConfig, {
    get: Effect.succeed(defaultRuntimeConfig),
    patchConfig: () => Effect.die('patchConfig is not used'),
    updateHarnessInterface: () => Effect.succeed(defaultRuntimeConfig),
    updateClientSettings: () => Effect.succeed(defaultRuntimeConfig),
  });
  return AgentSessionService.layerNoDeps.pipe(
    Layer.provide(
      Layer.succeed(
        AgentSessionRepository,
        fakeRepository(input.state, input.createCalls, input.placement),
      ),
    ),
    Layer.provide(ptyLayer),
    Layer.provide(terminalControllerLayer),
    Layer.provide(runtimeConfigLayer),
    Layer.provide(
      Layer.succeed(
        AgentObservations,
        fakeObservations(input.state, input.terminalAdmission, input.view),
      ),
    ),
    Layer.provide(SessionLifecycle.layerNoDeps.pipe(Layer.provide(EntityLock.layer))),
    Layer.provide(eventsLayer),
    Layer.provide(input.controlPlaneLayer ?? AllowAllHarnessControlPlaneLayer),
    Layer.provide(registryLayer),
    Layer.provide(disabledFluidcast.layer),
    Layer.provide(launchersLayer),
    Layer.provide(launchEnvLayer),
  );
}

const disabledFluidcast = makeFakeFluidcastSessions({ availability: 'disabled' });

function fakeRepository(
  state: ReturnType<typeof mutableAgentSession>,
  createCalls: number[] = [],
  placement: { readonly surfaceId: number; readonly paneId: number } | null | undefined = undefined,
): AgentSessionRepository['Service'] {
  return {
    create: () =>
      Effect.sync(() => {
        createCalls.push(1);
        return 11;
      }),
    setActivePtyProcess: (input) =>
      Effect.sync(() => {
        state.session = {
          ...state.session,
          activePtyProcessId: input.ptyProcessId,
          activePtyProcess: ptyProcess({
            id: input.ptyProcessId,
            status: 'running',
            statusReason: null,
          }),
        };
      }),
    setInterfaceMode: (input) =>
      Effect.sync(() => {
        state.session = { ...state.session, interfaceMode: input.interfaceMode };
      }),
    find: () => Effect.sync(() => state.session),
    findByActivePtyProcessId: () => Effect.die('findByActivePtyProcessId is not used'),
    listOrphans: () => Effect.die('listOrphans is not used'),
    listIds: Effect.die('listIds is not used'),
    listPlaced: () => Effect.die('listPlaced is not used'),
    delete: () => Effect.die('delete is not used'),
    findPlacement: () =>
      placement === undefined ? Effect.die('findPlacement is not used') : Effect.succeed(placement),
    findProjectId: () => Effect.succeed(1),
  } satisfies AgentSessionRepository['Service'];
}

function fakePtyService(
  ptyLaunches: Array<{ command: string; args: readonly string[]; cwd: string }>,
  terminate: PtyService['Service']['terminate'] = () => Effect.die('terminate is not used'),
  writeInput: PtyService['Service']['writeInput'] = () => Effect.die('writeInput is not used'),
): PtyService['Service'] {
  return {
    allocateLaunch: () => Effect.die('pty allocateLaunch is not used'),
    readLogTail: () => Effect.die('readLogTail is not used'),
    launch: (input) =>
      Effect.sync(() => {
        ptyLaunches.push({ command: input.command, args: input.args, cwd: input.cwd });
        return {
          ptyProcessId: 99,
          command: input.command,
          args: input.args,
          cwd: input.cwd,
          logPath: null,
        };
      }),
    getAttachmentPlan: () => Effect.die('getAttachmentPlan is not used'),
    attach: () => Effect.die('attach is not used'),
    replay: () => Effect.die('replay is not used'),
    write: () => Effect.die('write is not used'),
    writeInput,
    resize: () => Effect.die('resize is not used'),
    kill: () => Effect.die('kill is not used'),
    terminate,
    escalateTermination: () => Effect.succeed(false),
    escalateAllTerminations: Effect.void,
    terminateMany: fakeTerminateMany(terminate),
    findProcess: () => Effect.die('findProcess is not used'),
    pin: () => Effect.void,
    unpin: () => Effect.void,
    cleanupProcess: () => Effect.die('pty cleanupProcess is not used'),
    isPinned: () => Effect.succeed(false),
    programStatusSnapshot: () => Effect.succeed(null),
  } satisfies PtyService['Service'];
}

function fakeLaunchers(launchInputs: RecordedLaunchInput[]): HarnessLaunchers['Service'] {
  return {
    terminal: (input) =>
      Effect.sync(() => {
        const latest = resumedIdForTest(input.resume);
        const recorded: RecordedLaunchInput = { latestHarnessSessionId: latest };
        const { model, effort } = input.options ?? {};
        launchInputs.push(
          model !== undefined || effort !== undefined ? { ...recorded, model, effort } : recorded,
        );
        return {
          command: 'pi',
          args: latest ? ['--session', latest] : [],
          cwd: input.session.cwd,
        };
      }),
    headless: () => Effect.die('headless is not used'),
    sdkSession: () => Effect.die('sdkSession is not used'),
    readHarnessQuota: () => Effect.die('readHarnessQuota is not used'),
    listResumableSessions: () => Effect.die('listResumableSessions is not used'),
    prepareResume: () => Effect.die('prepareResume is not used'),
  } satisfies HarnessLaunchers['Service'];
}

/** Observation whose resume plan is the test state's; nothing else is read by these cases. */
function fakeObservations(
  state: ReturnType<typeof mutableAgentSession>,
  terminalAdmission: AgentObservations['Service']['terminalAdmission'] = () =>
    Effect.die('terminalAdmission is not used'),
  view: AgentObservations['Service']['view'] = () => Effect.die('view is not used'),
): AgentObservations['Service'] {
  return {
    view,
    refresh: () => Effect.die('refresh is not used'),
    resumePlan: () =>
      Effect.sync(() => {
        state.plansAsked += 1;
        return state.plan;
      }),
    terminalAdmission,
    readConversation: () => Effect.die('readConversation is not used'),
    recordConversationReset: () => Effect.die('recordConversationReset is not used'),
  } satisfies AgentObservations['Service'];
}

function mutableAgentSession(
  input: Partial<Pick<AgentSessionRow, 'activePtyProcessId' | 'activePtyProcess'>> & {
    /** The plan `resumePlan` answers; fresh by default. */
    readonly plan?: ResumePlan;
  },
) {
  return {
    plan: input.plan ?? ({ _tag: 'Fresh' } as ResumePlan),
    plansAsked: 0,
    session: {
      id: 10,
      worktreeId: 1,
      harness: 'pi' as AgentSessionRow['harness'],
      cwd: '/repo/isagi',
      interfaceMode: 'terminal' as AgentSessionRow['interfaceMode'],
      marker: { status: 'valid', diagnostic: null },
      resumeHint: { _tag: 'fresh' },
      nativeSessionIdForDiagnostics: null,
      activePtyProcessId: input.activePtyProcessId ?? null,
      createdAt: '2026-06-16T00:00:00.000Z',
      updatedAt: '2026-06-16T00:00:00.000Z',
      lastSeenAt: null,
      activePtyProcess: input.activePtyProcess ?? null,
    } satisfies AgentSessionRow,
  };
}

function ptyProcess(input: {
  readonly id: number;
  readonly status: PtyProcessRow['status'];
  readonly statusReason: PtyProcessRow['statusReason'];
}): PtyProcessRow {
  return {
    id: input.id,
    backend: 'node_pty',
    backendRefJson: JSON.stringify({
      schemaVersion: 1,
      backend: 'node_pty',
      ptyProcessId: input.id,
      pid: 1234,
    }),
    command: 'pi',
    args: [],
    argsJson: '[]',
    cwd: '/repo/isagi',
    status: input.status,
    statusReason: input.statusReason,
    exitCode: null,
    signal: null,
    logMode: 'none',
    logPath: null,
    createdAt: '2026-06-16T00:00:00.000Z',
    updatedAt: '2026-06-16T00:00:00.000Z',
    exitedAt: null,
    lastSeenAt: null,
  };
}

test('an unavailable harness is refused before any resume plan, and a new session for it is never created', async () => {
  // Every roster harness is implemented, so the unavailable path is reached through an ID the roster does not know.
  const unknown = 'gemini' as unknown as AgentHarness;
  const state = mutableAgentSession({ activePtyProcessId: null, activePtyProcess: null });
  state.session = { ...state.session, harness: unknown };
  const launchInputs: RecordedLaunchInput[] = [];
  const ptyLaunches: Array<{ command: string; args: readonly string[]; cwd: string }> = [];
  const createCalls: number[] = [];
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const service = yield* AgentSessionService;
      const launch = yield* Effect.flip(service.ensureActivePtyProcess(10));
      const created = yield* Effect.flip(
        service.startFresh({ worktreeId: 1, harness: unknown, cwd: '/repo/isagi' }),
      );
      return { launch, created };
    }).pipe(Effect.provide(testLayer({ state, launchInputs, ptyLaunches, createCalls }))),
  );
  for (const error of [result.launch, result.created]) {
    assert.ok(error instanceof HarnessLaunchBlocked);
    assert.equal(error.reason, 'harness_unavailable');
  }
  assert.equal(state.plansAsked, 0);
  assert.deepEqual(launchInputs, []);
  assert.deepEqual(ptyLaunches, []);
  assert.deepEqual(createCalls, []);
});

const readyIdleAdmission: TerminalAdmission = {
  snapshot: { version: 1, durableBytes: 0, pendingLoss: 0, at: '2026-12-06T00:00:00.000Z' },
  live: { ready: true, activity: 'idle' },
};

test('sendPrompt enforces gate order: invalid modifier fails before not_in_terminal_mode, valid prompt fails not_in_terminal_mode in Fluidcast', async () => {
  const state = mutableAgentSession({
    activePtyProcessId: 20,
    activePtyProcess: ptyProcess({ id: 20, status: 'running', statusReason: null }),
  });
  const fluidcastRegistry = Layer.succeed(ControllerRegistry, {
    getGeneration: () => Effect.succeed(1),
    getVoiceOverlay: () =>
      Effect.succeed({
        mode: 'fluidcast',
        fluidcastSessionId: 'fc-1' as FluidcastSessionId,
        since: '2026-12-06T00:00:00.000Z',
      }),
    setVoiceOverlay: () => Effect.succeed(1),
    clearVoiceOverlay: () => Effect.succeed(2),
    bumpGeneration: () => Effect.succeed(2),
    getHostedSdk: () => Effect.succeed(null),
    listHostedSdkExecutions: Effect.succeed([]),
    startSdkExecution: () => Effect.die('startSdkExecution is not used'),
    closeSdkExecution: () => Effect.void,
    holdForDeletion: () => Effect.void,
    isHeldForDeletion: () => Effect.succeed(false),
  });

  const layer = testLayer({
    state,
    launchInputs: [],
    ptyLaunches: [],
    registryLayer: fluidcastRegistry,
  });

  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const service = yield* AgentSessionService;
      const badModifier = yield* Effect.flip(
        service.sendPrompt({
          agentSessionId: 10,
          modifiers: [{ kind: 'skill', name: '/bad' }],
        }),
      );
      const fluidcastSend = yield* Effect.flip(
        service.sendPrompt({ agentSessionId: 10, prompt: 'hello' }),
      );
      const fluidcastInterrupt = yield* Effect.flip(service.interrupt(10));
      return { badModifier, fluidcastSend, fluidcastInterrupt };
    }).pipe(Effect.provide(layer)),
  );

  assert.ok(result.badModifier instanceof PromptInputError);
  assert.equal(result.badModifier.reason, 'invalid_modifier');
  assert.ok(result.fluidcastSend instanceof AgentSessionError);
  assert.equal(result.fluidcastSend.code, 'agent_in_voice_mode');
  assert.ok(result.fluidcastInterrupt instanceof AgentSessionError);
  assert.equal(result.fluidcastInterrupt.code, 'agent_in_voice_mode');
});

test('sendPrompt refuses a starting PTY immediately with active_process_not_running while isControllerLive reports true', async () => {
  const state = mutableAgentSession({
    activePtyProcessId: 20,
    activePtyProcess: ptyProcess({ id: 20, status: 'starting', statusReason: null }),
  });
  const layer = testLayer({ state, launchInputs: [], ptyLaunches: [] });

  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const service = yield* AgentSessionService;
      const live = yield* service.isControllerLive(10);
      const sendFailure = yield* Effect.flip(
        service.sendPrompt({ agentSessionId: 10, prompt: 'hello' }),
      );
      return { live, sendFailure };
    }).pipe(Effect.provide(layer)),
  );

  assert.equal(result.live, true);
  assert.ok(result.sendFailure instanceof AgentSessionError);
  assert.equal(result.sendFailure.code, 'active_process_not_running');
});

test('sendPrompt and interrupt wire PTY write failures through mapPtyInputFailure into AgentInputWriteError', async () => {
  const state = mutableAgentSession({
    activePtyProcessId: 20,
    activePtyProcess: ptyProcess({ id: 20, status: 'running', statusReason: null }),
  });
  const logs = makeLogCapture();
  const layer = Layer.mergeAll(
    testLayer({
      state,
      launchInputs: [],
      ptyLaunches: [],
      terminalAdmission: () => Effect.succeed(readyIdleAdmission),
      writeInput: () =>
        Effect.fail(new PtyWriteError({ ptyProcessId: 20, cause: new Error('EPIPE') })),
    }),
    logs.layer,
  );

  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const service = yield* AgentSessionService;
      const sendErr = yield* Effect.flip(
        service.sendPrompt({ agentSessionId: 10, prompt: 'hello' }),
      );
      const interruptErr = yield* Effect.flip(service.interrupt(10));
      return { sendErr, interruptErr };
    }).pipe(Effect.provide(layer)),
  );

  assert.ok(result.sendErr instanceof AgentInputWriteError);
  assert.equal(result.sendErr.ptyProcessId, 20);
  assert.ok(result.interruptErr instanceof AgentInputWriteError);
  assert.equal(result.interruptErr.ptyProcessId, 20);
  assert.equal(
    logs.lines.filter((line) => line.message === 'Agent session terminal input write failed')
      .length,
    2,
  );
});

test('getStatus succeeds concurrently without lock contention while sendPrompt holds the restore lock', async () => {
  const state = mutableAgentSession({
    activePtyProcessId: 20,
    activePtyProcess: ptyProcess({ id: 20, status: 'running', statusReason: null }),
  });
  const inLock = Deferred.makeUnsafe<void>();
  const releaseLock = Deferred.makeUnsafe<void>();
  const writes: string[] = [];

  const layer = testLayer({
    state,
    launchInputs: [],
    ptyLaunches: [],
    placement: { surfaceId: 3, paneId: 8 },
    terminalAdmission: () =>
      Effect.gen(function* () {
        Deferred.doneUnsafe(inLock, Effect.void);
        yield* Deferred.await(releaseLock);
        return readyIdleAdmission;
      }),
    view: () =>
      Effect.succeed(
        observationViewForTest({
          live: true,
          observed: true,
          activity: 'idle',
          blockedKind: null,
        }),
      ),
    writeInput: (input) =>
      Effect.sync(() => {
        writes.push(input.data);
      }),
  });

  const result = await Effect.gen(function* () {
    const service = yield* AgentSessionService;
    const sending = yield* Effect.forkChild(
      service.sendPrompt({ agentSessionId: 10, prompt: 'ping' }),
    );
    yield* Deferred.await(inLock);
    // `sendPrompt` is currently inside `withRunningTerminal` holding the restore lock.
    const status = yield* service.getStatus({ agentSessionId: 10 });
    Deferred.doneUnsafe(releaseLock, Effect.void);
    yield* TestClock.adjust('300 millis');
    const sent = yield* Fiber.join(sending);
    return { status, sent };
  }).pipe(Effect.provide(Layer.mergeAll(layer, TestClock.layer())), Effect.runPromise);

  assert.equal(result.status.agentSessionId, 10);
  assert.equal(result.status.surfaceId, 3);
  assert.equal(result.status.paneId, 8);
  assert.equal(result.status.live, true);
  assert.equal(result.sent.agentSessionId, 10);
  assert.equal(writes.length, 2);
});
