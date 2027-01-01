import { mkdirSync } from 'node:fs';

import { eq } from 'drizzle-orm';
import { Effect, Layer } from 'effect';

import { ProcessTokens } from '../access/index.js';
import { BrowserRepository, BrowserService, BrowserUnavailable } from '../browser/index.js';
import {
  BrowserTargetDriver,
  stubBrowserDownloadsStoreLayer,
  stubHeldPopupOverrides,
} from '../browser/testing.js';
import {
  makeFakeFluidcastSessions,
  type FakeFluidcastSessions,
} from '../controllers/fluidcast/testing.js';
import { ControllerRegistry } from '../controllers/registry/index.js';
import { EditorContextService } from '../editor/index.js';
import {
  EditorContextRepository,
  UnavailableToolProvisioningLayer,
  editorContextServiceLayer,
  editorSharedStateTestLayer,
  readyToolProvisioningLayer,
  testInstallation,
  testSessionSocketDirectory,
} from '../editor/testing.js';
import { AgentSessionArtifacts } from '../harnesses/index.js';
import {
  AgentObservationsWithInternalsLayerNoDeps,
  harnessLaunchersTestLayer,
  programStatusOnlyPtyService,
} from '../harnesses/testing.js';
import { InternalEvents } from '../platform/events/index.js';
import { EntityLock } from '../platform/locks/index.js';
import { DataDirectory, RuntimeDatabase } from '../platform/persistence/index.js';
import { makeTestDataDirectory } from '../platform/persistence/testing.js';
import { ProjectRepository } from '../projects/index.js';
import { LaunchEnvironment, PtyForegroundState, PtyService } from '../pty-processes/index.js';
import { ptyProcesses } from '../pty-processes/tables.js';
import { fakeTerminateMany } from '../pty-processes/testing.js';
import { AgentSessionAttentionProjection } from './agent-sessions/attention.js';
import { HarnessObservationTargetsLayerNoDeps } from './agent-sessions/observation-targets.js';
import { AgentSessionService } from './agent-sessions/service.js';
import { EnvironmentDeletionParticipant } from './deletion-participant.js';
import { SurfaceService } from './index.js';
import { SessionLifecycle } from './sessions/lifecycle.js';
import type { AgentSessionRow } from './sessions/types.js';
import { SurfaceRepository } from './surfaces/repository.js';
import { agentSessions, surfacePanes, terminalSessions, worktreeSurfaces } from './tables.js';
import { TerminalSessionRepository } from './terminal-sessions/repository.js';
import { TerminalSessionService } from './terminal-sessions/service.js';

/** The durable session inventory over a real database, for other modules' live fixtures. */
export { listDurableSessionInventory } from './sessions/inventory.js';

export function insertWorktree(rootPath: string) {
  return Effect.gen(function* () {
    const projectRepository = yield* ProjectRepository;
    const { id: projectId } = yield* projectRepository.createProject({
      name: 'isagi',
      rootPath,
      kind: 'git',
    });
    yield* projectRepository.reconcileProjectWorktrees({
      projectId,
      discovered: [{ path: rootPath, branch: 'main', head: 'abcdef0' }],
    });
    const worktrees = yield* projectRepository.listWorktrees;
    const worktree = worktrees.find((candidate) => candidate.projectId === projectId);
    if (!worktree) {
      return yield* Effect.die('Expected test worktree to be inserted.');
    }
    return worktree.id;
  });
}

export function replaceSurfaceLayoutWithSingleDeletedPane(surfaceId: number, paneId: number) {
  return Effect.gen(function* () {
    const database = yield* RuntimeDatabase;
    return yield* database.use('test_replace_surface_layout_with_single_deleted_pane', (db) => {
      db.update(worktreeSurfaces)
        .set({
          layoutJson: JSON.stringify({
            kind: 'leaf',
            nodeId: `pane-${paneId}`,
            paneId,
            collapsed: false,
          }),
          updatedAt: new Date().toISOString(),
        })
        .where(eq(worktreeSurfaces.id, surfaceId))
        .run();
    });
  });
}

export function addPaneToSurface(surfaceId: number) {
  return Effect.gen(function* () {
    const database = yield* RuntimeDatabase;
    return yield* database.use('test_add_surface_pane', (db) => {
      const now = new Date().toISOString();
      const pane = db
        .insert(surfacePanes)
        .values({
          surfaceId,
          title: 'Second pane',
          sortOrder: 1,
          createdAt: now,
          updatedAt: now,
        })
        .returning({ id: surfacePanes.id })
        .get();
      const surface = db
        .select({ layoutJson: worktreeSurfaces.layoutJson })
        .from(worktreeSurfaces)
        .where(eq(worktreeSurfaces.id, surfaceId))
        .get();
      if (!surface) {
        throw new Error(`Missing test surface ${surfaceId}.`);
      }
      const existingLayout = JSON.parse(surface.layoutJson);
      db.update(worktreeSurfaces)
        .set({
          layoutJson: JSON.stringify({
            kind: 'split',
            nodeId: `split-${surfaceId}`,
            axis: 'row',
            sizing: 'manual',
            children: [
              existingLayout,
              {
                kind: 'leaf',
                nodeId: `pane-${pane.id}`,
                paneId: pane.id,
                collapsed: false,
              },
            ],
            weights: [0.4, 0.6],
          }),
          updatedAt: now,
        })
        .where(eq(worktreeSurfaces.id, surfaceId))
        .run();
      return pane.id;
    });
  });
}

export function insertAgentSessionForWorktree(input: {
  readonly worktreeId: number;
  readonly paneId: number;
  readonly harness?: AgentSessionRow['harness'] | undefined;
}) {
  return Effect.gen(function* () {
    const database = yield* RuntimeDatabase;
    const artifacts = yield* AgentSessionArtifacts;
    const sessionId = yield* database.use('test_insert_agent_session_for_pane', (db) => {
      const now = new Date().toISOString();
      const session = db
        .insert(agentSessions)
        .values({
          worktreeId: input.worktreeId,
          harness: input.harness ?? 'pi',
          cwd: '/repo/isagi',
          activePtyProcessId: null,
          createdAt: now,
          updatedAt: now,
          lastSeenAt: null,
        })
        .returning({ id: agentSessions.id })
        .get();
      db.update(surfacePanes)
        .set({ sessionKind: 'agent_session', sessionId: session.id, updatedAt: now })
        .where(eq(surfacePanes.id, input.paneId))
        .run();
      return session.id;
    });
    yield* artifacts.initializeMarker(sessionId);
    return sessionId;
  });
}

export function insertPtyProcess(input: {
  readonly paneId: number;
  readonly worktreeId: number;
  readonly logPath: string | null;
  readonly status: 'starting' | 'running' | 'exited' | 'failed' | 'killed';
}) {
  return Effect.gen(function* () {
    const database = yield* RuntimeDatabase;
    return yield* database.use('test_insert_pty_process_terminal_session', (db) => {
      const now = new Date().toISOString();
      const process = db
        .insert(ptyProcesses)
        .values({
          backend: 'node_pty',
          backendRefJson: JSON.stringify({
            schemaVersion: 1,
            backend: 'node_pty',
            ptyProcessId: 0,
            pid: null,
          }),
          command: 'bash',
          argsJson: JSON.stringify([]),
          cwd: '/repo/isagi',
          status: input.status,
          statusReason: null,
          exitCode: input.status === 'exited' ? 0 : null,
          signal: null,
          logMode: input.logPath ? 'backend_file' : 'none',
          logPath: input.logPath,
          createdAt: now,
          updatedAt: now,
          exitedAt:
            input.status === 'exited' || input.status === 'failed' || input.status === 'killed'
              ? now
              : null,
          lastSeenAt: null,
        })
        .returning({ id: ptyProcesses.id })
        .get();
      db.update(ptyProcesses)
        .set({
          backendRefJson: JSON.stringify({
            schemaVersion: 1,
            backend: 'node_pty',
            ptyProcessId: process.id,
            pid: null,
          }),
        })
        .where(eq(ptyProcesses.id, process.id))
        .run();
      const session = db
        .insert(terminalSessions)
        .values({
          worktreeId: input.worktreeId,
          cwd: '/repo/isagi',
          shellCommand: 'bash',
          shellArgsJson: JSON.stringify([]),
          activePtyProcessId: process.id,
          createdAt: now,
          updatedAt: now,
        })
        .returning({ id: terminalSessions.id })
        .get();
      db.update(surfacePanes)
        .set({ sessionKind: 'terminal_session', sessionId: session.id, updatedAt: now })
        .where(eq(surfacePanes.id, input.paneId))
        .run();
      return { terminalSessionId: session.id, ptyProcessId: process.id };
    });
  });
}

export function testLayer(
  dataRoot: string,
  options: {
    readonly agentService?: Partial<AgentSessionService['Service']> | undefined;
    readonly terminalService?: Partial<TerminalSessionService['Service']> | undefined;
    readonly ptyService?: Partial<PtyService['Service']> | undefined;
    /**
     * Whether Code Server is provisioned. `ready` by default so placement tests
     * exercise the operation rather than its Class C guard; `unavailable` is for
     * the tests that assert the refusal and its absence of residue.
     */
    readonly toolProvisioning?: 'ready' | 'unavailable' | undefined;
    /**
     * Wrap the real editor service. Concurrency tests use this to insert a
     * suspension into the window the per-worktree lock exists to protect:
     * SQLite is synchronous here, so two forked opens would otherwise never
     * interleave and the assertion would hold with or without the lock.
     */
    readonly decorateEditorService?:
      | ((inner: EditorContextService['Service']) => EditorContextService['Service'])
      | undefined;
    /**
     * Use the *real* terminal session service over this harness's database,
     * wrapped. Race tests use it to suspend startup between creating a session
     * and binding it, and then read the durable row that really resulted.
     * Replaces `terminalService`.
     */
    readonly decorateTerminalService?:
      | ((inner: TerminalSessionService['Service']) => TerminalSessionService['Service'])
      | undefined;
    /**
     * Wrap the real surfaces repository. Race tests use it to hand the service
     * a stale read, standing in for a change that lands between the service's
     * read and its transaction — a window synchronous SQLite never opens here.
     */
    readonly decorateSurfaceRepository?:
      | ((inner: SurfaceRepository['Service']) => SurfaceRepository['Service'])
      | undefined;
    /** The Fluidcast sessions behind the agents' interaction; disabled by default. */
    readonly fluidcast?: FakeFluidcastSessions | undefined;
    /**
     * What ends other modules' work when a surface is deleted. None by default; a test of that
     * behavior hands over the real implementation built over this harness's database.
     */
    readonly deletionParticipant?:
      | Layer.Layer<EnvironmentDeletionParticipant, never, RuntimeDatabase | InternalEvents>
      | undefined;
    /**
     * The internal event bus, when the test shares it with another harness (the workflow engine's)
     * so that harness sees what these surfaces publish. A fresh bus by default.
     */
    readonly internalEvents?: InternalEvents['Service'] | undefined;
  } = {},
) {
  mkdirSync(testSessionSocketDirectory(dataRoot), { recursive: true });
  const dataDirectory = makeTestDataDirectory(dataRoot);

  const dataDirectoryLayer = Layer.succeed(DataDirectory, dataDirectory);
  const internalEventsLayer = options.internalEvents
    ? Layer.succeed(InternalEvents, options.internalEvents)
    : InternalEvents.layer;
  const agentSessionArtifacts = AgentSessionArtifacts.layer.pipe(Layer.provide(dataDirectoryLayer));
  const database = RuntimeDatabase.layer.pipe(Layer.provide(dataDirectoryLayer));
  const fluidcast = (options.fluidcast ?? makeFakeFluidcastSessions({ availability: 'disabled' }))
    .layer;
  const launchEnvironment = Layer.succeed(LaunchEnvironment, {
    userEnvironment: process.env,
    forProcess: () => Effect.succeed(process.env),
  });
  const registry = ControllerRegistry.layerNoDeps.pipe(
    Layer.provide(harnessLaunchersTestLayer(dataRoot, internalEventsLayer)),
    Layer.provide(launchEnvironment),
    Layer.provide(ProcessTokens.layer),
    Layer.provide(internalEventsLayer),
  );
  // Observation over the real records; the PTY double reports no program-status capture.
  const observations = AgentObservationsWithInternalsLayerNoDeps.pipe(
    Layer.provide(Layer.succeed(PtyService, programStatusOnlyPtyService())),
    Layer.provide(
      HarnessObservationTargetsLayerNoDeps.pipe(Layer.provide(database), Layer.provide(registry)),
    ),
    Layer.provide(agentSessionArtifacts),
    Layer.provide(internalEventsLayer),
  );
  const attentionProjection = AgentSessionAttentionProjection.layerNoDeps.pipe(
    Layer.provide(database),
    Layer.provide(PtyForegroundState.layer),
    Layer.provide(observations),
    Layer.provide(registry),
    Layer.provide(fluidcast),
  );
  const projectRepository = ProjectRepository.layer.pipe(Layer.provide(database));
  const agentService = Layer.effect(
    AgentSessionService,
    Effect.map(RuntimeDatabase, (db) =>
      recordingAgentSessions(db, fakeAgentSessionService(options.agentService)),
    ),
  ).pipe(Layer.provide(database));
  const ptyService = Layer.succeed(PtyService, fakePtyService(options.ptyService));
  const baseSurfaceRepository = SurfaceRepository.layerNoDeps.pipe(
    Layer.provide(database),
    Layer.provide(observations),
    Layer.provide(attentionProjection),
  );
  const decorateRepository = options.decorateSurfaceRepository;
  const surfaceRepository = decorateRepository
    ? Layer.effect(SurfaceRepository, Effect.map(SurfaceRepository, decorateRepository)).pipe(
        Layer.provide(baseSurfaceRepository),
      )
    : baseSurfaceRepository;
  // One lock value, shared by session lifecycle, the editor service, and the
  // placement path, exactly as the self-wired layers share `EntityLock.layer`. Two would make the
  // per-worktree serialization these tests assert vacuous.
  const entityLock = EntityLock.layer;
  const sessionLifecycle = SessionLifecycle.layerNoDeps.pipe(Layer.provide(entityLock));
  const decorateTerminal = options.decorateTerminalService;
  const terminalService = decorateTerminal
    ? Layer.effect(
        TerminalSessionService,
        Effect.map(TerminalSessionService, decorateTerminal),
      ).pipe(
        Layer.provide(
          TerminalSessionService.layerNoDeps.pipe(
            Layer.provide(TerminalSessionRepository.layer.pipe(Layer.provide(database))),
            Layer.provide(ptyService),
            Layer.provide(internalEventsLayer),
            Layer.provide(sessionLifecycle),
          ),
        ),
      )
    : Layer.effect(
        TerminalSessionService,
        Effect.map(RuntimeDatabase, (db) =>
          recordingTerminalSessions(db, fakeTerminalSessionService(options.terminalService)),
        ),
      ).pipe(Layer.provide(database));
  // The editor domain owns creating a context; the surfaces repository only
  // reads and places one. Tests need the former to exercise the latter.
  const editorRepository = EditorContextRepository.layer.pipe(Layer.provide(database));
  // The real service, over this harness's own already-bound dependencies. The
  // PTY double is the same value `SurfaceService.layerNoDeps` receives, so the two
  // services genuinely observe one process world; `editorServiceLayer` is
  // deliberately not reused here because it would construct a second database,
  // bus, lock, and PTY service.
  const installation = testInstallation(dataRoot);
  const baseEditorService = editorContextServiceLayer({
    database: editorRepository,
    workspace: projectRepository,
    pty: ptyService,
    provisioning:
      options.toolProvisioning === 'unavailable'
        ? UnavailableToolProvisioningLayer
        : readyToolProvisioningLayer({
            codeServer: {
              version: installation.version,
              installRoot: installation.installRoot,
              executablePath: installation.executablePath,
            },
          }),
    sharedState: editorSharedStateTestLayer(installation),
    entityLock,
    bus: internalEventsLayer,
  });
  const decorate = options.decorateEditorService;
  const editorService = decorate
    ? Layer.effect(EditorContextService, Effect.map(EditorContextService, decorate)).pipe(
        Layer.provide(baseEditorService),
      )
    : baseEditorService;
  const browserRepository = BrowserRepository.layer.pipe(Layer.provide(database));
  const browserService = BrowserService.layerNoDeps.pipe(
    Layer.provide(browserRepository),
    Layer.provide(
      Layer.succeed(
        BrowserTargetDriver,
        BrowserTargetDriver.of({
          ensureReady: Effect.fail(new BrowserUnavailable({ diagnostic: 'test stub' })),
          wsEndpoint: Effect.succeed(null),
          createTarget: () => Effect.fail(new BrowserUnavailable({ diagnostic: 'test stub' })),
          adoptTarget: () => Effect.fail(new BrowserUnavailable({ diagnostic: 'test stub' })),
          sendHeldPopupOverrides: stubHeldPopupOverrides,
          onCrash: () => () => {},
          onPopupAttached: () => () => {},
          onTargetDestroyed: () => () => {},
          onDownloadEvent: () => () => {},
        }),
      ),
    ),
    Layer.provide(stubBrowserDownloadsStoreLayer),
    Layer.provide(internalEventsLayer),
  );
  const surfaceService = SurfaceService.layerNoDeps.pipe(
    Layer.provide(
      (options.deletionParticipant ?? EnvironmentDeletionParticipant.none).pipe(
        Layer.provide(database),
        Layer.provide(internalEventsLayer),
      ),
    ),
    Layer.provide(surfaceRepository),
    Layer.provide(agentService),
    Layer.provide(terminalService),
    Layer.provide(ptyService),
    Layer.provide(sessionLifecycle),
    Layer.provide(internalEventsLayer),
    Layer.provide(editorService),
    Layer.provide(browserService),
    Layer.provide(entityLock),
    Layer.provide(registry),
    Layer.provide(fluidcast),
  );
  return Layer.mergeAll(
    registry,
    fluidcast,
    database,
    editorRepository,
    editorService,
    entityLock,
    agentSessionArtifacts,
    attentionProjection,
    internalEventsLayer,
    projectRepository,
    surfaceRepository,
    surfaceService,
    sessionLifecycle,
    ptyService,
    observations,
  );
}

/**
 * A fake's `startFresh` names an id; this makes the durable row for it exist.
 * Placement refuses a session with no row (the pane's `session_id` has no
 * foreign key, so the claim checks it), and tests keep choosing their own ids.
 */
function recordingAgentSessions(
  database: RuntimeDatabase['Service'],
  service: AgentSessionService['Service'],
): AgentSessionService['Service'] {
  return {
    ...service,
    startFresh: (input) =>
      service.startFresh(input).pipe(
        Effect.tap(({ agentSessionId }) =>
          database.use('test_record_agent_session', (db) => {
            const now = new Date().toISOString();
            db.insert(agentSessions)
              .values({
                id: agentSessionId,
                worktreeId: input.worktreeId,
                harness: input.harness,
                cwd: input.cwd,
                activePtyProcessId: null,
                createdAt: now,
                updatedAt: now,
                lastSeenAt: null,
              })
              .onConflictDoNothing()
              .run();
          }),
        ),
      ),
  };
}

function recordingTerminalSessions(
  database: RuntimeDatabase['Service'],
  service: TerminalSessionService['Service'],
): TerminalSessionService['Service'] {
  return {
    ...service,
    startFresh: (input) =>
      service.startFresh(input).pipe(
        Effect.tap(({ terminalSessionId }) =>
          database.use('test_record_terminal_session', (db) => {
            const now = new Date().toISOString();
            db.insert(terminalSessions)
              .values({
                id: terminalSessionId,
                worktreeId: input.worktreeId,
                cwd: input.cwd,
                shellCommand: 'bash',
                shellArgsJson: '[]',
                activePtyProcessId: null,
                createdAt: now,
                updatedAt: now,
              })
              .onConflictDoNothing()
              .run();
          }),
        ),
      ),
  };
}

function fakeAgentSessionService(
  overrides: Partial<AgentSessionService['Service']> = {},
): AgentSessionService['Service'] {
  const ensureActivePtyProcess: AgentSessionService['Service']['ensureActivePtyProcess'] =
    overrides.ensureActivePtyProcess ??
    (() => Effect.die('agent ensureActivePtyProcess is not used by surface service tests'));
  return {
    startFresh: () => Effect.die('agent startFresh is not used by surface service tests'),
    get: () => Effect.die('agent get is not used by surface service tests'),
    ensureActivePtyProcess,
    ensureActiveExecution:
      overrides.ensureActiveExecution ??
      ((agentSessionId, options) =>
        Effect.map(ensureActivePtyProcess(agentSessionId, options), (ptyProcessId) => ({
          kind: 'pty' as const,
          ptyProcessId,
          incarnation: `pty:${ptyProcessId}` as const,
        }))),
    openGuiSession: () => Effect.die('agent openGuiSession is not used by surface service tests'),
    listResumableGuiSessions: () =>
      Effect.die('agent listResumableGuiSessions is not used by surface service tests'),
    resumeGuiSession: () =>
      Effect.die('agent resumeGuiSession is not used by surface service tests'),
    resetGuiSession: () => Effect.die('agent resetGuiSession is not used by surface service tests'),
    requireTerminalMode: () =>
      Effect.die('agent requireTerminalMode is not used by surface service tests'),
    requireGuiSession: () =>
      Effect.die('agent requireGuiSession is not used by surface service tests'),
    withRunningTerminal: () =>
      Effect.die('agent withRunningTerminal is not used by surface service tests'),
    isControllerLive: () =>
      Effect.die('agent isControllerLive is not used by surface service tests'),
    getStatus: () => Effect.die('agent getStatus is not used by surface service tests'),
    list: () => Effect.die('agent list is not used by surface service tests'),
    sendPrompt: () => Effect.die('agent sendPrompt is not used by surface service tests'),
    readConversation: () =>
      Effect.die('agent readConversation is not used by surface service tests'),
    interrupt: () => Effect.die('agent interrupt is not used by surface service tests'),
    stopUnlessPlaced: () =>
      Effect.die('agent stopUnlessPlaced is not used by surface service tests'),
    setInteractionMode: () =>
      Effect.die('agent setInteractionMode is not used by surface service tests'),
    // Deletes release every agent's controller; with no controllers in these tests it does nothing.
    releaseControllers: () => Effect.void,
    holdWorktreesForDeletion: () => Effect.void,
    holdProjectForDeletion: () => Effect.void,
    ...overrides,
  } satisfies AgentSessionService['Service'];
}

function fakeTerminalSessionService(
  overrides: Partial<TerminalSessionService['Service']> = {},
): TerminalSessionService['Service'] {
  return {
    startFresh: () => Effect.die('terminal startFresh is not used by surface service tests'),
    get: () => Effect.die('terminal get is not used by surface service tests'),
    ensureActivePtyProcess: () =>
      Effect.die('terminal ensureActivePtyProcess is not used by surface service tests'),
    activePtyProcessId: () =>
      Effect.die('terminal activePtyProcessId is not used by surface service tests'),
    stopUnlessPlaced: () =>
      Effect.die('terminal stopUnlessPlaced is not used by surface service tests'),
    ...overrides,
  } satisfies TerminalSessionService['Service'];
}

function fakePtyService(overrides: Partial<PtyService['Service']> = {}): PtyService['Service'] {
  const terminate: PtyService['Service']['terminate'] =
    overrides.terminate ?? (() => Effect.succeed('terminated_live' as const));
  return {
    allocateLaunch: () => Effect.die('pty allocateLaunch is not used'),
    readLogTail: () => Effect.die('readLogTail is not used'),
    launch: () => Effect.die('pty launch is not used by surface service tests'),
    getAttachmentPlan: () =>
      Effect.die('pty getAttachmentPlan is not used by surface service tests'),
    attach: () => Effect.die('pty attach is not used by surface service tests'),
    replay: () => Effect.die('pty replay is not used by surface service tests'),
    write: () => Effect.die('pty write is not used by surface service tests'),
    writeInput: () => Effect.die('pty writeInput is not used by surface service tests'),
    resize: () => Effect.die('pty resize is not used by surface service tests'),
    kill: () => Effect.die('pty kill is not used by surface service tests'),
    terminate,
    escalateTermination: () => Effect.succeed(false),
    escalateAllTerminations: Effect.void,
    terminateMany: fakeTerminateMany(terminate),
    findProcess: () => Effect.die('pty findProcess is not used by surface service tests'),
    pin: () => Effect.void,
    unpin: () => Effect.void,
    cleanupProcess: () => Effect.die('pty cleanupProcess is not used'),
    isPinned: () => Effect.succeed(false),
    programStatusSnapshot: () => Effect.succeed(null),
    ...overrides,
  } satisfies PtyService['Service'];
}

export function agentSessionRowForTest(input: {
  readonly id: number;
  readonly worktreeId: number;
}) {
  return {
    id: input.id,
    worktreeId: input.worktreeId,
    harness: 'pi' as const,
    cwd: '/repo/isagi',
    interfaceMode: 'terminal' as const,
    marker: { status: 'valid' as const, diagnostic: null },
    resumeHint: { _tag: 'fresh' as const },
    nativeSessionIdForDiagnostics: null,
    activePtyProcessId: null,
    createdAt: '2026-06-15T00:00:00.000Z',
    updatedAt: '2026-06-15T00:00:00.000Z',
    lastSeenAt: null,
    activePtyProcess: null,
  };
}

// Internals and builders other modules' tests use; never imported by production code.
export { AgentSessionError, notInTerminalMode } from './agent-sessions/service.js';
export type { StopUnlessPlacedOutcome } from './agent-sessions/service.js';
export { SurfaceRepository } from './surfaces/repository.js';
export { TerminalSessionService } from './terminal-sessions/service.js';
export { TerminalSessionError } from './terminal-sessions/service.js';
export {
  captureStartupLogs,
  paneBoundRestoreLayer,
  realRestoreLayer,
  realSessionCreationLayer,
  sessionCreationLayerFor,
  sessionDataLayer,
  sessionWorldLayers,
} from './tests/restore-support.js';
export type { HarnessLaunchRecord } from './tests/restore-support.js';
