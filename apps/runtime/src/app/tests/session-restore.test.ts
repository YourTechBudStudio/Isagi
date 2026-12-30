import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { eq } from 'drizzle-orm';
import { Effect, Layer } from 'effect';

import type { AgentHarness } from '@isagi/shared/contracts';

import { FluidcastSessions, FluidcastStartFailed } from '../../controllers/fluidcast/index.js';
import { makeFakeFluidcastSessions } from '../../controllers/fluidcast/testing.js';
import { ControllerRegistry } from '../../controllers/registry/index.js';
import {
  isSdkExecutionInterruptedByRuntime,
  readAgentControl,
} from '../../environment/agent-sessions/control.js';
import { AgentSessionService, SurfaceService } from '../../environment/index.js';
import type { PaneSessionBinding } from '../../environment/index.js';
import { sessionProcessIncarnation } from '../../environment/sessions/status.js';
import {
  agentSessions,
  surfacePanes,
  terminalSessions,
  worktreeSurfaces,
} from '../../environment/tables.js';
import {
  AgentSessionError,
  paneBoundRestoreLayer,
  TerminalSessionError,
  captureStartupLogs,
  type HarnessLaunchRecord,
  realRestoreLayer,
  realSessionCreationLayer,
  sessionDataLayer,
  sessionWorldLayers,
} from '../../environment/testing.js';
import { SurfaceRepository, TerminalSessionService } from '../../environment/testing.js';
import { AgentSessionArtifacts, HarnessLaunchBlocked } from '../../harnesses/index.js';
import { appendHookRecord, makeFakeLiveSdkSession } from '../../harnesses/testing.js';
import { createFixtureWorkspace } from '../../platform/git/testing.js';
import { DatabaseError, RuntimeDatabase } from '../../platform/persistence/index.js';
import { ProjectRepository } from '../../projects/index.js';
import { projects, worktrees } from '../../projects/tables.js';
import type { LaunchPtyProcessInput } from '../../pty-processes/index.js';
import { ptyProcesses } from '../../pty-processes/tables.js';
import { WorkspaceService } from '../../workspace/index.js';
import { liveWorkspaceLayer } from '../../workspace/testing.js';

test('startup session restore ensures every pane-bound session and isolates failures', async () => {
  const calls: string[] = [];
  const logs = await captureStartupLogs(() =>
    Effect.runPromise(
      Effect.void.pipe(
        Effect.provide(
          restoreLayer({
            bindings: [
              agentBinding({ paneId: 1, sessionId: 10, activePtyProcessId: 20 }),
              terminalBinding({ paneId: 2, sessionId: 11, activePtyProcessId: 21 }),
              agentBinding({ paneId: 3, sessionId: 12, activePtyProcessId: 22 }),
              terminalBinding({ paneId: 4, sessionId: 13, activePtyProcessId: 23 }),
              agentBinding({ paneId: 5, sessionId: 14, activePtyProcessId: 24 }),
            ],
            agentService: {
              ensureActivePtyProcess: (agentSessionId, options) =>
                Effect.gen(function* () {
                  calls.push(`agent:${agentSessionId}:${options?.replaceEphemeralProcess}`);
                  if (agentSessionId === 12) {
                    return yield* Effect.fail(
                      new AgentSessionError('harness_metadata_missing', 'metadata missing'),
                    );
                  }
                  if (agentSessionId === 14) {
                    return yield* Effect.fail(
                      new HarnessLaunchBlocked({
                        harness: 'pi',
                        reason: 'harness_disabled',
                        diagnostic: null,
                      }),
                    );
                  }
                  return 30;
                }),
            },
            terminalService: {
              ensureActivePtyProcess: (terminalSessionId, options) =>
                Effect.gen(function* () {
                  calls.push(`terminal:${terminalSessionId}:${options?.replaceEphemeralProcess}`);
                  if (terminalSessionId === 13) {
                    return yield* Effect.fail(
                      new TerminalSessionError('session_not_found', 'session missing'),
                    );
                  }
                  return 21;
                }),
            },
          }),
        ),
        Effect.scoped,
      ),
    ),
  );

  assert.deepEqual(calls.sort(), [
    'agent:10:true',
    'agent:12:true',
    'agent:14:true',
    'terminal:11:true',
    'terminal:13:true',
  ]);
  assert.equal(logs.warn.length, 3);
  assert.deepEqual(
    logs.warn.find(
      (entry) => (entry[1] as { readonly paneId?: number } | undefined)?.paneId === 5,
    )?.[1],
    {
      paneId: 5,
      sessionKind: 'agent_session',
      sessionId: 14,
      activePtyProcessId: 24,
      outcome: 'failed',
      errorTag: 'HarnessLaunchBlocked',
      errorCode: null,
      harness: 'pi',
      errorReason: 'harness_disabled',
      errorDiagnostic: null,
      message: 'Harness pi launch blocked: harness_disabled.',
    },
  );
  assert.deepEqual(logs.info.at(-1)?.[1], {
    attempted: 5,
    relaunched: 1,
    reused: 1,
    skippedUnrecoverable: 1,
    failed: 2,
  });
});

test('startup session restore does not fail boot when binding discovery fails', async () => {
  const logs = await captureStartupLogs(() =>
    Effect.runPromise(
      Effect.void.pipe(
        Effect.provide(
          restoreLayer({
            bindings: new DatabaseError({
              operation: 'list_pane_session_bindings',
              cause: new Error('db down'),
            }),
          }),
        ),
        Effect.scoped,
      ),
    ),
  );

  assert.equal(logs.warn.length, 1);
  assert.match(String(logs.warn[0]?.[0]), /binding discovery failed/);
});

test('startup session restore uses real services to restore pane-bound sessions only', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-startup-session-restore-'));
  const ptyLaunches: LaunchPtyProcessInput[] = [];
  const harnessLaunches: HarnessLaunchRecord[] = [];
  // This suite asserts specific process identifiers, so it pins them rather
  // than taking the shared counter. `pi` and `bash` are the two commands its
  // fixture launches.
  const world = {
    ptyLaunches,
    harnessLaunches,
    allocatePtyProcessId: (input: LaunchPtyProcessInput) => (input.command === 'pi' ? 101 : 201),
  };
  try {
    await Effect.runPromise(
      seedRestoreIntegrationRows.pipe(Effect.provide(sessionDataLayer(dataRoot))),
    );

    await captureStartupLogs(() =>
      Effect.runPromise(
        Effect.void.pipe(Effect.provide(realRestoreLayer(dataRoot, world)), Effect.scoped),
      ),
    );

    const state = await Effect.runPromise(
      readRestoreIntegrationState.pipe(Effect.provide(sessionDataLayer(dataRoot))),
    );

    assert.deepEqual(
      harnessLaunches.map((launch) => launch.agentSessionId),
      [10],
    );
    assert.equal(harnessLaunches[0]?.latest, null);
    assert.deepEqual(ptyLaunches.map((launch) => launch.command).sort(), ['bash', 'pi']);
    assert.equal(state.restorableAgentActivePtyProcessId, 101);
    assert.equal(state.restorableTerminalActivePtyProcessId, 201);
    assert.equal(state.missingMetadataAgentActivePtyProcessId, 42);
    assert.equal(state.orphanAgentActivePtyProcessId, 43);
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

function restoreLayer(input: {
  readonly bindings: readonly PaneSessionBinding[] | DatabaseError;
  readonly agentService?: Partial<AgentSessionService['Service']> | undefined;
  readonly terminalService?: Partial<TerminalSessionService['Service']> | undefined;
}) {
  return paneBoundRestoreLayer.pipe(
    Layer.provide(Layer.succeed(SurfaceRepository, fakeSurfaceRepository(input.bindings))),
    Layer.provide(Layer.succeed(AgentSessionService, fakeAgentService(input.agentService))),
    Layer.provide(
      Layer.succeed(TerminalSessionService, fakeTerminalService(input.terminalService)),
    ),
  );
}

const seedRestoreIntegrationRows = Effect.gen(function* () {
  const database = yield* RuntimeDatabase;
  const artifacts = yield* AgentSessionArtifacts;
  yield* database.use('test_seed_startup_restore_rows', (db) => {
    const now = '2026-07-08T00:00:00.000Z';
    db.insert(projects)
      .values({
        id: 1,
        name: 'Isagi',
        rootPath: '/repo/isagi',
        status: 'present',
        createdAt: now,
        updatedAt: now,
        lastSeenAt: now,
        missingReason: null,
      })
      .run();
    db.insert(worktrees)
      .values({
        id: 1,
        projectId: 1,
        path: '/repo/isagi',
        branch: 'main',
        head: 'abcdef0',
        createdAt: now,
        updatedAt: now,
        firstSeenAt: now,
        lastSeenAt: now,
      })
      .run();
    db.insert(worktreeSurfaces)
      .values({
        id: 1,
        worktreeId: 1,
        title: 'Restore',
        layoutJson: JSON.stringify({
          kind: 'leaf',
          nodeId: 'pane-1',
          paneId: 1,
          collapsed: false,
        }),
        sortOrder: 0,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    for (const processId of [41, 42, 43, 51]) {
      const runningAtPreviousShutdown = processId === 41 || processId === 51;
      db.insert(ptyProcesses)
        .values({
          id: processId,
          backend: 'node_pty',
          backendRefJson: JSON.stringify({
            schemaVersion: 1,
            backend: 'node_pty',
            ptyProcessId: processId,
            pid: null,
          }),
          command: processId === 51 ? 'bash' : 'pi',
          argsJson: JSON.stringify([]),
          cwd: '/repo/isagi',
          status: runningAtPreviousShutdown ? 'running' : 'failed',
          statusReason: runningAtPreviousShutdown ? null : 'runtime_ephemeral_lost',
          exitCode: null,
          signal: null,
          logMode: 'none',
          logPath: null,
          createdAt: now,
          updatedAt: now,
          exitedAt: runningAtPreviousShutdown ? null : now,
          lastSeenAt: runningAtPreviousShutdown ? now : null,
        })
        .run();
    }
    db.insert(agentSessions)
      .values([
        {
          id: 10,
          worktreeId: 1,
          harness: 'pi',
          cwd: '/repo/isagi',
          activePtyProcessId: 41,
          createdAt: now,
          updatedAt: now,
          lastSeenAt: now,
        },
        {
          id: 11,
          worktreeId: 1,
          harness: 'pi',
          cwd: '/repo/isagi',
          activePtyProcessId: 42,
          createdAt: now,
          updatedAt: now,
          lastSeenAt: now,
        },
        {
          id: 12,
          worktreeId: 1,
          harness: 'pi',
          cwd: '/repo/isagi',
          activePtyProcessId: 43,
          createdAt: now,
          updatedAt: now,
          lastSeenAt: now,
        },
      ])
      .run();
    db.insert(terminalSessions)
      .values({
        id: 20,
        worktreeId: 1,
        cwd: '/repo/isagi',
        shellCommand: 'bash',
        shellArgsJson: JSON.stringify([]),
        activePtyProcessId: 51,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    db.insert(surfacePanes)
      .values([
        {
          id: 1,
          surfaceId: 1,
          title: 'Agent',
          sortOrder: 0,
          sessionKind: 'agent_session',
          sessionId: 10,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: 2,
          surfaceId: 1,
          title: 'Terminal',
          sortOrder: 1,
          sessionKind: 'terminal_session',
          sessionId: 20,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: 3,
          surfaceId: 1,
          title: 'Missing metadata',
          sortOrder: 2,
          sessionKind: 'agent_session',
          sessionId: 11,
          createdAt: now,
          updatedAt: now,
        },
      ])
      .run();
  });
  yield* artifacts.initializeMarker(10);
  yield* artifacts.initializeMarker(12);
});

const readRestoreIntegrationState = Effect.gen(function* () {
  const database = yield* RuntimeDatabase;
  return yield* database.use('test_read_startup_restore_rows', (db) => {
    const agentRows = db
      .select({ id: agentSessions.id, activePtyProcessId: agentSessions.activePtyProcessId })
      .from(agentSessions)
      .all();
    const terminal = db
      .select({ activePtyProcessId: terminalSessions.activePtyProcessId })
      .from(terminalSessions)
      .where(eq(terminalSessions.id, 20))
      .get();
    const activeAgentById = new Map(
      agentRows.map((row) => [row.id, row.activePtyProcessId] as const),
    );
    return {
      restorableAgentActivePtyProcessId: activeAgentById.get(10) ?? null,
      missingMetadataAgentActivePtyProcessId: activeAgentById.get(11) ?? null,
      orphanAgentActivePtyProcessId: activeAgentById.get(12) ?? null,
      restorableTerminalActivePtyProcessId: terminal?.activePtyProcessId ?? null,
    };
  });
});

function fakeSurfaceRepository(
  bindings: readonly PaneSessionBinding[] | DatabaseError,
): SurfaceRepository['Service'] {
  return {
    listPaneSessionBindings:
      bindings instanceof DatabaseError ? Effect.fail(bindings) : Effect.succeed([...bindings]),
    worktreeExists: () => Effect.die('worktreeExists is not used'),
    findSurface: () => Effect.die('findSurface is not used'),
    findPane: () => Effect.die('findPane is not used'),
    findWorktreePath: () => Effect.die('findWorktreePath is not used'),
    findEnvironmentFocus: () => Effect.die('findEnvironmentFocus is not used'),
    listWorkspaceSurfaceMetadata: Effect.die('listWorkspaceSurfaceMetadata is not used'),
    listEnvironmentFocusStates: Effect.die('listEnvironmentFocusStates is not used'),
    listDurableSessions: Effect.die('listDurableSessions is not used'),
    listPanesForSurface: () => Effect.die('listPanesForSurface is not used'),
    listAgentSessionsForPanes: () => Effect.die('listAgentSessionsForPanes is not used'),
    listTerminalSessionsForPanes: () => Effect.die('listTerminalSessionsForPanes is not used'),
    listEditorContextsForPanes: () => Effect.die('listEditorContextsForPanes is not used'),
    listBrowserSessionsForPanes: () => Effect.die('listBrowserSessionsForPanes is not used'),
    listPlacedBrowserSessions: () => Effect.die('listPlacedBrowserSessions is not used'),
    findBrowserSessionPlacement: () => Effect.die('findBrowserSessionPlacement is not used'),
    findPaneForSession: () => Effect.die('findPaneForSession is not used'),
    findSurfaceDeleteTarget: () => Effect.die('findSurfaceDeleteTarget is not used'),
    renameSurface: () => Effect.die('renameSurface is not used'),
    deleteSurface: () => Effect.die('deleteSurface is not used'),
    deleteSurfacePane: () => Effect.die('deleteSurfacePane is not used'),
    createSinglePaneSurface: () => Effect.die('createSinglePaneSurface is not used'),
    createEmptySurface: () => Effect.die('createEmptySurface is not used'),
    startSurfacePane: () => Effect.die('startSurfacePane is not used'),
    listSessionsBoundTo: () => Effect.die('listSessionsBoundTo is not used'),
    splitSurfacePane: () => Effect.die('splitSurfacePane is not used'),
    setSurfaceLayout: () => Effect.die('setSurfaceLayout is not used'),
    setPaneSession: () => Effect.die('setPaneSession is not used'),
    claimPaneSession: () => Effect.die('claimPaneSession is not used'),
    setEnvironmentFocus: () => Effect.die('setEnvironmentFocus is not used'),
    moveSurfaceOrder: () => Effect.die('moveSurfaceOrder is not used'),
  } satisfies SurfaceRepository['Service'];
}

function fakeAgentService(
  overrides: Partial<AgentSessionService['Service']> = {},
): AgentSessionService['Service'] {
  const ensureActivePtyProcess: AgentSessionService['Service']['ensureActivePtyProcess'] =
    overrides.ensureActivePtyProcess ??
    (() => Effect.die('agent ensureActivePtyProcess is not configured'));
  return {
    startFresh: () => Effect.die('agent startFresh is not used'),
    get: () => Effect.die('agent get is not used'),
    ensureActivePtyProcess,
    ensureActiveExecution:
      overrides.ensureActiveExecution ??
      ((agentSessionId, options) =>
        Effect.map(ensureActivePtyProcess(agentSessionId, options), (ptyProcessId) => ({
          kind: 'pty' as const,
          ptyProcessId,
          incarnation: `pty:${ptyProcessId}` as const,
        }))),
    openGuiSession: () => Effect.die('agent openGuiSession is not used'),
    listResumableGuiSessions: () => Effect.die('agent listResumableGuiSessions is not used'),
    resumeGuiSession: () => Effect.die('agent resumeGuiSession is not used'),
    resetGuiSession: () => Effect.die('agent resetGuiSession is not used'),
    requireTerminalMode: () => Effect.die('agent requireTerminalMode is not used'),
    requireGuiSession: () => Effect.die('agent requireGuiSession is not used'),
    withRunningTerminal: () => Effect.die('agent withRunningTerminal is not used'),
    isControllerLive: () => Effect.die('agent isControllerLive is not used'),
    getStatus: () => Effect.die('agent getStatus is not used'),
    list: () => Effect.die('agent list is not used'),
    sendPrompt: () => Effect.die('agent sendPrompt is not used'),
    readConversation: () => Effect.die('agent readConversation is not used'),
    interrupt: () => Effect.die('agent interrupt is not used'),
    stopUnlessPlaced: () => Effect.die('agent stopUnlessPlaced is not used'),
    setInteractionMode: () => Effect.die('agent setInteractionMode is not used'),
    releaseControllers: () => Effect.void,
    holdWorktreesForDeletion: () => Effect.void,
    holdProjectForDeletion: () => Effect.void,
    ...overrides,
  } satisfies AgentSessionService['Service'];
}

function fakeTerminalService(
  overrides: Partial<TerminalSessionService['Service']> = {},
): TerminalSessionService['Service'] {
  return {
    startFresh: () => Effect.die('terminal startFresh is not used'),
    get: () => Effect.die('terminal get is not used'),
    ensureActivePtyProcess: () => Effect.die('terminal ensureActivePtyProcess is not configured'),
    activePtyProcessId: () => Effect.die('terminal activePtyProcessId is not used'),
    stopUnlessPlaced: () => Effect.die('terminal stopUnlessPlaced is not used'),
    ...overrides,
  } satisfies TerminalSessionService['Service'];
}

function agentBinding(input: {
  readonly paneId: number;
  readonly sessionId: number;
  readonly activePtyProcessId: number | null;
}): PaneSessionBinding {
  return { ...input, sessionKind: 'agent_session' };
}

function terminalBinding(input: {
  readonly paneId: number;
  readonly sessionId: number;
  readonly activePtyProcessId: number | null;
}): PaneSessionBinding {
  return { ...input, sessionKind: 'terminal_session' };
}

/**
 * The same question as the suite above, asked of a project that has no Git to
 * fall back on, and asked through the services that actually own the work.
 *
 * Every row here is produced by the API that owns it: the project by
 * `registerProject`, the surfaces and panes by `SurfaceService`, the sessions by
 * `createPaneSession`. That matters for one specific reason — `createPaneSession`
 * resolves a session's `cwd` from `findWorktreePath(worktreeId)`. Seeding those
 * rows by hand would write the folder path the test already knew and prove
 * nothing about it reaching the session. Here the path has to travel.
 *
 * The PTY backend and the harness adapter are fake. Nothing below establishes
 * that a real shell ran, that a real harness emitted the recorded identity, or
 * that a real harness would resume from it.
 */
test('a folder project keeps its sessions, paths, and resume identity across a restart, with new process incarnations', async () => {
  const fixtures = createFixtureWorkspace('folder-session-continuity');
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-folder-session-continuity-'));
  const projectPath = fixtures.directory('notes');
  writeFileSync(join(projectPath, 'notes.md'), '# notes\n');

  // Deterministic, and deliberately not derivable from anything the runtime
  // could reconstruct: if it reaches the adapter, it was stored and read back.
  const harnessSessionId = 'harness-session-6f2ac91b';

  try {
    // ── Stage 1: register the folder ────────────────────────────────────────
    const registered = await Effect.runPromise(
      Effect.gen(function* () {
        const service = yield* WorkspaceService;
        const repository = yield* ProjectRepository;
        const added = yield* service.registerProject({ path: projectPath });
        const worktree = (yield* repository.listWorktrees).find(
          (row) => row.projectId === added.projectId,
        );
        if (!worktree) throw new Error('Expected the folder project to own an environment.');
        return { projectId: added.projectId, worktreeId: worktree.id };
      }).pipe(Effect.provide(liveWorkspaceLayer(dataRoot, {}))),
    );

    // ── Stage 2: create surfaces, panes, and pane-bound sessions ────────────
    const creationWorld = {
      ptyLaunches: [] as LaunchPtyProcessInput[],
      harnessLaunches: [] as HarnessLaunchRecord[],
    };
    const created = await Effect.runPromise(
      Effect.gen(function* () {
        const surfaces = yield* SurfaceService;
        const agents = yield* AgentSessionService;
        const terminals = yield* TerminalSessionService;
        const artifacts = yield* AgentSessionArtifacts;

        const agentSurface = yield* surfaces.createSinglePaneSurface({
          worktreeId: registered.worktreeId,
          titleBase: 'Agent',
        });
        const agentBound = yield* surfaces.createPaneSession({
          worktreeId: registered.worktreeId,
          create: { kind: 'agent_session', paneId: agentSurface.paneId, harness: 'pi' },
        });
        const terminalSurface = yield* surfaces.createSinglePaneSurface({
          worktreeId: registered.worktreeId,
          titleBase: 'Terminal',
        });
        const terminalBound = yield* surfaces.createPaneSession({
          worktreeId: registered.worktreeId,
          create: { kind: 'terminal_session', paneId: terminalSurface.paneId },
        });
        if (agentBound.session.kind !== 'agent_session') throw new Error('Expected an agent pane.');
        if (terminalBound.session.kind !== 'terminal_session')
          throw new Error('Expected a terminal pane.');
        const agentSessionId = agentBound.session.agentSessionId;
        const terminalSessionId = terminalBound.session.terminalSessionId;

        // The processes running before the shutdown.
        const agentPtyProcessId = yield* agents.ensureActivePtyProcess(agentSessionId);
        const terminalPtyProcessId = yield* terminals.ensureActivePtyProcess(terminalSessionId);

        // The identity Pi's extension would have recorded (synthetic): an `agent_start` in the
        // session's hook ledger, which the Pi identity tracker reads.
        appendHookRecord(artifacts.paths({ agentSessionId }), {
          harness: 'pi',
          harnessSessionId,
          nativeEvent: 'agent_start',
          recordedAt: '2026-11-29T21:00:01.000Z',
          ptyProcessId: agentPtyProcessId,
        });

        return {
          agentSurfaceId: agentSurface.surfaceId,
          agentPaneId: agentSurface.paneId,
          terminalSurfaceId: terminalSurface.surfaceId,
          terminalPaneId: terminalSurface.paneId,
          agentSessionId,
          terminalSessionId,
          agentPtyProcessId,
          terminalPtyProcessId,
        };
      }).pipe(Effect.provide(realSessionCreationLayer(dataRoot, creationWorld))),
    );

    // The path travelled from the registered folder into both session rows.
    assert.deepEqual(
      creationWorld.ptyLaunches.map((launch) => launch.cwd),
      [projectPath, projectPath],
    );

    // ── Stage 3: reopen and read what persisted ─────────────────────────────
    const before = await Effect.runPromise(
      readFolderSessionState(created.agentSessionId, created.terminalSessionId).pipe(
        Effect.provide(sessionDataLayer(dataRoot)),
      ),
    );
    assert.equal(before.agent?.cwd, projectPath);
    assert.equal(before.terminal?.cwd, projectPath);
    assert.equal(before.agent?.activePtyProcessId, created.agentPtyProcessId);
    assert.equal(before.terminal?.activePtyProcessId, created.terminalPtyProcessId);
    assert.equal(before.marker, 'valid');

    // ── Stage 4: restart ────────────────────────────────────────────────────
    const restartWorld = {
      ptyLaunches: [] as LaunchPtyProcessInput[],
      harnessLaunches: [] as HarnessLaunchRecord[],
    };
    const restartLogs = await captureStartupLogs(() =>
      Effect.runPromise(
        Effect.void.pipe(Effect.provide(realRestoreLayer(dataRoot, restartWorld)), Effect.scoped),
      ),
    );

    // Restore's own report, asserted before anything downstream of it. Restore
    // isolates a failing pane and carries on, so without this a broken fixture
    // reads as "the process was not replaced" — which is also what a genuine
    // continuity regression looks like. The two are only distinguishable here.
    assert.deepEqual(restartLogs.warn, []);
    assert.deepEqual(restartLogs.info.at(-1)?.[1], {
      attempted: 2,
      relaunched: 2,
      reused: 0,
      skippedUnrecoverable: 0,
      failed: 0,
    });

    // ── Stage 5: reopen again and compare ───────────────────────────────────
    const after = await Effect.runPromise(
      readFolderSessionState(created.agentSessionId, created.terminalSessionId).pipe(
        Effect.provide(sessionDataLayer(dataRoot)),
      ),
    );

    // Durable identity is unchanged: same sessions, same environment, same
    // panes, same folder cwd.
    assert.equal(after.agent?.id, created.agentSessionId);
    assert.equal(after.terminal?.id, created.terminalSessionId);
    assert.equal(after.agent?.worktreeId, registered.worktreeId);
    assert.equal(after.terminal?.worktreeId, registered.worktreeId);
    assert.equal(after.agent?.cwd, projectPath);
    assert.equal(after.terminal?.cwd, projectPath);
    // Each pane is asserted with the surface it hangs off, so a pane that
    // survived while its surface association moved would fail here rather than
    // read as intact.
    assert.deepEqual(after.panes, [
      {
        paneId: created.agentPaneId,
        surfaceId: created.agentSurfaceId,
        sessionKind: 'agent_session',
        sessionId: created.agentSessionId,
      },
      {
        paneId: created.terminalPaneId,
        surfaceId: created.terminalSurfaceId,
        sessionKind: 'terminal_session',
        sessionId: created.terminalSessionId,
      },
    ]);
    // And the surfaces themselves are the two that were created, still on the
    // folder's environment.
    assert.deepEqual(after.surfaceIds, [
      { id: created.agentSurfaceId, worktreeId: registered.worktreeId },
      { id: created.terminalSurfaceId, worktreeId: registered.worktreeId },
    ]);
    // The marker is written once, at creation; identity is never written back into it.
    assert.equal(after.marker, 'valid');

    // The processes are new. Asserted as "different, and backed by a row that
    // exists" rather than against a literal identifier, because which number
    // the backend hands out is not a durable fact.
    assert.notEqual(after.agent?.activePtyProcessId, created.agentPtyProcessId);
    assert.notEqual(after.terminal?.activePtyProcessId, created.terminalPtyProcessId);
    assert.equal(after.agentProcess?.status, 'running');
    assert.equal(after.agentProcess?.cwd, projectPath);
    assert.equal(after.terminalProcess?.status, 'running');
    assert.equal(after.terminalProcess?.cwd, projectPath);

    // Restore launched exactly these two, in the folder.
    assert.equal(restartWorld.ptyLaunches.length, 2);
    assert.deepEqual(
      restartWorld.ptyLaunches.map((launch) => launch.cwd),
      [projectPath, projectPath],
    );

    // The stored identity reached the adapter and its resume arguments. This is
    // propagation of an observation Isagi stored — not evidence that a harness
    // emitted it, nor that resuming from it would succeed.
    assert.deepEqual(restartWorld.harnessLaunches, [
      {
        agentSessionId: created.agentSessionId,
        latest: harnessSessionId,
        cwd: projectPath,
        args: ['--session', harnessSessionId],
      },
    ]);
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
    fixtures.cleanup();
  }
});

test('agents in Fluidcast or a failed switch come back after a restart in terminal mode at generation 0, resuming their native sessions', async () => {
  const fixtures = createFixtureWorkspace('fluidcast-restart');
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-fluidcast-restart-'));
  const projectPath = fixtures.directory('app');
  try {
    const worktreeId = await Effect.runPromise(
      Effect.gen(function* () {
        const added = yield* (yield* WorkspaceService).registerProject({ path: projectPath });
        const worktree = (yield* (yield* ProjectRepository).listWorktrees).find(
          (row) => row.projectId === added.projectId,
        );
        if (!worktree) throw new Error('Expected the folder project to own an environment.');
        return worktree.id;
      }).pipe(Effect.provide(liveWorkspaceLayer(dataRoot, {}))),
    );

    // ── Before the restart: one agent under Fluidcast, one whose switch failed ──
    let failingAgent = 0;
    const creationWorld = {
      ptyLaunches: [] as LaunchPtyProcessInput[],
      harnessLaunches: [] as HarnessLaunchRecord[],
      fluidcast: makeFakeFluidcastSessions({
        onAttach: (input) =>
          input.agentSessionId === failingAgent
            ? Effect.fail(new FluidcastStartFailed({ reason: 'session_build_failed' }))
            : Effect.void,
      }),
    };
    const before = await Effect.runPromise(
      Effect.gen(function* () {
        const surfaces = yield* SurfaceService;
        const agents = yield* AgentSessionService;
        const registry = yield* ControllerRegistry;
        const fluidcast = yield* FluidcastSessions;
        const artifacts = yield* AgentSessionArtifacts;
        const placeAgent = Effect.fnUntraced(function* (title: string) {
          const surface = yield* surfaces.createSinglePaneSurface({ worktreeId, titleBase: title });
          const bound = yield* surfaces.createPaneSession({
            worktreeId,
            create: { kind: 'agent_session', paneId: surface.paneId, harness: 'claude' },
          });
          if (bound.session.kind !== 'agent_session') throw new Error('Expected an agent pane.');
          const agentSessionId = bound.session.agentSessionId;
          const ptyProcessId = yield* agents.ensureActivePtyProcess(agentSessionId);
          // Claude's identity (synthetic): a `UserPromptSubmit` in the session's hook ledger.
          appendHookRecord(artifacts.paths({ agentSessionId }), {
            harness: 'claude',
            harnessSessionId: `native-${agentSessionId}`,
            nativeEvent: 'UserPromptSubmit',
            recordedAt: '2026-11-29T21:00:01.000Z',
            ptyProcessId,
          });
          return agentSessionId;
        });
        const toFluidcast = Effect.fnUntraced(function* (agentSessionId: number) {
          const row = yield* agents.get(agentSessionId);
          const control = yield* readAgentControl(registry, fluidcast, row);
          return yield* agents.setInteractionMode({
            agentSessionId,
            mode: 'fluidcast',
            from: {
              generation: control.generation,
              fluidcastSessionId: null,
              processIncarnation: sessionProcessIncarnation(row, control),
            },
          });
        });
        const underFluidcast = yield* placeAgent('Fluidcast');
        const failed = yield* placeAgent('Failed');
        failingAgent = failed;
        yield* toFluidcast(underFluidcast);
        yield* Effect.flip(toFluidcast(failed));
        return {
          underFluidcast,
          failed,
          interactions: [
            yield* readAgentControl(registry, fluidcast, yield* agents.get(underFluidcast)),
            yield* readAgentControl(registry, fluidcast, yield* agents.get(failed)),
          ],
        };
      }).pipe(Effect.provide(realSessionCreationLayer(dataRoot, creationWorld))),
    );
    assert.deepEqual(
      before.interactions.map((current) => [current.mode, current.generation]),
      [
        ['fluidcast', 1],
        ['fluidcast_failed', 1],
      ],
    );

    // ── The restart: startup restore over a fresh runtime ───────────────────
    const restartWorld = {
      ptyLaunches: [] as LaunchPtyProcessInput[],
      harnessLaunches: [] as HarnessLaunchRecord[],
      fluidcast: makeFakeFluidcastSessions(),
    };
    const world = sessionWorldLayers(dataRoot, restartWorld);
    const restored = paneBoundRestoreLayer.pipe(
      Layer.provide(world.surfaceRepository),
      Layer.provide(world.agentService),
      Layer.provide(world.terminalService),
    );
    let after: ReadonlyArray<{ readonly mode: string; readonly generation: number }> = [];
    const restartLogs = await captureStartupLogs(() =>
      Effect.runPromise(
        Effect.gen(function* () {
          const registry = yield* ControllerRegistry;
          const fluidcast = yield* FluidcastSessions;
          const agents = yield* AgentSessionService;
          const c1 = yield* readAgentControl(
            registry,
            fluidcast,
            yield* agents.get(before.underFluidcast),
          );
          const c2 = yield* readAgentControl(registry, fluidcast, yield* agents.get(before.failed));
          after = [
            { mode: c1.mode, generation: c1.generation },
            { mode: c2.mode, generation: c2.generation },
          ];
        }).pipe(
          Effect.provide(
            Layer.mergeAll(restored, world.registry, world.fluidcast, world.agentService),
          ),
          Effect.scoped,
        ),
      ),
    );

    assert.deepEqual(after, [
      { mode: 'terminal', generation: 0 },
      { mode: 'terminal', generation: 0 },
    ]);
    // Restored the ordinary way, and nothing announces the Fluidcast state that was lost.
    assert.deepEqual(restartLogs.warn, []);
    assert.deepEqual(restartLogs.info.at(-1)?.[1], {
      attempted: 2,
      relaunched: 2,
      reused: 0,
      skippedUnrecoverable: 0,
      failed: 0,
    });
    assert.deepEqual(
      restartWorld.harnessLaunches.map((launch) => [launch.agentSessionId, launch.latest]),
      [
        [before.underFluidcast, `native-${before.underFluidcast}`],
        [before.failed, `native-${before.failed}`],
      ],
    );
    assert.deepEqual(restartWorld.fluidcast.calls, []);
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
    fixtures.cleanup();
  }
});

/** Durable session facts, read outside any service, in their own connection. */
function readFolderSessionState(agentSessionId: number, terminalSessionId: number) {
  return Effect.gen(function* () {
    const database = yield* RuntimeDatabase;
    const artifacts = yield* AgentSessionArtifacts;
    const marker = yield* artifacts.readMarker(agentSessionId);
    const rows = yield* database.use('test_read_folder_session_state', (db) => {
      const agent = db
        .select()
        .from(agentSessions)
        .where(eq(agentSessions.id, agentSessionId))
        .get();
      const terminal = db
        .select()
        .from(terminalSessions)
        .where(eq(terminalSessions.id, terminalSessionId))
        .get();
      const processFor = (id: number | null) =>
        id === null
          ? null
          : (db.select().from(ptyProcesses).where(eq(ptyProcesses.id, id)).get() ?? null);
      return {
        agent: agent ?? null,
        terminal: terminal ?? null,
        agentProcess: processFor(agent?.activePtyProcessId ?? null),
        terminalProcess: processFor(terminal?.activePtyProcessId ?? null),
        panes: db
          .select({
            paneId: surfacePanes.id,
            surfaceId: surfacePanes.surfaceId,
            sessionKind: surfacePanes.sessionKind,
            sessionId: surfacePanes.sessionId,
          })
          .from(surfacePanes)
          .orderBy(surfacePanes.id)
          .all(),
        surfaceIds: db
          .select({ id: worktreeSurfaces.id, worktreeId: worktreeSurfaces.worktreeId })
          .from(worktreeSurfaces)
          .orderBy(worktreeSurfaces.id)
          .all(),
      };
    });
    return {
      ...rows,
      marker: marker.status,
    };
  });
}

// ── Resume plans at restore, per harness and per marker (synthetic records) ──────────────────

/**
 * Creates one agent of `harness` in a fresh folder project and runs it once, lets `seed` write what the harness (or a
 * legacy runtime) would have recorded, then restarts and returns the native ID the relaunch resumed: null is fresh.
 */
async function resumedAfterRestart(
  harness: AgentHarness,
  seed: (input: {
    readonly directory: string;
    readonly ptyProcessId: number;
    readonly root: string;
  }) => void,
) {
  const fixtures = createFixtureWorkspace(`resume-plan-${harness}`);
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-resume-plan-'));
  try {
    const projectPath = fixtures.directory('app');
    const worktreeId = await Effect.runPromise(
      Effect.gen(function* () {
        const added = yield* (yield* WorkspaceService).registerProject({ path: projectPath });
        const worktree = (yield* (yield* ProjectRepository).listWorktrees).find(
          (row) => row.projectId === added.projectId,
        );
        if (!worktree) throw new Error('Expected the folder project to own an environment.');
        return worktree.id;
      }).pipe(Effect.provide(liveWorkspaceLayer(dataRoot, {}))),
    );
    const creationWorld = {
      ptyLaunches: [] as LaunchPtyProcessInput[],
      harnessLaunches: [] as HarnessLaunchRecord[],
    };
    await Effect.runPromise(
      Effect.gen(function* () {
        const surfaces = yield* SurfaceService;
        const surface = yield* surfaces.createSinglePaneSurface({ worktreeId, titleBase: 'Agent' });
        const bound = yield* surfaces.createPaneSession({
          worktreeId,
          create: { kind: 'agent_session', paneId: surface.paneId, harness },
        });
        if (bound.session.kind !== 'agent_session') throw new Error('Expected an agent pane.');
        const agentSessionId = bound.session.agentSessionId;
        const ptyProcessId = yield* (yield* AgentSessionService).ensureActivePtyProcess(
          agentSessionId,
        );
        const directory = (yield* AgentSessionArtifacts).paths({ agentSessionId }).directory;
        seed({ directory, ptyProcessId, root: dataRoot });
      }).pipe(Effect.provide(realSessionCreationLayer(dataRoot, creationWorld))),
    );
    // The first launch of a new session is fresh: its v2 marker carries no identity.
    assert.deepEqual(
      creationWorld.harnessLaunches.map((launch) => launch.latest),
      [null],
    );
    const restartWorld = {
      ptyLaunches: [] as LaunchPtyProcessInput[],
      harnessLaunches: [] as HarnessLaunchRecord[],
    };
    const logs = await captureStartupLogs(() =>
      Effect.runPromise(
        Effect.void.pipe(Effect.provide(realRestoreLayer(dataRoot, restartWorld)), Effect.scoped),
      ),
    );
    assert.deepEqual(logs.warn, []);
    assert.equal(restartWorld.harnessLaunches.length, 1);
    return restartWorld.harnessLaunches[0]!.latest;
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
    fixtures.cleanup();
  }
}

const hook = (directory: string, record: Parameters<typeof appendHookRecord>[1]) =>
  appendHookRecord({ directory }, record);

test('restore resumes the identity each harness recorded', async () => {
  assert.equal(
    await resumedAfterRestart('claude', ({ directory, ptyProcessId }) =>
      hook(directory, {
        harness: 'claude',
        harnessSessionId: 'claude-a',
        nativeEvent: 'UserPromptSubmit',
        recordedAt: '2026-11-29T21:00:01.000Z',
        ptyProcessId,
      }),
    ),
    'claude-a',
  );
  assert.equal(
    await resumedAfterRestart('pi', ({ directory, ptyProcessId }) =>
      hook(directory, {
        harness: 'pi',
        harnessSessionId: 'pi-a',
        nativeEvent: 'agent_start',
        recordedAt: '2026-11-29T21:00:01.000Z',
        ptyProcessId,
      }),
    ),
    'pi-a',
  );
  assert.equal(
    await resumedAfterRestart('codex', ({ directory, ptyProcessId, root }) => {
      // The rollout the `SessionStart` hook announced, with the `task_started` that confirms the thread.
      const rollout = join(root, 'codex-rollout-thread-1.jsonl');
      appendFileSync(
        rollout,
        `${JSON.stringify({
          timestamp: '2026-11-29T21:00:02.000Z',
          type: 'event_msg',
          payload: { type: 'task_started', turn_id: 'turn-1' },
        })}\n`,
      );
      hook(directory, {
        harness: 'codex',
        harnessSessionId: 'thread-1',
        nativeEvent: 'SessionStart',
        recordedAt: '2026-11-29T21:00:01.000Z',
        event: { source: 'startup', transcript_path: rollout },
        ptyProcessId,
      });
    }),
    'thread-1',
  );
});

test('restore relaunches fresh when nothing was identified, or a reset followed the identity', async () => {
  // A v2 marker and no records: never identified.
  assert.equal(await resumedAfterRestart('claude', () => {}), null);
  // `/clear` after the identity, with no prompt in the new conversation yet.
  assert.equal(
    await resumedAfterRestart('claude', ({ directory, ptyProcessId }) => {
      hook(directory, {
        harness: 'claude',
        harnessSessionId: 'claude-a',
        nativeEvent: 'UserPromptSubmit',
        recordedAt: '2026-11-29T21:00:01.000Z',
        ptyProcessId,
      });
      hook(directory, {
        harness: 'claude',
        harnessSessionId: 'claude-b',
        nativeEvent: 'SessionStart',
        recordedAt: '2026-11-29T21:00:02.000Z',
        event: { source: 'clear' },
        ptyProcessId,
      });
    }),
    null,
  );
});

test('a legacy v1 marker resumes its seed, and a v1 null seed relaunches fresh', async () => {
  const writeV1 = (directory: string, seed: string | null) => {
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      join(directory, 'harness.json'),
      `${JSON.stringify({ schemaVersion: 1, harnessSessionId: seed, updatedAt: '2026-07-09T00:00:00.000Z' })}\n`,
      { mode: 0o600 },
    );
  };
  assert.equal(
    await resumedAfterRestart('pi', ({ directory }) => writeV1(directory, 'legacy-1')),
    'legacy-1',
  );
  assert.equal(await resumedAfterRestart('pi', ({ directory }) => writeV1(directory, null)), null);
});

test('restore leaves the pane of a harness the roster does not know failed with harness_unavailable, asking no plan and launching nothing', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-restore-unknown-harness-'));
  const world = {
    ptyLaunches: [] as LaunchPtyProcessInput[],
    harnessLaunches: [] as HarnessLaunchRecord[],
    resumePlans: [] as number[],
  };
  try {
    // The integration fixture, with its restorable agent's harness one this runtime does not know: every roster
    // harness is implemented, so this is how the generic unavailable path is reached.
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* seedRestoreIntegrationRows;
        yield* (yield* RuntimeDatabase).use('test_make_agent_unknown_harness', (db) =>
          db
            .update(agentSessions)
            .set({ harness: 'gemini' as unknown as AgentHarness })
            .where(eq(agentSessions.id, 10))
            .run(),
        );
      }).pipe(Effect.provide(sessionDataLayer(dataRoot))),
    );
    const logs = await captureStartupLogs(() =>
      Effect.runPromise(
        Effect.void.pipe(Effect.provide(realRestoreLayer(dataRoot, world)), Effect.scoped),
      ),
    );
    const refused = logs.warn.find(
      ([, data]) => (data as { readonly sessionId?: unknown }).sessionId === 10,
    )?.[1] as Record<string, unknown> | undefined;
    assert.equal(refused?.outcome, 'failed');
    assert.equal(refused?.errorReason, 'harness_unavailable');
    assert.match(String(refused?.message), /harness_unavailable/);
    assert.equal(world.resumePlans.includes(10), false, 'refused before any plan');
    assert.deepEqual(
      world.harnessLaunches.map((launch) => launch.agentSessionId),
      [],
    );
    // The terminal still restores, and restore completes with its summary.
    assert.deepEqual(
      world.ptyLaunches.map((launch) => launch.command),
      ['bash'],
    );
    const summary = logs.info.at(-1)?.[1] as Record<string, number> | undefined;
    assert.equal(summary?.failed, 1);
    assert.equal(summary?.relaunched, 1);
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('restore relaunches an OpenCode pane through the shared resume path', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-restore-opencode-'));
  const world = {
    ptyLaunches: [] as LaunchPtyProcessInput[],
    harnessLaunches: [] as HarnessLaunchRecord[],
    resumePlans: [] as number[],
  };
  try {
    // The integration fixture, with its restorable agent made an OpenCode session.
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* seedRestoreIntegrationRows;
        yield* (yield* RuntimeDatabase).use('test_make_agent_opencode', (db) =>
          db
            .update(agentSessions)
            .set({ harness: 'opencode' })
            .where(eq(agentSessions.id, 10))
            .run(),
        );
      }).pipe(Effect.provide(sessionDataLayer(dataRoot))),
    );
    const logs = await captureStartupLogs(() =>
      Effect.runPromise(
        Effect.void.pipe(Effect.provide(realRestoreLayer(dataRoot, world)), Effect.scoped),
      ),
    );
    assert.equal(
      logs.warn.some(([, data]) => (data as { readonly sessionId?: unknown }).sessionId === 10),
      false,
    );
    assert.equal(world.resumePlans.includes(10), true, 'asked for a resume plan');
    assert.deepEqual(
      world.harnessLaunches.map((launch) => launch.agentSessionId),
      [10],
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('restore eagerly relaunches mixed PTY and GUI pane-bound sessions on startup', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-restore-mixed-pty-gui-'));
  const sdkRestored: number[] = [];
  const world = {
    ptyLaunches: [] as LaunchPtyProcessInput[],
    harnessLaunches: [] as HarnessLaunchRecord[],
    resumePlans: [] as number[],
    sdkSession: (input: {
      readonly executionId: string;
      readonly session: { readonly id: number; readonly harness: AgentHarness };
    }) =>
      Effect.gen(function* () {
        sdkRestored.push(input.session.id);
        const fake = yield* makeFakeLiveSdkSession({
          executionId: input.executionId,
          harness: input.session.harness,
        });
        return fake.session;
      }),
  };
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* seedRestoreIntegrationRows;
        // Turn pane-bound agent 10 into a GUI Claude session; add a second pane-bound terminal agent 15.
        yield* (yield* RuntimeDatabase).use('test_seed_mixed_pty_and_gui', (db) => {
          db.update(agentSessions)
            .set({ harness: 'claude', interfaceMode: 'gui', activePtyProcessId: null })
            .where(eq(agentSessions.id, 10))
            .run();
          db.insert(agentSessions)
            .values({
              id: 15,
              worktreeId: 1,
              harness: 'pi',
              cwd: '/repo',
              interfaceMode: 'terminal',
              activePtyProcessId: null,
              createdAt: '2026-10-01T00:00:00.000Z',
              updatedAt: '2026-10-01T00:00:00.000Z',
            })
            .run();
          db.insert(surfacePanes)
            .values({
              id: 15,
              surfaceId: 1,
              title: 'Pi Terminal',
              sortOrder: 2,
              sessionKind: 'agent_session',
              sessionId: 15,
              createdAt: '2026-10-01T00:00:00.000Z',
              updatedAt: '2026-10-01T00:00:00.000Z',
            })
            .run();
        });
        yield* (yield* AgentSessionArtifacts).initializeMarker(15);
      }).pipe(Effect.provide(sessionDataLayer(dataRoot))),
    );

    assert.equal(isSdkExecutionInterruptedByRuntime({ interfaceMode: 'gui' }), true);
    assert.equal(isSdkExecutionInterruptedByRuntime({ interfaceMode: 'terminal' }), false);

    const logs = await captureStartupLogs(() =>
      Effect.runPromise(
        Effect.void.pipe(Effect.provide(realRestoreLayer(dataRoot, world)), Effect.scoped),
      ),
    );

    // GUI pane 10 restored via ControllerRegistry SDK execution; terminal pane 15 restored via PTY.
    assert.deepEqual(sdkRestored, [10]);
    assert.equal(
      world.harnessLaunches.some((launch) => launch.agentSessionId === 15),
      true,
    );
    assert.equal(
      world.harnessLaunches.some((launch) => launch.agentSessionId === 10),
      false,
    );
    const summary = logs.info.at(-1)?.[1] as Record<string, number> | undefined;
    assert.equal(summary?.failed, 0);
    assert.equal(summary?.relaunched, 3);
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});
