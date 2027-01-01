import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Cause, Deferred, Effect, Exit, Fiber, Layer, Scope, Stream } from 'effect';

import type { AgentHarness, AgentSessionInteractionOrigin } from '@isagi/shared/contracts';

import { makeLogCapture } from '../../../../test/test-support.js';
import { ProcessTokens } from '../../../access/index.js';
import {
  FluidcastSessions,
  FluidcastSessionUnreadable,
  FluidcastStartFailed,
  FluidcastUnavailable,
  type FluidcastAvailability,
} from '../../../controllers/fluidcast/index.js';
import {
  hangingFluidcastSessionsLayer,
  makeFakeFluidcastSessions,
  type FakeFluidcastSessions,
} from '../../../controllers/fluidcast/testing.js';
import {
  ControllerRegistry,
  type FluidcastSessionId,
} from '../../../controllers/registry/index.js';
import { TerminalController } from '../../../controllers/terminal/index.js';
import {
  AgentConversationResetError,
  AgentObservations,
  HarnessAdapterError,
  HarnessControlPlane,
  HarnessLaunchBlocked,
  HarnessLaunchers,
  WorkerSetupError,
  type ResumePlan,
} from '../../../harnesses/index.js';
import {
  allowAllHarnessControlPlane,
  AllowAllHarnessControlPlaneLayer,
  agentObservationsTestLayer,
  appendHookRecord,
  blockedHarnessControlPlaneLayer,
  makeFakeLiveSdkSession,
  resumePlanForTest,
  resumedIdForTest,
} from '../../../harnesses/testing.js';
import type { InternalEvent } from '../../../platform/events/index.js';
import { publishOnlyRecordingEventBus } from '../../../platform/events/testing.js';
import { EntityLock } from '../../../platform/locks/index.js';
import { DatabaseError } from '../../../platform/persistence/index.js';
import {
  LaunchEnvironment,
  PtyKillError,
  PtyService,
  type PtyProcessRow,
} from '../../../pty-processes/index.js';
import { fakeTerminateMany } from '../../../pty-processes/testing.js';
import { RuntimeConfig } from '../../../runtime-config/index.js';
import { defaultRuntimeConfig } from '../../../runtime-config/testing.js';
import { SessionLifecycle } from '../../sessions/lifecycle.js';
import { sessionProcessIncarnation } from '../../sessions/status.js';
import type { AgentSessionRow } from '../../sessions/types.js';
import { readAgentControl } from '../control.js';
import { AgentSessionRepository } from '../repository.js';
import { AgentSessionError, AgentSessionService, AgentTerminalStopFailed } from '../service.js';
import { appendSdkEvent, sessionDirectory, writeMarker } from './test-support.js';

// The mode change and release over fakes that record one ordered log: PTY terminates and
// launches, Fluidcast starts and stops, resume plans asked. Holds come from the real interaction.

/** What observation would decide for an agent: a native ID to resume, none (fresh), or unknown. */
type Identity =
  | string
  | null
  | { readonly unknown: 'harness_metadata_missing' | 'harness_metadata_invalid' };

function planOf(identity: Identity): ResumePlan {
  if (identity === null) return { _tag: 'Fresh' };
  if (typeof identity === 'string') return resumePlanForTest(identity);
  return { _tag: 'Unknown', code: identity.unknown };
}

type Placement = { readonly surfaceId: number; readonly paneId: number };

interface World {
  readonly rows: Map<number, AgentSessionRow>;
  readonly placements: Map<number, Placement | null>;
  readonly log: string[];
  readonly launches: Array<{ readonly agentSessionId: number; readonly resume: string | null }>;
  readonly sdkLaunches: Array<{ readonly agentSessionId: number; readonly resume: string | null }>;
  readonly persistedDefaults: Array<{
    readonly harness: AgentHarness;
    readonly mode: 'gui' | 'terminal';
  }>;
  /** Each agent's identity as observation sees it; `claude-session` by default. */
  readonly identities: Map<number, Identity>;
  /** For each `resumePlan` call, the ordered log at that moment. */
  readonly planAsks: string[][];
  readonly events: InternalEvent[];
}

/** Test-only control plane that allows an unknown harness ID past launch gating so `!hasSdkDriver` refusal paths can be exercised now that all 5 roster harnesses have SDK drivers. */
const allowUnknownHarnessControlPlaneLayer = Layer.succeed(HarnessControlPlane, {
  ...allowAllHarnessControlPlane,
  assertCanCreateProcess: () => Effect.void,
});

interface WorldOptions {
  readonly agents?: ReadonlyArray<
    Partial<AgentSessionRow> & { readonly id: number; readonly identity?: Identity }
  >;
  readonly fluidcast?: FakeFluidcastSessions;
  readonly fluidcastLayer?: Layer.Layer<FluidcastSessions>;
  readonly availability?: FluidcastAvailability;
  readonly controlPlane?: ReturnType<typeof blockedHarnessControlPlaneLayer>;
  /** Runs inside `pty.launch` before it returns: hold it with a `Deferred`. */
  readonly onLaunch?: (agentSessionId: number) => Effect.Effect<void>;
  /** Runs inside `launchers.sdkSession` before creating the fake session. */
  readonly onSdkStart?: () => Effect.Effect<void, WorkerSetupError | HarnessAdapterError>;
  /** The native ID the terminal's hooks record while it stops, so the next plan resumes it. */
  readonly nativeIdPersistedOnStop?: string;
  /**
   * The real `AgentObservations` over this data root instead of the fake plan, so a test sees every record the
   * handoff actually reads.
   */
  readonly observationsRoot?: string;
  /** When set (without `observationsRoot`), `recordConversationReset` fails with this error. */
  readonly failResetRecord?: AgentConversationResetError;
}

/** Faults a test turns on and off while the world runs. */
interface Faults {
  /** `pty.terminate` reports an error and leaves the process running. */
  terminateFails: boolean;
  readsFail: boolean;
}

function makeWorld(options: WorldOptions = {}) {
  const log: string[] = [];
  const world: World = {
    rows: new Map(),
    placements: new Map(),
    log,
    launches: [],
    sdkLaunches: [],
    persistedDefaults: [],
    identities: new Map(),
    planAsks: [],
    events: [],
  };
  for (const { identity, ...agent } of options.agents ?? [{ id: 10 }]) {
    world.rows.set(agent.id, agentRow(agent));
    world.identities.set(agent.id, identity === undefined ? 'claude-session' : identity);
    world.placements.set(agent.id, { surfaceId: 1, paneId: agent.id });
  }
  const fluidcast =
    options.fluidcast ??
    makeFakeFluidcastSessions({ availability: options.availability ?? 'ready', log });
  const fluidcastLayer = options.fluidcastLayer ?? fluidcast.layer;
  const bus = publishOnlyRecordingEventBus('AgentSessionService does not subscribe');
  const faults: Faults = { terminateFails: false, readsFail: false };
  let nextPty = 100;

  const setPtyStatus = (ptyProcessId: number, status: PtyProcessRow['status']) => {
    for (const [id, row] of world.rows)
      if (row.activePtyProcessId === ptyProcessId && row.activePtyProcess)
        world.rows.set(id, { ...row, activePtyProcess: { ...row.activePtyProcess, status } });
  };

  const terminate: PtyService['Service']['terminate'] = (input) =>
    Effect.suspend(() => {
      log.push(`pty.terminate:${input.ptyProcessId}`);
      if (faults.terminateFails)
        return Effect.fail(
          new PtyKillError({ ptyProcessId: input.ptyProcessId, cause: new Error('EPERM') }),
        );
      setPtyStatus(input.ptyProcessId, 'killed');
      if (options.nativeIdPersistedOnStop !== undefined)
        for (const [id, row] of world.rows)
          if (row.activePtyProcessId === input.ptyProcessId)
            world.identities.set(id, options.nativeIdPersistedOnStop);
      return Effect.succeed('terminated_live' as const);
    });

  const pty = PtyService.of({
    allocateLaunch: () => Effect.die('allocateLaunch is not used'),
    readLogTail: () => Effect.die('readLogTail is not used'),
    launch: (input) =>
      Effect.gen(function* () {
        const agentSessionId = Number(input.cwd.split(':')[1]);
        if (options.onLaunch) yield* options.onLaunch(agentSessionId);
        const ptyProcessId = nextPty++;
        log.push(`pty.launch:${ptyProcessId}`);
        return {
          ptyProcessId,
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
    writeInput: () => Effect.die('writeInput is not used'),
    resize: () => Effect.die('resize is not used'),
    kill: () => Effect.die('kill is not used'),
    terminate,
    escalateTermination: () => Effect.succeed(false),
    escalateAllTerminations: Effect.void,
    terminateMany: fakeTerminateMany(terminate),
    findProcess: () => Effect.die('findProcess is not used'),
    pin: () => Effect.void,
    unpin: () => Effect.void,
    cleanupProcess: () => Effect.die('cleanupProcess is not used'),
    isPinned: () => Effect.succeed(false),
    programStatusSnapshot: () => Effect.succeed(null),
  });

  const repository = AgentSessionRepository.of({
    create: () => Effect.die('create is not used'),
    setActivePtyProcess: (input) =>
      Effect.sync(() => {
        const row = world.rows.get(input.agentSessionId)!;
        world.rows.set(input.agentSessionId, {
          ...row,
          activePtyProcessId: input.ptyProcessId,
          activePtyProcess: ptyRow(input.ptyProcessId, 'running'),
        });
      }),
    setInterfaceMode: (input) =>
      Effect.sync(() => {
        const row = world.rows.get(input.agentSessionId)!;
        world.rows.set(input.agentSessionId, { ...row, interfaceMode: input.interfaceMode });
      }),
    find: (id) =>
      faults.readsFail
        ? Effect.fail(new DatabaseError({ operation: 'find_agent_session', cause: null }))
        : Effect.sync(() => world.rows.get(id) ?? null),
    findByActivePtyProcessId: () => Effect.die('findByActivePtyProcessId is not used'),
    listOrphans: () => Effect.die('listOrphans is not used'),
    listIds: Effect.die('listIds is not used'),
    listPlaced: () => Effect.die('listPlaced is not used'),
    delete: () => Effect.die('delete is not used'),
    findPlacement: (id) => Effect.sync(() => world.placements.get(id) ?? null),
    // Worktree N belongs to project 100 + N.
    findProjectId: (worktreeId) => Effect.succeed(100 + worktreeId),
  });

  const launchers = HarnessLaunchers.of({
    terminal: (input) =>
      Effect.sync(() => {
        world.launches.push({
          agentSessionId: input.session.id,
          resume: resumedIdForTest(input.resume),
        });
        // The agent's id rides in `cwd` so the PTY fake can attribute a held launch.
        return { command: input.session.harness, args: [], cwd: `agent:${input.session.id}` };
      }),
    headless: () => Effect.die('headless is not used'),
    sdkSession: (input) =>
      Effect.gen(function* () {
        world.sdkLaunches.push({
          agentSessionId: input.session.id,
          resume: resumedIdForTest(input.resume),
        });
        if (options.onSdkStart !== undefined) {
          yield* options.onSdkStart();
        }
        const fake = yield* makeFakeLiveSdkSession({
          executionId: input.executionId,
          harness: input.session.harness,
        });
        return fake.session;
      }),
    readHarnessQuota: () => Effect.die('readHarnessQuota is not used'),
    listResumableSessions: () => Effect.die('listResumableSessions is not used'),
    prepareResume: () => Effect.die('prepareResume is not used'),
  });

  // Only the resume plan is asked: every launch site asks it fresh.
  const observations = AgentObservations.of({
    view: () => Effect.die('view is not used'),
    refresh: () => Effect.die('refresh is not used'),
    resumePlan: (session) =>
      Effect.sync(() => {
        // The log as it stood when the plan was asked, so a test can check what came before it.
        world.planAsks.push([...log]);
        return planOf(world.identities.get(session.id) ?? null);
      }),
    terminalAdmission: () => Effect.die('terminalAdmission is not used'),
    readConversation: () => Effect.die('readConversation is not used'),
    recordConversationReset: () =>
      options.failResetRecord !== undefined ? Effect.fail(options.failResetRecord) : Effect.void,
  });

  const launchersLayer = Layer.succeed(HarnessLaunchers, launchers);
  const ptyLayer = Layer.succeed(PtyService, pty);
  const launchEnvLayer = Layer.succeed(LaunchEnvironment, {
    userEnvironment: process.env,
    forProcess: () => Effect.succeed(process.env),
  });
  const registry = ControllerRegistry.layerNoDeps.pipe(
    Layer.provide(launchersLayer),
    Layer.provide(launchEnvLayer),
    Layer.provide(ProcessTokens.layer),
    Layer.provide(bus.layer),
  );
  const terminalControllerLayer = TerminalController.layerNoDeps.pipe(
    Layer.provide(ptyLayer),
    Layer.provide(launchersLayer),
  );
  const runtimeConfigLayer = Layer.succeed(RuntimeConfig, {
    get: Effect.succeed(defaultRuntimeConfig),
    patchConfig: () => Effect.die('patchConfig is not used'),
    updateHarnessInterface: (input) =>
      Effect.sync(() => {
        world.persistedDefaults.push({ harness: input.harness, mode: input.interface });
        return defaultRuntimeConfig;
      }),
    updateClientSettings: () => Effect.succeed(defaultRuntimeConfig),
  });
  const layer = AgentSessionService.layerNoDeps.pipe(
    Layer.provide(Layer.succeed(AgentSessionRepository, repository)),
    Layer.provide(ptyLayer),
    Layer.provide(terminalControllerLayer),
    Layer.provide(runtimeConfigLayer),
    Layer.provide(
      options.observationsRoot === undefined
        ? Layer.succeed(AgentObservations, observations)
        : agentObservationsTestLayer({
            dataRoot: options.observationsRoot,
            targets: () =>
              [...world.rows.values()].map((row) => ({
                agentSessionId: row.id,
                harness: row.harness,
                cwd: row.cwd,
                activeExecution:
                  row.activePtyProcessId === null
                    ? null
                    : {
                        kind: 'pty' as const,
                        incarnation: `pty:${row.activePtyProcessId}` as const,
                        ptyProcessId: row.activePtyProcessId,
                        status: row.activePtyProcess?.status ?? null,
                        statusReason: null,
                        since: row.createdAt,
                      },
              })),
          }),
    ),
    Layer.provide(SessionLifecycle.layerNoDeps.pipe(Layer.provide(EntityLock.layer))),
    Layer.provide(bus.layer),
    Layer.provide(options.controlPlane ?? AllowAllHarnessControlPlaneLayer),
    Layer.provide(registry),
    Layer.provide(fluidcastLayer),
    Layer.provide(launchersLayer),
    Layer.provide(launchEnvLayer),
    Layer.provideMerge(registry),
    Layer.provideMerge(fluidcastLayer),
  );

  return {
    world: { ...world, events: bus.events },
    fluidcast,
    faults,
    run: <A, E>(
      body: Effect.Effect<
        A,
        E,
        AgentSessionService | ControllerRegistry | FluidcastSessions | Scope.Scope
      >,
    ) => Effect.runPromise(Effect.scoped(body).pipe(Effect.provide(layer))),
  };
}

function agentRow(input: Partial<AgentSessionRow> & { readonly id: number }): AgentSessionRow {
  const ptyProcessId =
    input.activePtyProcessId === undefined ? 20 + input.id : input.activePtyProcessId;
  return {
    worktreeId: 1,
    harness: 'claude',
    cwd: '/repo',
    interfaceMode: 'terminal',
    marker: { status: 'valid', diagnostic: null },
    resumeHint: { _tag: 'resume' },
    nativeSessionIdForDiagnostics: 'claude-session',
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
    lastSeenAt: null,
    activePtyProcessId: ptyProcessId,
    activePtyProcess: ptyProcessId === null ? null : ptyRow(ptyProcessId, 'running'),
    ...input,
  };
}

function ptyRow(id: number, status: PtyProcessRow['status']): PtyProcessRow {
  return {
    id,
    backend: 'node_pty',
    backendRefJson: '{}',
    command: 'claude',
    args: [],
    argsJson: '[]',
    cwd: '/repo',
    status,
    statusReason: null,
    exitCode: null,
    signal: null,
    logMode: 'none',
    logPath: null,
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
    exitedAt: null,
    lastSeenAt: null,
  };
}

/** Each `switched` interval's incarnation, in publication order (`sdk:<uuid>` normalized to `'sdk'`). */
function switches(events: readonly InternalEvent[], agentSessionId = 10) {
  return events.flatMap((event) =>
    event.type === 'agent_session_execution_changed' &&
    event.agentSessionId === agentSessionId &&
    event.change._tag === 'switched'
      ? [
          event.change.interval.incarnation?.startsWith('sdk:')
            ? 'sdk'
            : event.change.interval.incarnation,
        ]
      : [],
  );
}

function changedCount(events: readonly InternalEvent[], agentSessionId = 10) {
  return events.filter(
    (event) => event.type === 'agent_session_changed' && event.agentSessionId === agentSessionId,
  ).length;
}

/**
 * The `from` a client would send for the agent as it is now, by the client's rule: the
 * interaction's generation, its Fluidcast session only in `fluidcast` mode, and the incarnation the
 * projection shows.
 */
const readInteraction = (agentSessionId = 10) =>
  Effect.gen(function* () {
    const registry = yield* ControllerRegistry;
    const generation = yield* registry.getGeneration(agentSessionId);
    const overlay = yield* registry.getVoiceOverlay(agentSessionId);
    if (overlay === null) return { mode: 'terminal' as const, generation };
    return overlay.mode === 'fluidcast'
      ? {
          mode: 'fluidcast' as const,
          generation,
          fluidcastSessionId: overlay.fluidcastSessionId,
        }
      : { mode: 'fluidcast_failed' as const, generation, failure: overlay.failure };
  });

const originOf = (agentSessionId = 10) =>
  Effect.gen(function* () {
    const registry = yield* ControllerRegistry;
    const fluidcast = yield* FluidcastSessions;
    const row = yield* (yield* AgentSessionService).get(agentSessionId);
    const control = yield* readAgentControl(registry, fluidcast, row);
    return {
      generation: control.generation,
      fluidcastSessionId: control.mode === 'fluidcast' ? control.fluidcastSessionId : null,
      processIncarnation: sessionProcessIncarnation(row, control),
    } satisfies AgentSessionInteractionOrigin;
  }).pipe(Effect.orDie);

/** A switch made from the agent's current state, or from `from` when given. */
const switchTo =
  (mode: 'terminal' | 'fluidcast') =>
  (agentSessionId = 10, from?: AgentSessionInteractionOrigin) =>
    Effect.gen(function* () {
      const origin = from ?? (yield* originOf(agentSessionId));
      return yield* (yield* AgentSessionService).setInteractionMode({
        agentSessionId,
        mode,
        from: origin,
      });
    });
const toFluidcast = switchTo('fluidcast');
const toTerminal = switchTo('terminal');
const release = (ids: ReadonlyArray<number>) =>
  AgentSessionService.use((agents) => agents.releaseControllers(ids));

/** Polls `condition` until it holds, or dies after `ms`. */
const eventually = (condition: () => boolean, ms = 2_000) =>
  Effect.gen(function* () {
    for (let waited = 0; !condition(); waited += 5) {
      if (waited >= ms) return yield* Effect.die(new Error('condition never held'));
      yield* Effect.sleep('5 millis');
    }
  });

// ── Terminal → Fluidcast ─────────────────────────────────────────────────────

test('switching to Fluidcast stops the terminal before the session starts, then records and publishes it', async () => {
  const { world, fluidcast, run } = makeWorld();
  const result = await run(
    Effect.gen(function* () {
      const switched = yield* toFluidcast();
      return { switched, interaction: yield* readInteraction(10) };
    }),
  );
  assert.equal(result.switched.mode, 'fluidcast');
  assert.equal(result.switched.fluidcastSessionId, 'fc-1');
  assert.equal(result.switched.generation, 1);
  assert.equal(typeof result.switched.executionId, 'string');
  assert.deepEqual(result.interaction, {
    mode: 'fluidcast',
    generation: 1,
    fluidcastSessionId: 'fc-1',
  });
  assert.deepEqual(world.log, ['pty.terminate:30', 'fluidcast.attach:10']);
  assert.deepEqual(world.sdkLaunches, [{ agentSessionId: 10, resume: 'claude-session' }]);
  assert.deepEqual(fluidcast.calls[0], {
    kind: 'attach',
    input: {
      agentSessionId: 10,
      harness: 'claude',
    },
  });
  // The plan is asked after the terminal stopped, so its final hooks count.
  assert.deepEqual(world.planAsks, [['pty.terminate:30']]);
  assert.deepEqual(switches(world.events), ['sdk']);
  assert.equal(changedCount(world.events), 1);
  // The persisted pointer stays on the stopped terminal; the interaction overrides it.
  assert.equal(world.rows.get(10)?.activePtyProcessId, 30);
});

test('switching to Fluidcast twice is idempotent', async () => {
  const { world, fluidcast, run } = makeWorld();
  const [first, second] = await run(Effect.all([toFluidcast(), toFluidcast()]));
  assert.deepEqual(first, second);
  assert.equal(fluidcast.calls.length, 1);
  assert.deepEqual(switches(world.events), ['sdk']);
});

test('a terminal that already ended is not terminated again before the start', async () => {
  const { world, run } = makeWorld({
    agents: [{ id: 10, activePtyProcessId: 30, activePtyProcess: ptyRow(30, 'exited') }],
  });
  await run(toFluidcast());
  assert.deepEqual(world.log, ['fluidcast.attach:10']);
});

test('every refusal happens before anything stops, and leaves the terminal running', async () => {
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly options: WorldOptions;
    readonly prepare?: Effect.Effect<void, never, ControllerRegistry | Scope.Scope>;
    readonly check: (error: unknown) => void;
  }> = [
    {
      name: 'Fluidcast disabled',
      options: { availability: 'disabled' },
      check: (error) => {
        assert.ok(error instanceof FluidcastUnavailable);
        assert.equal(error.reason, 'disabled');
      },
    },
    {
      name: 'invalid Fluidcast config',
      options: { availability: 'invalid' },
      check: (error) => {
        assert.ok(error instanceof FluidcastUnavailable);
        assert.equal(error.reason, 'invalid_config');
      },
    },
    {
      name: 'a harness with no SDK worker',
      options: {
        agents: [{ id: 10, harness: 'gemini' as unknown as AgentHarness }],
        controlPlane: allowUnknownHarnessControlPlaneLayer,
      },
      check: (error) => {
        assert.ok(error instanceof FluidcastUnavailable);
        assert.equal(error.reason, 'harness_unsupported');
      },
    },
    {
      name: 'a blocked launch',
      options: { controlPlane: blockedHarnessControlPlaneLayer('harness_disabled') },
      check: (error) => {
        assert.ok(error instanceof HarnessLaunchBlocked);
        assert.equal(error.reason, 'harness_disabled');
      },
    },
    {
      name: 'no placement',
      options: {},
      check: (error) => {
        assert.ok(error instanceof AgentSessionError);
        assert.equal(error.code, 'session_not_placed');
      },
    },
    {
      name: 'a deletion hold',
      options: {},
      prepare: Effect.flatMap(ControllerRegistry, (registry) =>
        registry.holdForDeletion([{ worktreeId: 1 }]),
      ),
      check: (error) => {
        assert.ok(error instanceof AgentSessionError);
        assert.equal(error.code, 'session_deleting');
      },
    },
  ];
  for (const testCase of cases) {
    const { world, run } = makeWorld(testCase.options);
    if (testCase.name === 'no placement') world.placements.set(10, null);
    const error = await run(
      Effect.gen(function* () {
        if (testCase.prepare) yield* testCase.prepare;
        return yield* Effect.flip(toFluidcast());
      }),
    );
    testCase.check(error);
    assert.deepEqual(world.log, [], testCase.name);
    assert.equal(world.rows.get(10)?.activePtyProcess?.status, 'running', testCase.name);
    assert.deepEqual(switches(world.events), [], testCase.name);
  }
});

test('each failed start records its reason, with the terminal stopped and a null interval', async () => {
  for (const reason of [
    'executable_not_found',
    'instrumentation_failed',
    'session_build_failed',
  ] as const) {
    const fluidcast = makeFakeFluidcastSessions({
      onAttach: () => Effect.fail(new FluidcastStartFailed({ reason })),
    });
    const { world, run } = makeWorld({ fluidcast });
    const result = await run(
      Effect.gen(function* () {
        const error = yield* Effect.flip(toFluidcast());
        return { error, interaction: yield* readInteraction(10) };
      }),
    );
    assert.ok(result.error instanceof FluidcastStartFailed, reason);
    assert.deepEqual(result.interaction, {
      mode: 'fluidcast_failed',
      generation: 1,
      failure: { code: 'fluidcast_start_failed', reason },
    });
    assert.equal(world.rows.get(10)?.activePtyProcess?.status, 'killed', reason);
    assert.deepEqual(switches(world.events), ['sdk', null], reason);
    assert.equal(changedCount(world.events), 1, reason);
  }
});

test('a start that hangs is bounded inside the uninterruptible switch', async () => {
  const { world, run } = makeWorld({ fluidcastLayer: hangingFluidcastSessionsLayer('30 millis') });
  const logs = makeLogCapture();
  const result = await run(
    Effect.gen(function* () {
      const error = yield* Effect.flip(toFluidcast());
      return { error, interaction: yield* readInteraction(10) };
    }).pipe(Effect.provide(logs.layer)),
  );
  assert.ok(result.error instanceof FluidcastStartFailed);
  assert.equal(result.error.reason, 'session_build_failed');
  assert.deepEqual(result.interaction, {
    mode: 'fluidcast_failed',
    generation: 1,
    failure: { code: 'fluidcast_start_failed', reason: 'session_build_failed' },
  });
  assert.deepEqual(switches(world.events), ['sdk', null]);
});

// ── Fluidcast → terminal ─────────────────────────────────────────────────────

test('switching back to terminal stops the session and resumes the persisted native session', async () => {
  const { world, run } = makeWorld();
  const result = await run(Effect.andThen(toFluidcast(), toTerminal()));
  assert.deepEqual(result, {
    mode: 'terminal',
    generation: 2,
    fluidcastSessionId: null,
    executionId: null,
  });
  assert.deepEqual(world.log, [
    'pty.terminate:30',
    'fluidcast.attach:10',
    'fluidcast.detach:fc-1',
    'pty.launch:100',
  ]);
  assert.deepEqual(world.launches, [{ agentSessionId: 10, resume: 'claude-session' }]);
  assert.deepEqual(switches(world.events), ['sdk', 'pty:100']);
  assert.equal(world.rows.get(10)?.activePtyProcessId, 100);
});

test('the terminal resumes the conversation the worker recorded, asked only after the worker stopped', async () => {
  // The worker's `SessionStarted` is recorded by the time its scope has closed, which `stop` waits for.
  let recordOnStop = () => {};
  const fluidcast = makeFakeFluidcastSessions({
    onDetach: () => Effect.sync(() => recordOnStop()),
  });
  const made = makeWorld({ fluidcast, agents: [{ id: 10, identity: null }] });
  recordOnStop = () => void made.world.identities.set(10, 'new-thread');
  await made.run(Effect.andThen(toFluidcast(), toTerminal()));
  assert.deepEqual(made.world.launches, [{ agentSessionId: 10, resume: 'new-thread' }]);
});

test('a voice handoff with no resume plan fails as unreadable after the stop, and starts nothing', async () => {
  const { world, fluidcast, run } = makeWorld({
    agents: [{ id: 10, identity: { unknown: 'harness_metadata_invalid' } }],
  });
  const result = await run(
    Effect.gen(function* () {
      const error = yield* Effect.flip(toFluidcast());
      return { error, interaction: yield* interactionOf() };
    }),
  );
  assert.ok(result.error instanceof FluidcastSessionUnreadable);
  assert.equal(result.error.reason, 'SessionUnreadable');
  assert.deepEqual(result.interaction, {
    mode: 'fluidcast_failed',
    generation: 1,
    failure: { code: 'fluidcast_session_unreadable', reason: 'SessionUnreadable' },
  });
  assert.deepEqual(world.log, ['pty.terminate:30']);
  assert.equal(fluidcast.calls.length, 0);
});

test('a voice handoff for an unavailable harness is refused harness_unavailable before anything stops', async () => {
  // Every roster harness is implemented, so the unavailable path is reached through an ID the roster does not know.
  const { world, fluidcast, run } = makeWorld({
    agents: [{ id: 10, harness: 'gemini' as unknown as AgentHarness }],
  });
  const error = await run(Effect.flip(toFluidcast()));
  assert.ok(error instanceof HarnessLaunchBlocked);
  assert.equal(error.reason, 'harness_unavailable');
  assert.deepEqual(world.log, []);
  assert.deepEqual(world.planAsks, [], 'refused before any plan');
  assert.equal(fluidcast.calls.length, 0);
});

test('a worker that recorded no native session gives a fresh terminal', async () => {
  const { world, run } = makeWorld({ agents: [{ id: 10, identity: null }] });
  await run(Effect.andThen(toFluidcast(), toTerminal()));
  assert.deepEqual(world.launches, [{ agentSessionId: 10, resume: null }]);
});

test('a failed terminal launch after the stop publishes a null interval', async () => {
  const { world, run } = makeWorld();
  const result = await run(
    Effect.gen(function* () {
      yield* toFluidcast();
      // The harness becomes unusable while the agent is under Fluidcast control.
      world.identities.set(10, { unknown: 'harness_metadata_invalid' });
      const error = yield* Effect.flip(toTerminal());
      return { error, interaction: yield* readInteraction(10) };
    }),
  );
  assert.ok(result.error instanceof AgentSessionError);
  assert.deepEqual(result.interaction, { mode: 'terminal', generation: 2 });
  assert.deepEqual(switches(world.events), ['sdk', null]);
});

test('switching to terminal is idempotent while the terminal runs, and relaunches one that ended', async () => {
  const running = makeWorld();
  const result = await running.run(toTerminal());
  assert.deepEqual(result, {
    mode: 'terminal',
    generation: 0,
    fluidcastSessionId: null,
    executionId: null,
  });
  assert.deepEqual(running.world.log, []);

  const ended = makeWorld({
    agents: [{ id: 10, activePtyProcessId: 30, activePtyProcess: ptyRow(30, 'exited') }],
  });
  await ended.run(toTerminal());
  assert.deepEqual(ended.world.log, ['pty.launch:100']);
  assert.deepEqual(switches(ended.world.events), ['pty:100']);
});

test('a terminal switch for an agent no pane holds is refused before anything stops', async () => {
  const { world, fluidcast, run } = makeWorld();
  const error = await run(
    Effect.gen(function* () {
      yield* toFluidcast();
      world.placements.set(10, null);
      return yield* Effect.flip(toTerminal());
    }),
  );
  assert.ok(error instanceof AgentSessionError);
  assert.equal(error.code, 'session_not_placed');
  assert.deepEqual(fluidcast.live(), ['fc-1']);
});

// ── Concurrency and interruption ─────────────────────────────────────────────

test('two agents switch concurrently while one start is held', async () => {
  const held = Effect.runSync(Deferred.make<void>());
  const log: string[] = [];
  const fluidcast = makeFakeFluidcastSessions({
    log,
    onAttach: (input) => (input.agentSessionId === 10 ? Deferred.await(held) : Effect.void),
  });
  const { run } = makeWorld({ fluidcast, agents: [{ id: 10 }, { id: 11 }] });
  const result = await run(
    Effect.gen(function* () {
      const first = yield* Effect.forkChild(toFluidcast(10));
      yield* eventually(() => log.includes('fluidcast.attach:10'));
      const second = yield* toFluidcast(11);
      const startedWhileHeld = fluidcast.live();
      yield* Deferred.succeed(held, undefined);
      return { first: yield* Fiber.join(first), second, startedWhileHeld };
    }),
  );
  assert.deepEqual(result.startedWhileHeld, ['fc-1']);
  assert.equal(result.second.fluidcastSessionId, 'fc-1');
  assert.equal(result.first.fluidcastSessionId, 'fc-2');
});

test("one agent's switches serialize behind its lock", async () => {
  const held = Effect.runSync(Deferred.make<void>());
  const log: string[] = [];
  const fluidcast = makeFakeFluidcastSessions({ log, onAttach: () => Deferred.await(held) });
  const { world, run } = makeWorld({ fluidcast });
  await run(
    Effect.gen(function* () {
      const first = yield* Effect.forkChild(toFluidcast());
      yield* eventually(() => log.includes('fluidcast.attach:10'));
      // Made from the state the first switch produces, so it is current once it holds the lock.
      const second = yield* Effect.forkChild(
        toTerminal(10, { generation: 1, fluidcastSessionId: 'fc-1', processIncarnation: null }),
      );
      yield* Effect.sleep('20 millis');
      // The terminal switch waits for the lock; it has not detached the session being attached.
      assert.equal(fluidcast.calls.filter((call) => call.kind === 'detach').length, 0);
      yield* Deferred.succeed(held, undefined);
      yield* Fiber.join(first);
      yield* Fiber.join(second);
    }),
  );
  assert.deepEqual(switches(world.events), ['sdk', 'pty:100']);
});

test("a caller's interruption does not cut a switch that holds the lock", async () => {
  const held = Effect.runSync(Deferred.make<void>());
  const log: string[] = [];
  const fluidcast = makeFakeFluidcastSessions({ log, onAttach: () => Deferred.await(held) });
  const { world, run } = makeWorld({ fluidcast });
  const interaction = await run(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(toFluidcast());
      yield* eventually(() => log.includes('fluidcast.attach:10'));
      const interrupting = yield* Effect.forkChild(Fiber.interrupt(fiber));
      yield* Deferred.succeed(held, undefined);
      yield* Fiber.join(interrupting);
      return yield* readInteraction(10);
    }),
  );
  assert.deepEqual(interaction, { mode: 'fluidcast', generation: 1, fluidcastSessionId: 'fc-1' });
  assert.deepEqual(switches(world.events), ['sdk']);
});

test('a caller interrupted while waiting for the lock does not run its switch later', async () => {
  const held = Effect.runSync(Deferred.make<void>());
  const log: string[] = [];
  const fluidcast = makeFakeFluidcastSessions({ log, onAttach: () => Deferred.await(held) });
  const { world, run } = makeWorld({ fluidcast });
  await run(
    Effect.gen(function* () {
      const first = yield* Effect.forkChild(toFluidcast());
      yield* eventually(() => log.includes('fluidcast.attach:10'));
      const queued = yield* Effect.forkChild(toTerminal());
      yield* Effect.sleep('10 millis');
      yield* Fiber.interrupt(queued);
      yield* Deferred.succeed(held, undefined);
      yield* Fiber.join(first);
    }),
  );
  assert.deepEqual(switches(world.events), ['sdk']);
  assert.equal(fluidcast.live().length, 1);
});

// ── Release and holds ────────────────────────────────────────────────────────

test('release stops a hidden Fluidcast session and is idempotent', async () => {
  const { world, fluidcast, run } = makeWorld();
  const interaction = await run(
    Effect.gen(function* () {
      yield* toFluidcast();
      yield* release([10]);
      yield* release([10]);
      return yield* readInteraction(10);
    }),
  );
  assert.deepEqual(interaction, { mode: 'terminal', generation: 2 });
  assert.deepEqual(fluidcast.live(), []);
  // The stopped terminal is not terminated again, and the second release ends nothing.
  assert.deepEqual(world.log, ['pty.terminate:30', 'fluidcast.attach:10', 'fluidcast.detach:fc-1']);
  assert.deepEqual(switches(world.events), ['sdk', null]);
});

test('release terminates a running terminal and publishes one null interval per ended agent', async () => {
  const { world, run } = makeWorld({ agents: [{ id: 10 }, { id: 11, activePtyProcessId: null }] });
  await run(release([10, 11]));
  assert.deepEqual(world.log, ['pty.terminate:30']);
  assert.deepEqual(switches(world.events, 10), [null]);
  assert.deepEqual(switches(world.events, 11), []);
});

test('a Fluidcast start holding the lock when a pane delete releases it completes and is then stopped', async () => {
  const held = Effect.runSync(Deferred.make<void>());
  const log: string[] = [];
  const fluidcast = makeFakeFluidcastSessions({ log, onAttach: () => Deferred.await(held) });
  const { world, run } = makeWorld({ fluidcast });
  const after = await run(
    Effect.gen(function* () {
      const switching = yield* Effect.forkChild(toFluidcast());
      yield* eventually(() => log.includes('fluidcast.attach:10'));
      // The pane delete commits, then releases.
      world.placements.set(10, null);
      const releasing = yield* Effect.forkChild(release([10]));
      yield* Deferred.succeed(held, undefined);
      yield* Fiber.join(switching);
      yield* Fiber.join(releasing);
      return {
        interaction: yield* readInteraction(10),
        later: yield* Effect.flip(toFluidcast()),
      };
    }),
  );
  assert.deepEqual(after.interaction, { mode: 'terminal', generation: 2 });
  assert.deepEqual(fluidcast.live(), []);
  assert.ok(after.later instanceof AgentSessionError);
  assert.equal(after.later.code, 'session_not_placed');
  assert.deepEqual(switches(world.events), ['sdk', null]);
});

test('release ends the terminal a switch back launched after the delete read its pointers', async () => {
  const held = Effect.runSync(Deferred.make<void>());
  const log: string[] = [];
  const fluidcast = makeFakeFluidcastSessions({ log, onDetach: () => Deferred.await(held) });
  const { world, run } = makeWorld({ fluidcast });
  await run(
    Effect.gen(function* () {
      yield* toFluidcast();
      const switching = yield* Effect.forkChild(toTerminal());
      yield* eventually(() => log.includes('fluidcast.detach:fc-1'));
      // The pane delete commits while the Fluidcast teardown is held, then releases.
      world.placements.set(10, null);
      const releasing = yield* Effect.forkChild(release([10]));
      yield* Deferred.succeed(held, undefined);
      yield* Fiber.join(switching);
      yield* Fiber.join(releasing);
    }),
  );
  assert.deepEqual(world.log.slice(-2), ['pty.launch:100', 'pty.terminate:100']);
  assert.deepEqual(switches(world.events), ['sdk', 'pty:100', null]);
});

test('a switch queued behind a pane delete is refused in both directions', async () => {
  for (const direction of ['fluidcast', 'terminal'] as const) {
    const { world, run } = makeWorld({
      agents: [{ id: 10, activePtyProcessId: 30, activePtyProcess: ptyRow(30, 'exited') }],
    });
    const error = await run(
      Effect.gen(function* () {
        world.placements.set(10, null);
        yield* release([10]);
        return yield* Effect.flip(direction === 'fluidcast' ? toFluidcast() : toTerminal());
      }),
    );
    assert.ok(error instanceof AgentSessionError);
    assert.equal(error.code, 'session_not_placed', direction);
    assert.deepEqual(world.log, [], direction);
  }
});

test('a re-placed agent can switch again', async () => {
  const { world, run } = makeWorld();
  const result = await run(
    Effect.gen(function* () {
      world.placements.set(10, null);
      const refused = yield* Effect.flip(toFluidcast());
      world.placements.set(10, { surfaceId: 2, paneId: 5 });
      return { refused, switched: yield* toFluidcast() };
    }),
  );
  assert.ok(result.refused instanceof AgentSessionError);
  assert.equal(result.switched.mode, 'fluidcast');
});

test('a hold lasts for its scope, and overlapping holds end independently', async () => {
  const { run } = makeWorld();
  const result = await run(
    Effect.gen(function* () {
      const agents = yield* AgentSessionService;
      const first = yield* Scope.make();
      const second = yield* Scope.make();
      yield* agents.holdWorktreesForDeletion([1]).pipe(Scope.provide(first));
      yield* agents.holdWorktreesForDeletion([1]).pipe(Scope.provide(second));
      const whileBoth = yield* Effect.flip(toFluidcast());
      // One delete fails and ends its hold; the other's still refuses.
      yield* Scope.close(first, Exit.fail('git failed'));
      const whileOne = yield* Effect.flip(toFluidcast());
      yield* Scope.close(second, Exit.void);
      return { whileBoth, whileOne, after: yield* toFluidcast() };
    }),
  );
  for (const refused of [result.whileBoth, result.whileOne]) {
    assert.ok(refused instanceof AgentSessionError);
    assert.equal(refused.code, 'session_deleting');
  }
  assert.equal(result.after.mode, 'fluidcast');
});

test('a worktree hold refuses every agent of that worktree, including one it never listed, and only those', async () => {
  const { run } = makeWorld({
    agents: [
      { id: 10, worktreeId: 1 },
      { id: 11, worktreeId: 1 },
      { id: 12, worktreeId: 2 },
    ],
  });
  const result = await run(
    Effect.gen(function* () {
      yield* (yield* AgentSessionService).holdWorktreesForDeletion([1]);
      return {
        held: yield* Effect.flip(toFluidcast(11)),
        other: yield* toFluidcast(12),
      };
    }),
  );
  assertDeleting(result.held);
  assert.equal(result.other.mode, 'fluidcast');
});

function assertDeleting(error: unknown) {
  assert.ok(error instanceof AgentSessionError);
  assert.equal(error.code, 'session_deleting');
}

test('a project hold refuses every agent of every worktree in that project, and only those', async () => {
  const { run } = makeWorld({
    agents: [
      { id: 10, worktreeId: 1 },
      { id: 11, worktreeId: 2 },
      { id: 12, worktreeId: 3 },
    ],
  });
  const result = await run(
    Effect.gen(function* () {
      const registry = yield* ControllerRegistry;
      // Project 101 owns worktree 1, project 102 worktree 2: hold 101 and 102.
      yield* (yield* AgentSessionService).holdProjectForDeletion(101);
      yield* registry.holdForDeletion([{ projectId: 102 }]);
      return {
        first: yield* Effect.flip(toFluidcast(10)),
        second: yield* Effect.flip(toFluidcast(11)),
        other: yield* toFluidcast(12),
      };
    }),
  );
  assertDeleting(result.first);
  assertDeleting(result.second);
  assert.equal(result.other.mode, 'fluidcast');
});

// ── Failed handoffs, Retry and Back to terminal ──────────────────────────────

/** A Fluidcast fake whose first `count` attaches fail with `failure`, then succeed. */
function failingStarts(failure: FluidcastStartFailed | (() => never), count = 1, log?: string[]) {
  let remaining = count;
  return makeFakeFluidcastSessions({
    ...(log === undefined ? {} : { log }),
    onAttach: () => {
      if (remaining === 0) return Effect.void;
      remaining -= 1;
      return typeof failure === 'function' ? Effect.sync(failure) : Effect.fail(failure);
    },
  });
}

const interactionOf = (agentSessionId = 10) => readInteraction(agentSessionId);

test('an unreadable session records its reason and the SDK start received the native ID persisted while stopping', async () => {
  const { world, run } = makeWorld({
    agents: [{ id: 10, identity: null }],
    nativeIdPersistedOnStop: 'persisted-while-stopping',
    onSdkStart: () =>
      Effect.fail(
        new WorkerSetupError({
          sessionId: 'persisted-while-stopping',
          reason: 'SessionNotFound',
        }),
      ),
  });
  const result = await run(
    Effect.gen(function* () {
      const error = yield* Effect.flip(toFluidcast());
      return { error, interaction: yield* interactionOf() };
    }),
  );
  assert.ok(result.error instanceof FluidcastSessionUnreadable);
  assert.deepEqual(result.interaction, {
    mode: 'fluidcast_failed',
    generation: 1,
    failure: { code: 'fluidcast_session_unreadable', reason: 'SessionNotFound' },
  });
  assert.deepEqual(world.sdkLaunches, [{ agentSessionId: 10, resume: 'persisted-while-stopping' }]);
  assert.deepEqual(switches(world.events), [null]);
  assert.equal(changedCount(world.events), 1);
});

test('a defect after the stop is recorded and still propagates as a defect', async () => {
  const fluidcast = failingStarts(() => {
    throw new Error('worker exploded with a secret in its message');
  });
  const { world, run } = makeWorld({ fluidcast });
  const result = await run(
    Effect.gen(function* () {
      const exit = yield* Effect.exit(toFluidcast());
      return { exit, interaction: yield* interactionOf() };
    }),
  );
  assert.ok(Exit.isFailure(result.exit) && Cause.hasDies(result.exit.cause));
  assert.deepEqual(result.interaction, {
    mode: 'fluidcast_failed',
    generation: 1,
    failure: { code: 'fluidcast_preparation_failed', diagnostic: 'Error' },
  });
  assert.deepEqual(switches(world.events), ['sdk', null]);
});

test('a terminal stop that reports an error blocks Fluidcast and publishes no null interval', async () => {
  const { world, fluidcast, faults, run } = makeWorld();
  faults.terminateFails = true;
  const result = await run(
    Effect.gen(function* () {
      const error = yield* Effect.flip(toFluidcast());
      return { error, interaction: yield* interactionOf() };
    }),
  );
  assert.ok(result.error instanceof AgentTerminalStopFailed);
  assert.equal(result.error.ptyProcessId, 30);
  assert.deepEqual(result.interaction, {
    mode: 'fluidcast_failed',
    generation: 1,
    failure: {
      code: 'terminal_stop_failed',
      diagnostic: 'PTY kill error (ptyProcess=30): Error',
    },
  });
  assert.deepEqual(fluidcast.calls, []);
  assert.equal(world.rows.get(10)?.activePtyProcess?.status, 'running');
  // Nothing ended: the terminal's own interval stays open.
  assert.deepEqual(switches(world.events), []);
  assert.equal(changedCount(world.events), 1);
});

test('Retry from a failed state starts Fluidcast without stopping the stopped terminal again', async () => {
  const fluidcast = failingStarts(new FluidcastStartFailed({ reason: 'executable_not_found' }));
  const { world, run } = makeWorld({ fluidcast });
  const result = await run(
    Effect.gen(function* () {
      yield* Effect.flip(toFluidcast());
      return { retried: yield* toFluidcast(), interaction: yield* interactionOf() };
    }),
  );
  assert.equal(result.retried.mode, 'fluidcast');
  assert.deepEqual(result.interaction, {
    mode: 'fluidcast',
    generation: 2,
    fluidcastSessionId: result.retried.fluidcastSessionId,
  });
  assert.deepEqual(world.log, ['pty.terminate:30']);
  assert.deepEqual(switches(world.events), ['sdk', null, 'sdk']);
});

test('a failing Retry replaces the record and raises the generation', async () => {
  let attempt = 0;
  const { run } = makeWorld({
    onSdkStart: () =>
      attempt++ === 0
        ? Effect.fail(
            new WorkerSetupError({
              sessionId: 'claude-session',
              reason: 'SessionUnreadable',
            }),
          )
        : Effect.void,
    fluidcast: failingStarts(new FluidcastStartFailed({ reason: 'instrumentation_failed' })),
  });
  const interaction = await run(
    Effect.gen(function* () {
      yield* Effect.flip(toFluidcast());
      yield* Effect.flip(toFluidcast());
      return yield* interactionOf();
    }),
  );
  assert.deepEqual(interaction, {
    mode: 'fluidcast_failed',
    generation: 2,
    failure: { code: 'fluidcast_start_failed', reason: 'instrumentation_failed' },
  });
});

test('Retry after a stop failure stops the terminal, then starts', async () => {
  const { world, faults, run } = makeWorld();
  faults.terminateFails = true;
  const result = await run(
    Effect.gen(function* () {
      yield* Effect.flip(toFluidcast());
      faults.terminateFails = false;
      return yield* toFluidcast();
    }),
  );
  assert.equal(result.mode, 'fluidcast');
  assert.deepEqual(world.log, ['pty.terminate:30', 'pty.terminate:30', 'fluidcast.attach:10']);
  assert.deepEqual(switches(world.events), ['sdk']);
});

test('Back to terminal resumes the stored native session, or launches fresh without one', async () => {
  for (const harnessSessionId of ['claude-session', null]) {
    const fluidcast = failingStarts(new FluidcastStartFailed({ reason: 'session_build_failed' }));
    const { world, run } = makeWorld({
      fluidcast,
      agents: [{ id: 10, identity: harnessSessionId }],
    });
    const result = await run(
      Effect.gen(function* () {
        yield* Effect.flip(toFluidcast());
        return { back: yield* toTerminal(), interaction: yield* interactionOf() };
      }),
    );
    assert.deepEqual(result.back, {
      mode: 'terminal',
      generation: 2,
      fluidcastSessionId: null,
      executionId: null,
    });
    assert.deepEqual(result.interaction, { mode: 'terminal', generation: 2 });
    assert.deepEqual(world.launches, [{ agentSessionId: 10, resume: harnessSessionId }]);
    assert.deepEqual(switches(world.events), ['sdk', null, 'pty:100']);
    // One change for the failure, one for Back.
    assert.equal(changedCount(world.events), 2);
  }
});

test('Back to terminal whose launch fails stays in terminal mode and returns the error', async () => {
  const fluidcast = failingStarts(new FluidcastStartFailed({ reason: 'executable_not_found' }));
  const { world, run } = makeWorld({ fluidcast });
  const result = await run(
    Effect.gen(function* () {
      yield* Effect.flip(toFluidcast());
      world.identities.set(10, { unknown: 'harness_metadata_invalid' });
      const error = yield* Effect.flip(toTerminal());
      return { error, interaction: yield* interactionOf() };
    }),
  );
  assert.ok(result.error instanceof AgentSessionError);
  assert.equal(result.error.code, 'harness_metadata_invalid');
  assert.deepEqual(result.interaction, { mode: 'terminal', generation: 2 });
  assert.deepEqual(world.launches, []);
  assert.deepEqual(switches(world.events), ['sdk', null]);
  assert.equal(changedCount(world.events), 2);
});

test('Back to terminal after a stop failure keeps the running terminal and launches nothing', async () => {
  const { world, faults, run } = makeWorld();
  faults.terminateFails = true;
  const result = await run(
    Effect.gen(function* () {
      yield* Effect.flip(toFluidcast());
      return { back: yield* toTerminal(), interaction: yield* interactionOf() };
    }),
  );
  assert.deepEqual(result.back, {
    mode: 'terminal',
    generation: 2,
    fluidcastSessionId: null,
    executionId: null,
  });
  assert.deepEqual(result.interaction, { mode: 'terminal', generation: 2 });
  assert.deepEqual(world.log, ['pty.terminate:30']);
  assert.deepEqual(switches(world.events), []);
  assert.equal(changedCount(world.events), 2);
});

test('an admission refusal from a failed state leaves the record and its generation', async () => {
  const fluidcast = failingStarts(new FluidcastStartFailed({ reason: 'executable_not_found' }));
  const { world, run } = makeWorld({ fluidcast });
  const result = await run(
    Effect.gen(function* () {
      yield* Effect.flip(toFluidcast());
      const before = yield* interactionOf();
      world.placements.set(10, null);
      const retry = yield* Effect.flip(toFluidcast());
      const back = yield* Effect.flip(toTerminal());
      return { before, retry, back, after: yield* interactionOf() };
    }),
  );
  for (const refused of [result.retry, result.back]) {
    assert.ok(refused instanceof AgentSessionError);
    assert.equal(refused.code, 'session_not_placed');
  }
  assert.deepEqual(result.after, result.before);
  assert.deepEqual(world.log, ['pty.terminate:30']);
});

test('a switch from a controller that is no longer current is refused and changes nothing', async () => {
  const cases: ReadonlyArray<{
    readonly name: string;
    /** A fresh world's options for each direction. */
    readonly options?: () => WorldOptions;
    /** Reaches the state the stale origin was captured in, and returns it. */
    readonly setup: Effect.Effect<
      AgentSessionInteractionOrigin,
      unknown,
      AgentSessionService | ControllerRegistry | FluidcastSessions
    >;
  }> = [
    {
      name: 'an earlier generation',
      setup: Effect.gen(function* () {
        const stale = yield* originOf();
        yield* toFluidcast();
        yield* toTerminal();
        const current = yield* originOf();
        // Only the generation is stale: the relaunched terminal's incarnation is current.
        return { ...current, generation: stale.generation };
      }),
    },
    {
      name: 'a stopped Fluidcast instance',
      setup: Effect.gen(function* () {
        yield* toFluidcast();
        const stale = yield* originOf();
        yield* toTerminal();
        yield* toFluidcast();
        const current = yield* originOf();
        return { ...current, fluidcastSessionId: stale.fluidcastSessionId };
      }),
    },
    {
      name: 'an old terminal incarnation',
      options: () => ({
        agents: [{ id: 10, activePtyProcessId: 30, activePtyProcess: ptyRow(30, 'exited') }],
      }),
      setup: Effect.gen(function* () {
        // Captured before the pane's own relaunch, which keeps the generation.
        const stale = yield* originOf();
        yield* toTerminal();
        return stale;
      }),
    },
    {
      name: 'a previous failure',
      options: () => ({
        fluidcast: failingStarts(new FluidcastStartFailed({ reason: 'executable_not_found' }), 2),
      }),
      setup: Effect.gen(function* () {
        yield* Effect.flip(toFluidcast());
        const stale = yield* originOf();
        yield* Effect.flip(toFluidcast());
        return stale;
      }),
    },
  ];
  for (const testCase of cases) {
    for (const mode of ['fluidcast', 'terminal'] as const) {
      const { world, run } = makeWorld(testCase.options?.());
      const result = await run(
        Effect.gen(function* () {
          const stale = yield* testCase.setup;
          const before = yield* interactionOf();
          const log = [...world.log];
          const events = world.events.length;
          const error = yield* Effect.flip(switchTo(mode)(10, stale));
          return {
            error,
            before,
            after: yield* interactionOf(),
            unchangedLog: log.length === world.log.length,
            newEvents: world.events.length - events,
          };
        }),
      );
      const label = `${testCase.name} → ${mode}`;
      assert.ok(result.error instanceof AgentSessionError, label);
      assert.equal(result.error.code, 'interaction_changed', label);
      assert.deepEqual(result.after, result.before, label);
      assert.ok(result.unchangedLog, label);
      assert.equal(result.newEvents, 0, label);
    }
  }
});

test('release clears a failed record and publishes it ended', async () => {
  const fluidcast = failingStarts(new FluidcastStartFailed({ reason: 'executable_not_found' }));
  const { world, run } = makeWorld({ fluidcast });
  const interaction = await run(
    Effect.gen(function* () {
      yield* Effect.flip(toFluidcast());
      yield* release([10]);
      return yield* interactionOf();
    }),
  );
  assert.deepEqual(interaction, { mode: 'terminal', generation: 2 });
  assert.deepEqual(world.log, ['pty.terminate:30']);
  assert.deepEqual(switches(world.events), ['sdk', null, null]);
});

// ── Terminal gates ───────────────────────────────────────────────────────────

const ensure = (
  options?: Parameters<AgentSessionService['Service']['ensureActivePtyProcess']>[1],
) => AgentSessionService.use((agents) => agents.ensureActivePtyProcess(10, options));

function assertRefusedWith(error: unknown, code: string, label: string) {
  assert.ok(error instanceof AgentSessionError, label);
  assert.equal(error.code, code, label);
}

test('ensuring a terminal is refused unless the agent is in terminal mode at the expected generation', async () => {
  // Fluidcast: the stopped terminal would be relaunched, or named by an expected incarnation.
  const underFluidcast = makeWorld();
  const fluidcastRefusals = await underFluidcast.run(
    Effect.gen(function* () {
      yield* toFluidcast();
      return {
        launch: yield* Effect.flip(ensure()),
        expected: yield* Effect.flip(ensure({ expectedIncarnation: 'pty:30' })),
      };
    }),
  );
  assertRefusedWith(fluidcastRefusals.launch, 'not_in_terminal_mode', 'fluidcast launch');
  assertRefusedWith(fluidcastRefusals.expected, 'not_in_terminal_mode', 'fluidcast expected');
  assert.match(
    (fluidcastRefusals.launch as AgentSessionError).message,
    /not in terminal mode \(current controller: fluidcast\)\.$/,
  );
  assert.deepEqual(underFluidcast.world.launches, []);

  // A failed switch whose stop failed: the running terminal would be reused.
  const failed = makeWorld();
  failed.faults.terminateFails = true;
  const failedRefusals = await failed.run(
    Effect.gen(function* () {
      yield* Effect.flip(toFluidcast());
      return {
        reuse: yield* Effect.flip(ensure()),
        expected: yield* Effect.flip(ensure({ expectedIncarnation: 'pty:30' })),
        // The mode is checked first, whatever generation the token carries.
        stale: yield* Effect.flip(ensure({ controllerGeneration: 0 })),
      };
    }),
  );
  for (const [label, error] of Object.entries(failedRefusals))
    assertRefusedWith(error, 'not_in_terminal_mode', `failed ${label}`);
  assert.match(
    (failedRefusals.reuse as AgentSessionError).message,
    /not in terminal mode \(current controller: fluidcast_failed\)\.$/,
  );
  assert.deepEqual(failed.world.launches, []);

  // Back in terminal mode at a newer generation: a token from the earlier one is refused.
  const roundTrip = makeWorld();
  const tokens = await roundTrip.run(
    Effect.gen(function* () {
      yield* toFluidcast();
      yield* toTerminal();
      return {
        stale: yield* Effect.flip(ensure({ controllerGeneration: 0 })),
        current: yield* ensure({ controllerGeneration: 2 }),
      };
    }),
  );
  assertRefusedWith(tokens.stale, 'interaction_changed', 'stale generation');
  assert.equal(tokens.current, 100);
});

test('a running-terminal write is refused after the controller changed, mode first', async () => {
  const { world, run } = makeWorld();
  const result = await run(
    Effect.gen(function* () {
      const agents = yield* AgentSessionService;
      const used: number[] = [];
      const use = (ptyProcessId: number) => Effect.sync(() => void used.push(ptyProcessId));
      yield* agents.withRunningTerminal(10, 0, use);
      yield* toFluidcast();
      const underFluidcast = yield* Effect.flip(agents.withRunningTerminal(10, 0, use));
      yield* toTerminal();
      const stale = yield* Effect.flip(agents.withRunningTerminal(10, 0, use));
      yield* agents.withRunningTerminal(10, 2, use);
      return { used, underFluidcast, stale };
    }),
  );
  assert.deepEqual(result.used, [30, 100]);
  assertRefusedWith(result.underFluidcast, 'not_in_terminal_mode', 'under Fluidcast');
  assertRefusedWith(result.stale, 'interaction_changed', 'stale generation');
  assert.deepEqual(world.log, [
    'pty.terminate:30',
    'fluidcast.attach:10',
    'fluidcast.detach:fc-1',
    'pty.launch:100',
  ]);
});

test('a switch queued behind a running-terminal write runs only after the write', async () => {
  const held = Effect.runSync(Deferred.make<void>());
  const { world, run } = makeWorld();
  await run(
    Effect.gen(function* () {
      const agents = yield* AgentSessionService;
      const writing = yield* Effect.forkChild(
        agents.withRunningTerminal(10, 0, (ptyProcessId) =>
          Effect.gen(function* () {
            world.log.push(`write:start:${ptyProcessId}`);
            yield* Deferred.await(held);
            world.log.push(`write:end:${ptyProcessId}`);
          }),
        ),
      );
      yield* eventually(() => world.log.includes('write:start:30'));
      const switching = yield* Effect.forkChild(toFluidcast());
      yield* Effect.sleep('20 millis');
      assert.deepEqual(world.log, ['write:start:30']);
      yield* Deferred.succeed(held, undefined);
      yield* Fiber.join(writing);
      yield* Fiber.join(switching);
    }),
  );
  assert.deepEqual(world.log, [
    'write:start:30',
    'write:end:30',
    'pty.terminate:30',
    'fluidcast.attach:10',
  ]);
});

test("the controller's liveness follows its mode", async () => {
  const live = (agentSessionId = 10) =>
    AgentSessionService.use((agents) => agents.isControllerLive(agentSessionId));

  const terminal = makeWorld({
    agents: [
      { id: 10 },
      { id: 11, activePtyProcessId: 31, activePtyProcess: ptyRow(31, 'exited') },
    ],
  });
  assert.deepEqual(await terminal.run(Effect.all([live(10), live(11)])), [true, false]);

  const fluidcast = makeWorld();
  const fluidcastLiveness = await fluidcast.run(
    Effect.gen(function* () {
      yield* toFluidcast();
      const whileLive = yield* live();
      yield* (yield* ControllerRegistry).closeSdkExecution(10);
      return { whileLive, afterFault: yield* live() };
    }),
  );
  assert.deepEqual(fluidcastLiveness, { whileLive: true, afterFault: false });

  // A failed switch reads its PTY row: running only when its stop failed.
  const stopFailed = makeWorld();
  stopFailed.faults.terminateFails = true;
  assert.equal(await stopFailed.run(Effect.andThen(Effect.flip(toFluidcast()), live())), true);
  const startFailed = makeWorld({
    fluidcast: failingStarts(new FluidcastStartFailed({ reason: 'executable_not_found' })),
  });
  assert.equal(await startFailed.run(Effect.andThen(Effect.flip(toFluidcast()), live())), false);
});

// ── Interaction state ────────────────────────────────────────────────────────

test('the generation rises exactly on record changes and never repeats', async () => {
  const { run } = makeWorld({ agents: [{ id: 10 }, { id: 11 }] });
  const result = await run(
    Effect.gen(function* () {
      const registry = yield* ControllerRegistry;
      const seen: number[] = [yield* registry.getGeneration(10)];
      yield* registry.clearVoiceOverlay(10);
      seen.push(yield* registry.getGeneration(10));
      seen.push(
        yield* registry.setVoiceOverlay(10, {
          mode: 'fluidcast',
          fluidcastSessionId: 'fc-a' as FluidcastSessionId,
          since: '2026-10-01T00:00:00.000Z',
        }),
      );
      yield* registry.clearVoiceOverlay(10);
      seen.push(yield* registry.getGeneration(10));
      seen.push(
        yield* registry.setVoiceOverlay(10, {
          mode: 'fluidcast_failed',
          failure: { code: 'fluidcast_preparation_failed', diagnostic: 'x' },
        }),
      );
      seen.push(
        yield* registry.setVoiceOverlay(10, {
          mode: 'fluidcast_failed',
          failure: { code: 'terminal_stop_failed', diagnostic: 'y' },
        }),
      );
      yield* registry.clearVoiceOverlay(10);
      seen.push(yield* registry.getGeneration(10));
      yield* registry.setVoiceOverlay(11, {
        mode: 'fluidcast',
        fluidcastSessionId: 'fc-b' as FluidcastSessionId,
        since: '2026-10-01T00:00:00.000Z',
      });
      return {
        seen,
        overlay11: yield* registry.getVoiceOverlay(11),
        other: yield* registry.getGeneration(11),
      };
    }),
  );
  // Clearing an absent overlay changes nothing; every overlay change is a new generation.
  assert.deepEqual(result.seen, [0, 0, 1, 2, 3, 4, 5]);
  assert.equal(result.overlay11?.mode, 'fluidcast');
  assert.equal(result.other, 1);
});

test('a failed switch does not leave a live fluidcast overlay', async () => {
  const fluidcast = failingStarts(new FluidcastStartFailed({ reason: 'executable_not_found' }));
  const { run } = makeWorld({ fluidcast, agents: [{ id: 10 }, { id: 11 }] });
  const overlays = await run(
    Effect.gen(function* () {
      yield* Effect.flip(toFluidcast(10));
      yield* toFluidcast(11);
      const registry = yield* ControllerRegistry;
      return {
        ten: (yield* registry.getVoiceOverlay(10))?.mode ?? null,
        eleven: (yield* registry.getVoiceOverlay(11))?.mode ?? null,
      };
    }),
  );
  assert.deepEqual(overlays, { ten: 'fluidcast_failed', eleven: 'fluidcast' });
});

// ── Handoffs over the real observation records ───────────────────────────────

/** A temporary data root with agent 10's v2 marker, as session creation writes it. */
function observedRoot() {
  const root = mkdtempSync(join(tmpdir(), 'isagi-handoff-observations-'));
  writeMarker(root, { version: 2 }, 10);
  return root;
}

test('terminal to voice resumes the current identity with program-status.jsonl unreadable', async () => {
  const root = observedRoot();
  try {
    // A directory where the record file should be: anything on the handoff that reads it would fail.
    mkdirSync(join(sessionDirectory(root, 10), 'program-status.jsonl'));
    appendHookRecord(
      { directory: sessionDirectory(root, 10) },
      {
        harness: 'claude',
        harnessSessionId: 'claude-a',
        nativeEvent: 'UserPromptSubmit',
        recordedAt: '2026-11-29T21:00:01.000Z',
        ptyProcessId: 30,
      },
    );
    const { world, run } = makeWorld({ observationsRoot: root });
    const result = await run(toFluidcast());
    assert.equal(result.mode, 'fluidcast');
    assert.equal(result.fluidcastSessionId, 'fc-1');
    assert.equal(result.generation, 1);
    assert.equal(typeof result.executionId, 'string');
    assert.deepEqual(world.log, ['pty.terminate:30', 'fluidcast.attach:10']);
    assert.deepEqual(world.sdkLaunches, [{ agentSessionId: 10, resume: 'claude-a' }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('voice to terminal resumes from a SessionStarted the worker recorded just before the stop', async () => {
  const root = observedRoot();
  try {
    const { world, run } = makeWorld({ observationsRoot: root });
    await run(
      Effect.gen(function* () {
        // No identity yet: the voice session starts fresh.
        yield* toFluidcast();
        // What the SDK recorder wrote while the worker ran: its first turn, then its native session.
        for (const [seconds, event] of [
          [1, { _tag: 'Consumed' }],
          [2, { _tag: 'SessionStarted', sessionId: 'claude-voice' }],
        ] as const) {
          appendSdkEvent(root, {
            agentSessionId: 10,
            sdkExecutionId: 'fc-1',
            event,
            receivedAt: `2026-11-29T21:00:0${seconds}.000Z`,
          });
        }
        yield* toTerminal();
      }),
    );
    assert.deepEqual(world.launches, [{ agentSessionId: 10, resume: 'claude-voice' }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── Phase 3: GUI transitions & zero-restart gui <-> fluidcast ────────────────

test('gui -> fluidcast -> gui mid-turn (busy: true) preserves executionId and LiveSdkSession with zero SDK restart', async () => {
  const { world, run } = makeWorld({
    agents: [
      {
        id: 10,
        harness: 'claude',
        interfaceMode: 'gui',
        activePtyProcessId: null,
        activePtyProcess: null,
      },
    ],
  });
  const result = await run(
    Effect.gen(function* () {
      const agents = yield* AgentSessionService;
      const registry = yield* ControllerRegistry;
      const opened = yield* agents.openGuiSession({ agentSessionId: 10 });
      const hostedBefore = yield* registry.getHostedSdk(10);
      assert.equal(hostedBefore?.status, 'live');
      // Drive the hosted LiveSdkSession into an active mid-turn (`busy: true`) state before swapping.
      yield* hostedBefore.session.send({
        id: 'mid-turn-1',
        prompt: 'Keep working while I switch to voice.',
        modifiers: [],
        delivery: 'send',
      });
      const busyBefore = yield* hostedBefore.session.observe.pipe(
        Stream.runHead,
        Effect.map((opt) =>
          opt._tag === 'Some' && opt.value._tag === 'Snapshot' ? opt.value.busy : false,
        ),
      );
      const origin1 = yield* originOf(10);
      const voice = yield* agents.setInteractionMode({
        agentSessionId: 10,
        mode: 'fluidcast',
        from: origin1,
      });
      const origin2 = yield* originOf(10);
      const backToGui = yield* agents.setInteractionMode({
        agentSessionId: 10,
        mode: 'gui',
        from: origin2,
      });
      const hostedAfter = yield* registry.getHostedSdk(10);
      const busyAfter =
        hostedAfter?.status === 'live'
          ? yield* hostedAfter.session.observe.pipe(
              Stream.runHead,
              Effect.map((opt) =>
                opt._tag === 'Some' && opt.value._tag === 'Snapshot' ? opt.value.busy : false,
              ),
            )
          : false;
      return { opened, voice, backToGui, hostedAfter, busyBefore, busyAfter };
    }),
  );
  assert.equal(world.sdkLaunches.length, 1, 'SDK process was started only once');
  assert.equal(result.busyBefore, true);
  assert.equal(result.busyAfter, true);
  assert.equal(result.voice.mode, 'fluidcast');
  assert.equal(result.voice.executionId, result.opened.executionId);
  assert.equal(result.backToGui.mode, 'gui');
  assert.equal(result.backToGui.executionId, result.opened.executionId);
  assert.equal(result.hostedAfter?.status, 'live');
  assert.equal(result.hostedAfter?.executionId, result.opened.executionId);
});

test('gui -> fluidcast attach failure keeps the hosted LiveSdkSession alive in GUI mode', async () => {
  const fluidcast = failingStarts(new FluidcastStartFailed({ reason: 'session_build_failed' }));
  const { world, run } = makeWorld({
    fluidcast,
    agents: [
      {
        id: 10,
        harness: 'claude',
        interfaceMode: 'gui',
        activePtyProcessId: null,
        activePtyProcess: null,
      },
    ],
  });
  const result = await run(
    Effect.gen(function* () {
      const agents = yield* AgentSessionService;
      const opened = yield* agents.openGuiSession({ agentSessionId: 10 });
      const origin = yield* originOf(10);
      const error = yield* Effect.flip(
        agents.setInteractionMode({ agentSessionId: 10, mode: 'fluidcast', from: origin }),
      );
      const hosted = yield* (yield* ControllerRegistry).getHostedSdk(10);
      return { opened, error, hosted };
    }),
  );
  assert.ok(result.error instanceof FluidcastStartFailed);
  assert.equal(result.hosted?.status, 'live');
  assert.equal(result.hosted?.executionId, result.opened.executionId);
  assert.equal(world.rows.get(10)?.interfaceMode, 'gui');
});

test('terminal -> gui switches only that pane, persists harness default when persistDefault is true, and refuses unsupported harnesses before stopping PTY', async () => {
  // Unsupported harness (unknown double) fails with gui_unavailable before touching PTY.
  const unsupported = makeWorld({
    agents: [{ id: 10, harness: 'gemini' as unknown as AgentHarness }],
    controlPlane: allowUnknownHarnessControlPlaneLayer,
  });
  const unsupportedError = await unsupported.run(
    Effect.gen(function* () {
      const origin = yield* originOf(10);
      return yield* Effect.flip(
        AgentSessionService.use((agents) =>
          agents.setInteractionMode({
            agentSessionId: 10,
            mode: 'gui',
            from: origin,
            persistDefault: true,
          }),
        ),
      );
    }),
  );
  assert.ok(unsupportedError instanceof AgentSessionError);
  assert.equal(unsupportedError.code, 'gui_unavailable');
  assert.deepEqual(unsupported.world.log, []);
  assert.deepEqual(unsupported.world.persistedDefaults, []);

  // Supported harness (claude) with another pane (11) open: switches only 10 and persists default.
  const supported = makeWorld({
    agents: [
      { id: 10, harness: 'claude' },
      { id: 11, harness: 'claude' },
    ],
  });
  const switched = await supported.run(
    Effect.gen(function* () {
      const origin = yield* originOf(10);
      return yield* AgentSessionService.use((agents) =>
        agents.setInteractionMode({
          agentSessionId: 10,
          mode: 'gui',
          from: origin,
          persistDefault: true,
        }),
      );
    }),
  );
  assert.equal(switched.mode, 'gui');
  assert.equal(typeof switched.executionId, 'string');
  assert.equal(supported.world.rows.get(10)?.interfaceMode, 'gui');
  assert.equal(supported.world.rows.get(11)?.interfaceMode, 'terminal');
  assert.deepEqual(supported.world.persistedDefaults, [{ harness: 'claude', mode: 'gui' }]);
});

test('terminal -> gui failure after PTY stop keeps interface_mode terminal and does not persistDefault', async () => {
  const { world, run } = makeWorld({
    onSdkStart: () =>
      Effect.fail(
        new WorkerSetupError({ sessionId: 'claude-session', reason: 'SessionUnreadable' }),
      ),
  });
  const error = await run(
    Effect.gen(function* () {
      const origin = yield* originOf(10);
      return yield* Effect.flip(
        AgentSessionService.use((agents) =>
          agents.setInteractionMode({
            agentSessionId: 10,
            mode: 'gui',
            from: origin,
            persistDefault: true,
          }),
        ),
      );
    }),
  );
  assert.ok(error instanceof WorkerSetupError);
  assert.equal(world.rows.get(10)?.interfaceMode, 'terminal');
  assert.deepEqual(world.persistedDefaults, []);
  assert.deepEqual(switches(world.events), [null]);
});

test('requireGuiSession returns the live session in GUI mode and refuses with gui_mode_required while fluidcast or fluidcast_failed holds the agent', async () => {
  // 1. Live in GUI mode -> succeeds; after zero-restart gui -> fluidcast (SDK still live!) -> refused.
  const voiceWorld = makeWorld({
    agents: [
      {
        id: 10,
        harness: 'claude',
        interfaceMode: 'gui',
        activePtyProcessId: null,
        activePtyProcess: null,
      },
    ],
  });
  const voiceResult = await voiceWorld.run(
    Effect.gen(function* () {
      const agents = yield* AgentSessionService;
      const opened = yield* agents.openGuiSession({ agentSessionId: 10 });
      const inGui = yield* agents.requireGuiSession(10);
      const origin = yield* originOf(10);
      yield* agents.setInteractionMode({ agentSessionId: 10, mode: 'fluidcast', from: origin });
      const inFluidcast = yield* Effect.flip(agents.requireGuiSession(10));
      return { opened, inGui, inFluidcast };
    }),
  );
  assert.equal(voiceResult.inGui.executionId, voiceResult.opened.executionId);
  assert.ok(voiceResult.inFluidcast instanceof AgentSessionError);
  assert.equal(voiceResult.inFluidcast.code, 'gui_mode_required');

  // 2. fluidcast_failed after gui -> fluidcast attach failure -> also refused with gui_mode_required.
  const failedWorld = makeWorld({
    fluidcast: failingStarts(new FluidcastStartFailed({ reason: 'session_build_failed' })),
    agents: [
      {
        id: 10,
        harness: 'claude',
        interfaceMode: 'gui',
        activePtyProcessId: null,
        activePtyProcess: null,
      },
    ],
  });
  const failedErr = await failedWorld.run(
    Effect.gen(function* () {
      const agents = yield* AgentSessionService;
      yield* agents.openGuiSession({ agentSessionId: 10 });
      const origin = yield* originOf(10);
      yield* Effect.flip(
        agents.setInteractionMode({ agentSessionId: 10, mode: 'fluidcast', from: origin }),
      );
      return yield* Effect.flip(agents.requireGuiSession(10));
    }),
  );
  assert.ok(failedErr instanceof AgentSessionError);
  assert.equal(failedErr.code, 'gui_mode_required');
});

test('resetGuiSession closes the current SDK execution, records ConversationReset, and launches Fresh', async (t) => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-gui-reset-'));
  t.after(() => rmSync(dataRoot, { recursive: true, force: true }));
  const sessionDir = join(dataRoot, 'sessions', 'agent-sessions', '10');
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(
    join(sessionDir, 'harness.json'),
    JSON.stringify({ schemaVersion: 2, createdAt: '2026-01-01T00:00:00.000Z' }),
  );
  writeFileSync(
    join(sessionDir, 'sdk-events.jsonl'),
    [
      JSON.stringify({
        schemaVersion: 1,
        receivedAt: '2026-01-01T00:01:00.000Z',
        sdkExecutionId: 'exec-old',
        event: { _tag: 'SessionStarted', sessionId: 'native-old' },
      }),
      JSON.stringify({
        schemaVersion: 1,
        receivedAt: '2026-01-01T00:01:01.000Z',
        sdkExecutionId: 'exec-old',
        event: { _tag: 'Consumed', ids: ['p1'] },
      }),
    ].join('\n') + '\n',
  );

  const world = makeWorld({
    observationsRoot: dataRoot,
    agents: [
      {
        id: 10,
        harness: 'claude',
        interfaceMode: 'gui',
        activePtyProcessId: null,
        activePtyProcess: null,
      },
    ],
  });

  const result = await world.run(
    Effect.gen(function* () {
      const agents = yield* AgentSessionService;
      const opened = yield* agents.openGuiSession({ agentSessionId: 10 });
      // Stale controller identity is refused before any side effect.
      const stale = yield* Effect.flip(
        agents.resetGuiSession({ agentSessionId: 10, executionId: 'stale-exec' }),
      );
      const stillLive = yield* agents.requireGuiSession(10);
      const reset = yield* agents.resetGuiSession({
        agentSessionId: 10,
        executionId: opened.executionId,
      });
      // Switching to terminal right after reset (before any prompt) must launch Fresh, not resume native-old.
      const origin = yield* originOf(10);
      yield* agents.setInteractionMode({ agentSessionId: 10, mode: 'terminal', from: origin });
      return { opened, stale, stillLive, reset };
    }),
  );

  assert.ok(result.stale instanceof AgentSessionError);
  assert.equal(result.stale.code, 'interaction_changed');
  assert.equal(result.stillLive.executionId, result.opened.executionId);
  assert.notEqual(result.reset.executionId, result.opened.executionId);
  assert.ok(result.reset.generation > result.opened.generation);
  const sdkLines = readFileSync(join(sessionDir, 'sdk-events.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { event?: { _tag?: string } });
  assert.equal(sdkLines.at(-1)?.event?._tag, 'ConversationReset');
  assert.equal(world.world.sdkLaunches.length, 2);
  assert.equal(world.world.sdkLaunches[0]?.resume, 'native-old');
  assert.equal(world.world.sdkLaunches[1]?.resume, null);
  assert.equal(world.world.launches.length, 1);
  assert.equal(world.world.launches[0]?.resume, null);
});

test('resetGuiSession publishes controller ended on post-close failures and next open is Fresh when reset was recorded', async (t) => {
  // 1. Start failure after reset was recorded: publishes null switch and next open is Fresh.
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-gui-reset-start-fail-'));
  t.after(() => rmSync(dataRoot, { recursive: true, force: true }));
  const sessionDir = join(dataRoot, 'sessions', 'agent-sessions', '10');
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(
    join(sessionDir, 'harness.json'),
    JSON.stringify({ schemaVersion: 2, createdAt: '2026-01-01T00:00:00.000Z' }),
  );
  writeFileSync(
    join(sessionDir, 'sdk-events.jsonl'),
    [
      JSON.stringify({
        schemaVersion: 1,
        receivedAt: '2026-01-01T00:01:00.000Z',
        sdkExecutionId: 'exec-old',
        event: { _tag: 'SessionStarted', sessionId: 'native-old' },
      }),
      JSON.stringify({
        schemaVersion: 1,
        receivedAt: '2026-01-01T00:01:01.000Z',
        sdkExecutionId: 'exec-old',
        event: { _tag: 'Consumed', ids: ['p1'] },
      }),
    ].join('\n') + '\n',
  );

  let sdkStartCount = 0;
  const startFailWorld = makeWorld({
    observationsRoot: dataRoot,
    onSdkStart: () => {
      sdkStartCount += 1;
      return sdkStartCount === 2
        ? Effect.fail(new HarnessAdapterError('sdk_start_timeout', 'fresh start timed out'))
        : Effect.void;
    },
    agents: [
      {
        id: 10,
        harness: 'claude',
        interfaceMode: 'gui',
        activePtyProcessId: null,
        activePtyProcess: null,
      },
    ],
  });

  const startFailResult = await startFailWorld.run(
    Effect.gen(function* () {
      const agents = yield* AgentSessionService;
      const opened = yield* agents.openGuiSession({ agentSessionId: 10 });
      const err = yield* Effect.flip(
        agents.resetGuiSession({ agentSessionId: 10, executionId: opened.executionId }),
      );
      const reopened = yield* agents.openGuiSession({ agentSessionId: 10 });
      return { err, reopened };
    }),
  );
  assert.ok(startFailResult.err instanceof HarnessAdapterError);
  assert.ok(switches(startFailWorld.world.events).includes(null));
  assert.equal(startFailWorld.world.sdkLaunches.length, 3);
  assert.equal(startFailWorld.world.sdkLaunches[0]?.resume, 'native-old');
  assert.equal(startFailWorld.world.sdkLaunches[1]?.resume, null);
  assert.equal(startFailWorld.world.sdkLaunches[2]?.resume, null);
  assert.ok(startFailResult.reopened.executionId.length > 0);

  // 2. Reset-record write failure: fails with AgentConversationResetError and publishes controller ended.
  const recordFailWorld = makeWorld({
    failResetRecord: new AgentConversationResetError({
      agentSessionId: 10,
      message: 'disk full',
      cause: new Error('ENOSPC'),
    }),
    agents: [
      {
        id: 10,
        harness: 'claude',
        interfaceMode: 'gui',
        activePtyProcessId: null,
        activePtyProcess: null,
      },
    ],
  });
  const recordErr = await recordFailWorld.run(
    Effect.gen(function* () {
      const agents = yield* AgentSessionService;
      const opened = yield* agents.openGuiSession({ agentSessionId: 10 });
      return yield* Effect.flip(
        agents.resetGuiSession({ agentSessionId: 10, executionId: opened.executionId }),
      );
    }),
  );
  assert.ok(recordErr instanceof AgentConversationResetError);
  assert.equal(switches(recordFailWorld.world.events).at(-1), null);
});

test('resetGuiSession refuses with gui_mode_required when the session is in terminal or voice mode', async () => {
  const terminalWorld = makeWorld({
    agents: [
      {
        id: 10,
        harness: 'claude',
        interfaceMode: 'terminal',
        activePtyProcessId: null,
        activePtyProcess: null,
      },
    ],
  });
  const terminalErr = await terminalWorld.run(
    Effect.gen(function* () {
      const agents = yield* AgentSessionService;
      return yield* Effect.flip(agents.resetGuiSession({ agentSessionId: 10, executionId: null }));
    }),
  );
  assert.ok(terminalErr instanceof AgentSessionError);
  assert.equal(terminalErr.code, 'gui_mode_required');

  const voiceWorld = makeWorld({
    agents: [
      {
        id: 10,
        harness: 'claude',
        interfaceMode: 'gui',
        activePtyProcessId: null,
        activePtyProcess: null,
      },
    ],
  });
  const voiceErr = await voiceWorld.run(
    Effect.gen(function* () {
      const agents = yield* AgentSessionService;
      const opened = yield* agents.openGuiSession({ agentSessionId: 10 });
      const origin = yield* originOf(10);
      yield* agents.setInteractionMode({ agentSessionId: 10, mode: 'fluidcast', from: origin });
      return yield* Effect.flip(
        agents.resetGuiSession({ agentSessionId: 10, executionId: opened.executionId }),
      );
    }),
  );
  assert.ok(voiceErr instanceof AgentSessionError);
  assert.equal(voiceErr.code, 'gui_mode_required');
});
