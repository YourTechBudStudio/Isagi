import { eq } from 'drizzle-orm';
import { Effect, Layer, Logger, References, Stream } from 'effect';

import { ProcessTokens } from '../../access/index.js';
import { BrowserService } from '../../browser/index.js';
import {
  makeFakeFluidcastSessions,
  type FakeFluidcastSessions,
} from '../../controllers/fluidcast/testing.js';
import { ControllerRegistry } from '../../controllers/registry/index.js';
import { TerminalController } from '../../controllers/terminal/index.js';
import { EditorContextService } from '../../editor/index.js';
import {
  AgentObservations,
  AgentSessionArtifacts,
  HarnessLaunchers,
} from '../../harnesses/index.js';
import {
  AgentObservationsWithInternalsLayerNoDeps,
  AllowAllHarnessControlPlaneLayer,
  makeFakeLiveSdkSession,
  resumedIdForTest,
} from '../../harnesses/testing.js';
import { InternalEvents } from '../../platform/events/index.js';
import { EntityLock } from '../../platform/locks/index.js';
import { DataDirectory, RuntimeDatabase } from '../../platform/persistence/index.js';
import { makeTestDataDirectory } from '../../platform/persistence/testing.js';
import {
  LaunchEnvironment,
  PtyService,
  type LaunchPtyProcessInput,
} from '../../pty-processes/index.js';
import { ptyProcesses } from '../../pty-processes/tables.js';
import { fakeTerminateMany } from '../../pty-processes/testing.js';
import { RuntimeConfig, type RuntimeConfigShape } from '../../runtime-config/index.js';
import { defaultRuntimeConfig } from '../../runtime-config/testing.js';
import { HarnessObservationTargetsLayerNoDeps } from '../agent-sessions/observation-targets.js';
import { AgentSessionRepository } from '../agent-sessions/repository.js';
import { AgentSessionService } from '../agent-sessions/service.js';
import { EnvironmentDeletionParticipant, SurfaceService } from '../index.js';
import { SessionLifecycle } from '../sessions/lifecycle.js';
import { restorePaneBoundSessions } from '../sessions/restore.js';
import { SurfaceRepository } from '../surfaces/repository.js';
import { TerminalSessionRepository } from '../terminal-sessions/repository.js';
import { TerminalSessionService } from '../terminal-sessions/service.js';

/**
 * The real session world — one database, real repositories, real agent and
 * terminal services — with the two boundaries that reach outside the process
 * faked: the PTY backend and the harness adapter.
 *
 * This module exists so the restore test and the folder-continuity test share
 * *the* composition rather than each maintaining its own copy. A second graph
 * would let the thing under test drift from the thing that ships. Doubles that
 * belong to a single suite (binding fakes, dying service stubs used to isolate
 * `paneBoundRestoreLayer` itself) deliberately stay local to that suite.
 */

/**
 * The startup restore `SurfaceService.restorePaneBoundSessions` runs, over the session services in
 * context, so a suite can drive it without building the surface service around it.
 */
export const paneBoundRestoreLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const repository = yield* SurfaceRepository;
    const agentSessions = yield* AgentSessionService;
    const terminalSessions = yield* TerminalSessionService;
    yield* restorePaneBoundSessions({ repository, agentSessions, terminalSessions }).pipe(
      withStartupLogCapture,
    );
  }),
);

/** What the recording launchers saw when a terminal launch envelope was built. */
export interface HarnessLaunchRecord {
  readonly agentSessionId: number;
  /** The native session the plan resumed, or null for a fresh launch. */
  readonly latest: string | null;
  readonly cwd: string;
  readonly args: readonly string[];
}

export interface SessionWorldOptions {
  /** Every `PtyService.launch` input, in call order. */
  readonly ptyLaunches: LaunchPtyProcessInput[];
  /** Every harness launch envelope built, in call order. */
  readonly harnessLaunches: HarnessLaunchRecord[];
  /**
   * Pins the identifier for each fake PTY process row.
   *
   * Omit it and the database assigns one, which is what a test spanning several
   * scopes needs: a per-instance counter restarts with every scope, so a second
   * scope over the same data directory would re-issue identifiers the first one
   * already used and every insert would collide. Supply it only to assert a
   * specific identifier.
   */
  readonly allocatePtyProcessId?: ((input: LaunchPtyProcessInput) => number) | undefined;
  /** The Fluidcast sessions behind the agents' interaction; disabled by default. */
  readonly fluidcast?: FakeFluidcastSessions | undefined;
  /** Every agent session id a resume plan was asked for, in call order. */
  readonly resumePlans?: number[] | undefined;
  /** Optional RuntimeConfig override (defaults to `defaultRuntimeConfig()`). */
  readonly runtimeConfig?: RuntimeConfigShape | undefined;
  /** Optional custom SDK session factory for GUI restore/launch tests. */
  readonly sdkSession?:
    | ((
        input: Parameters<HarnessLaunchers['Service']['sdkSession']>[0],
      ) => ReturnType<HarnessLaunchers['Service']['sdkSession']>)
    | undefined;
}

/**
 * The layer values behind the session world, returned individually rather than
 * merged.
 *
 * Callers compose the subset they need, and because Effect memoizes a layer by
 * reference, reusing these values yields one database connection, one lock, and
 * one event bus across everything built from them. Re-piping the constructors
 * instead would silently hand different services different databases.
 */
export function sessionWorldLayers(dataRoot: string, options: SessionWorldOptions) {
  const directory = Layer.succeed(DataDirectory, makeTestDataDirectory(dataRoot));
  const database = RuntimeDatabase.layer.pipe(Layer.provide(directory));
  const artifacts = AgentSessionArtifacts.layer.pipe(Layer.provide(directory));
  const events = InternalEvents.layer;
  const entityLock = EntityLock.layer;
  const sessionLifecycle = SessionLifecycle.layerNoDeps.pipe(Layer.provide(entityLock));

  const pty = Layer.effect(
    PtyService,
    Effect.map(RuntimeDatabase, (db) => recordingPtyService(db, options)),
  ).pipe(Layer.provide(database));

  const launchers = Layer.succeed(
    HarnessLaunchers,
    recordingLaunchers(options.harnessLaunches, options.sdkSession),
  );
  const config = options.runtimeConfig ?? defaultRuntimeConfig;
  const runtimeConfig = Layer.succeed(RuntimeConfig, {
    get: Effect.succeed(config),
    patchConfig: () => Effect.die('patchConfig is not used'),
    updateHarnessInterface: () => Effect.succeed(config),
    updateClientSettings: () => Effect.succeed(config),
  });
  const launchEnvironment = Layer.succeed(LaunchEnvironment, {
    userEnvironment: process.env,
    forProcess: () => Effect.succeed(process.env),
  });

  // Off unless a test asks: restore and creation never switch an agent's controller.
  const fluidcast = (options.fluidcast ?? makeFakeFluidcastSessions({ availability: 'disabled' }))
    .layer;
  const registry = ControllerRegistry.layerNoDeps.pipe(
    Layer.provide(launchers),
    Layer.provide(launchEnvironment),
    Layer.provide(ProcessTokens.layer),
    Layer.provide(events),
  );
  const terminalController = TerminalController.layerNoDeps.pipe(
    Layer.provide(pty),
    Layer.provide(launchers),
  );

  // Real observation over the real records, so a launch asks the real resume plan.
  const realObservations = AgentObservationsWithInternalsLayerNoDeps.pipe(
    Layer.provide(
      HarnessObservationTargetsLayerNoDeps.pipe(Layer.provide(database), Layer.provide(registry)),
    ),
    Layer.provide(artifacts),
    Layer.provide(events),
    Layer.provide(pty),
  );
  // The real service, with each resume plan it is asked for recorded.
  const observations = Layer.effect(
    AgentObservations,
    Effect.map(AgentObservations, (service) =>
      AgentObservations.of({
        ...service,
        resumePlan: (session) =>
          Effect.sync(() => options.resumePlans?.push(session.id)).pipe(
            Effect.andThen(service.resumePlan(session)),
          ),
      }),
    ),
  ).pipe(Layer.provide(realObservations));

  const surfaceRepository = SurfaceRepository.layerNoDeps.pipe(
    Layer.provide(database),
    Layer.provide(observations),
  );
  const agentRepository = AgentSessionRepository.layerNoDeps.pipe(
    Layer.provide(database),
    Layer.provide(artifacts),
    Layer.provide(observations),
  );
  const terminalRepository = TerminalSessionRepository.layer.pipe(Layer.provide(database));

  const agentService = AgentSessionService.layerNoDeps.pipe(
    Layer.provide(AllowAllHarnessControlPlaneLayer),
    Layer.provide(launchEnvironment),
    Layer.provide(launchers),
    Layer.provide(observations),
    Layer.provide(registry),
    Layer.provide(fluidcast),
    Layer.provide(agentRepository),
    Layer.provide(pty),
    Layer.provide(terminalController),
    Layer.provide(runtimeConfig),
    Layer.provide(sessionLifecycle),
    Layer.provide(events),
  );

  const terminalService = TerminalSessionService.layerNoDeps.pipe(
    Layer.provide(terminalRepository),
    Layer.provide(pty),
    Layer.provide(sessionLifecycle),
    Layer.provide(events),
  );

  return {
    directory,
    database,
    artifacts,
    events,
    entityLock,
    sessionLifecycle,
    surfaceRepository,
    agentService,
    registry,
    fluidcast,
    launchers,
    observations,
    terminalService,
    pty,
  } as const;
}

/** Database and artifacts only, for seeding or reading rows outside a service. */
export function sessionDataLayer(dataRoot: string) {
  const directory = Layer.succeed(DataDirectory, makeTestDataDirectory(dataRoot));
  const database = RuntimeDatabase.layer.pipe(Layer.provide(directory));
  const artifacts = AgentSessionArtifacts.layer.pipe(Layer.provide(directory));
  return Layer.mergeAll(database, artifacts);
}

/** Startup restore over the real session world. */
export function realRestoreLayer(dataRoot: string, options: SessionWorldOptions) {
  const world = sessionWorldLayers(dataRoot, options);
  return paneBoundRestoreLayer.pipe(
    Layer.provide(world.surfaceRepository),
    Layer.provide(world.agentService),
    Layer.provide(world.terminalService),
  );
}

/**
 * The real session world plus the real `SurfaceService`, so a test can create
 * surfaces, panes, and pane-bound sessions through their owning APIs.
 *
 * That matters beyond tidiness: `createPaneSession` resolves a session's `cwd`
 * from `findWorktreePath(worktreeId)`, so creating through this layer is what
 * makes the worktree path genuinely propagate into the session rows. Seeding
 * those rows by hand would write the path the test already believed and prove
 * nothing about propagation.
 *
 * The editor service dies rather than being wired: `SurfaceService.layerNoDeps` requires
 * it for `openEditor`, which no caller of this layer uses, and a real editor
 * would drag provisioning, port probing, and a socket directory into a session
 * test. A death names the mistake if that assumption ever stops holding.
 */
export function realSessionCreationLayer(dataRoot: string, options: SessionWorldOptions) {
  return sessionCreationLayerFor(sessionWorldLayers(dataRoot, options));
}

/**
 * `realSessionCreationLayer` over a session world the caller already holds, so other layers built
 * from the same world values (a workspace sharing its database and agent service) are one graph.
 */
export function sessionCreationLayerFor(world: ReturnType<typeof sessionWorldLayers>) {
  const surfaceService = SurfaceService.layerNoDeps.pipe(
    Layer.provide(EnvironmentDeletionParticipant.none),
    Layer.provide(world.surfaceRepository),
    Layer.provide(world.agentService),
    Layer.provide(world.terminalService),
    Layer.provide(world.pty),
    Layer.provide(world.sessionLifecycle),
    Layer.provide(world.events),
    Layer.provide(Layer.succeed(EditorContextService, dyingEditorContextService)),
    Layer.provide(Layer.succeed(BrowserService, dyingBrowserService)),
    Layer.provide(world.entityLock),
    Layer.provide(world.registry),
    Layer.provide(world.fluidcast),
  );
  return Layer.mergeAll(
    world.database,
    world.artifacts,
    world.surfaceRepository,
    world.agentService,
    world.registry,
    world.fluidcast,
    world.terminalService,
    surfaceService,
  );
}

/**
 * A PTY backend that records every launch and persists a matching process row,
 * so `activePtyProcessId` points at a row that genuinely exists.
 *
 * It starts no operating-system process. Nothing observed through it supports a
 * claim about a real PID, a real shell, or a real harness.
 */
const dyingBrowserService: BrowserService['Service'] = {
  factsForSessions: () => Effect.succeed([]),
  insertInTransaction: () => {
    throw new Error('BrowserService is not wired in sessionCreationLayerFor');
  },
  validateUserUrl: () => Effect.die('BrowserService is not wired in sessionCreationLayerFor'),
  attachViewer: () => Effect.die('BrowserService is not wired in sessionCreationLayerFor'),
  createEphemeral: () => Effect.die('BrowserService is not wired in sessionCreationLayerFor'),
  createArtifactPreview: () => Effect.die('BrowserService is not wired in sessionCreationLayerFor'),
  findSidebarPreview: () => Effect.die('BrowserService is not wired in sessionCreationLayerFor'),
  closeEphemeral: () => Effect.die('BrowserService is not wired in sessionCreationLayerFor'),
  rebindEphemeralToDurable: () =>
    Effect.die('BrowserService is not wired in sessionCreationLayerFor'),
  initializeControl: () => Effect.die('BrowserService is not wired in sessionCreationLayerFor'),
  ensureLiveTarget: () => Effect.die('BrowserService is not wired in sessionCreationLayerFor'),
  controlStateForSession: () =>
    Effect.die('BrowserService is not wired in sessionCreationLayerFor'),
  cdpEndpointForSession: () => Effect.die('BrowserService is not wired in sessionCreationLayerFor'),
  takeControl: () => Effect.die('BrowserService is not wired in sessionCreationLayerFor'),
  releaseControl: () => Effect.die('BrowserService is not wired in sessionCreationLayerFor'),
  requestControl: () => Effect.die('BrowserService is not wired in sessionCreationLayerFor'),
  respondControlRequest: () => Effect.die('BrowserService is not wired in sessionCreationLayerFor'),
  acquireAgentCdpLease: () => Effect.die('BrowserService is not wired in sessionCreationLayerFor'),
  navigate: () => Effect.die('BrowserService is not wired in sessionCreationLayerFor'),
  goBack: () => Effect.die('BrowserService is not wired in sessionCreationLayerFor'),
  goForward: () => Effect.die('BrowserService is not wired in sessionCreationLayerFor'),
  reload: () => Effect.die('BrowserService is not wired in sessionCreationLayerFor'),
  restartTarget: () => Effect.die('BrowserService is not wired in sessionCreationLayerFor'),
  setDevicePreset: () => Effect.die('BrowserService is not wired in sessionCreationLayerFor'),
  uploadFiles: () => Effect.die('BrowserService is not wired in sessionCreationLayerFor'),
  openDownload: () => Effect.die('BrowserService is not wired in sessionCreationLayerFor'),
  popupEvents: Stream.empty,
  announcePopupOpened: () => Effect.void,
  resolveDevToolsTarget: () => Effect.die('BrowserService is not wired in sessionCreationLayerFor'),
  onDevToolsAttach: () => Effect.die('BrowserService is not wired in sessionCreationLayerFor'),
  onDevToolsDetach: () => Effect.die('BrowserService is not wired in sessionCreationLayerFor'),
  closeTargetsForSessions: () => Effect.void,
  deleteSessionsInTransaction: () => Effect.void,
  deleteWorktreeSessionsInTransaction: () => Effect.void,
  deleteProjectSessionsInTransaction: () => Effect.void,
};

export function recordingPtyService(
  database: RuntimeDatabase['Service'],
  options: SessionWorldOptions,
): PtyService['Service'] {
  const allocate = options.allocatePtyProcessId;
  return {
    allocateLaunch: () => Effect.die('pty allocateLaunch is not used'),
    readLogTail: () => Effect.die('readLogTail is not used'),
    launch: (input) =>
      Effect.gen(function* () {
        options.ptyLaunches.push(input);
        const now = new Date().toISOString();
        const ptyProcessId = yield* database.use('test_insert_launched_pty_process', (db) => {
          const inserted = db
            .insert(ptyProcesses)
            .values({
              ...(allocate ? { id: allocate(input) } : {}),
              backend: 'node_pty',
              backendRefJson: JSON.stringify({ schemaVersion: 1, backend: 'node_pty', pid: null }),
              command: input.command,
              argsJson: JSON.stringify(input.args),
              cwd: input.cwd,
              status: 'running',
              statusReason: null,
              exitCode: null,
              signal: null,
              logMode: 'none',
              logPath: null,
              createdAt: now,
              updatedAt: now,
              exitedAt: null,
              lastSeenAt: now,
            })
            .returning({ id: ptyProcesses.id })
            .get();
          // The backend reference names the row, so it can only be written once
          // the row has an identifier.
          db.update(ptyProcesses)
            .set({
              backendRefJson: JSON.stringify({
                schemaVersion: 1,
                backend: 'node_pty',
                ptyProcessId: inserted.id,
                pid: null,
              }),
            })
            .where(eq(ptyProcesses.id, inserted.id))
            .run();
          return inserted.id;
        });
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
    terminate: () => Effect.succeed('terminated_live' as const),
    escalateTermination: () => Effect.succeed(false),
    escalateAllTerminations: Effect.void,
    terminateMany: fakeTerminateMany(() => Effect.succeed('terminated_live' as const)),
    findProcess: () => Effect.die('findProcess is not used'),
    pin: () => Effect.void,
    unpin: () => Effect.void,
    cleanupProcess: () => Effect.die('pty cleanupProcess is not used'),
    isPinned: () => Effect.succeed(false),
    programStatusSnapshot: () => Effect.succeed(null),
  } satisfies PtyService['Service'];
}

/**
 * Launchers that record the resume plan each terminal launch was given and echo it into the arguments, so a test
 * can assert that a recorded identity reached both the plan and the resulting launch specification.
 */
export function recordingLaunchers(
  launches: HarnessLaunchRecord[],
  sdkSession?: SessionWorldOptions['sdkSession'],
): HarnessLaunchers['Service'] {
  return {
    terminal: (input) =>
      Effect.sync(() => {
        const latest = resumedIdForTest(input.resume);
        const args = latest ? ['--session', latest] : [];
        launches.push({ agentSessionId: input.session.id, latest, cwd: input.session.cwd, args });
        return { command: 'pi', args, cwd: input.session.cwd };
      }),
    headless: () => Effect.die('headless launch is not used'),
    sdkSession: (input) =>
      sdkSession
        ? sdkSession(input)
        : makeFakeLiveSdkSession({
            executionId: input.executionId,
            harness: input.session.harness,
          }).pipe(Effect.map((fake) => fake.session)),
    readHarnessQuota: () => Effect.die('readHarnessQuota is not used'),
    listResumableSessions: () => Effect.die('listResumableSessions is not used'),
    prepareResume: () => Effect.die('prepareResume is not used'),
  } satisfies HarnessLaunchers['Service'];
}

const dyingEditorContextService: EditorContextService['Service'] = {
  requireAvailable: Effect.die('editor requireAvailable is not used by session tests'),
  findForWorktree: () => Effect.die('editor findForWorktree is not used by session tests'),
  createForWorktree: () => Effect.die('editor createForWorktree is not used by session tests'),
  ensureRuntime: () => Effect.die('editor ensureRuntime is not used by session tests'),
  releaseIncarnation: () => Effect.die('editor releaseIncarnation is not used by session tests'),
  readinessFor: () => Effect.die('editor readinessFor is not used by session tests'),
  proxyTarget: () => Effect.die('editor proxyTarget is not used by session tests'),
  diagnostics: () => Effect.die('editor diagnostics is not used by session tests'),
};

/**
 * What startup restore reported, by level. Each entry is `[message, data]`, where `data` is the log line's annotations
 * without the `component` annotation every restore line carries.
 */
export interface StartupLogs {
  readonly info: unknown[][];
  readonly warn: unknown[][];
}

let startupLogSink: StartupLogs | undefined;

const startupLogCaptureLayer = (sink: StartupLogs) =>
  Logger.layer([
    Logger.make(({ logLevel, message, fiber }) => {
      const { component: _component, ...data } = fiber.getRef(References.CurrentLogAnnotations);
      const text = (Array.isArray(message) ? message : [message]).map(String).join(' ');
      if (logLevel === 'Info') sink.info.push([text, data]);
      if (logLevel === 'Warn') sink.warn.push([text, data]);
    }),
  ]);

/** Routes the restore's log lines to the active `captureStartupLogs` call, if there is one. */
function withStartupLogCapture<A, E, R>(effect: Effect.Effect<A, E, R>) {
  return Effect.suspend(() =>
    startupLogSink ? effect.pipe(Effect.provide(startupLogCaptureLayer(startupLogSink))) : effect,
  );
}

/**
 * Startup restore reports through the Effect logger; these tests read what it reported. Captures the lines logged by
 * every `paneBoundRestoreLayer` (and so `realRestoreLayer`) built while `run` is pending. Captured lines are not
 * printed.
 */
export async function captureStartupLogs(run: () => Promise<void>): Promise<StartupLogs> {
  const captured: StartupLogs = { info: [], warn: [] };
  startupLogSink = captured;
  try {
    await run();
    return captured;
  } finally {
    startupLogSink = undefined;
  }
}
