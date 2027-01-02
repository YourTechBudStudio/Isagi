import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Effect, Schema, Stream } from 'effect';

import { workspaceSnapshotSchema } from '@isagi/shared/contracts';

import { CommandService } from '../../commands/index.js';
import { AgentSessionService, SurfaceService } from '../../environment/index.js';
import { InternalEvents, RuntimeEvents } from '../../platform/events/index.js';
import { Git, GitCommandError } from '../../platform/git/index.js';
import { DataDirectory } from '../../platform/persistence/index.js';
import { makeTestDataDirectory } from '../../platform/persistence/testing.js';
import { ProjectRepository } from '../../projects/index.js';
import type { ProjectRow, WorktreeRow } from '../../projects/index.js';
import { prunedWorktreeIds } from '../../projects/testing.js';
import { PtyService } from '../../pty-processes/index.js';
import { WorktreeDeleteDiagnosticsReader } from '../delete-diagnostics.js';
import { WorkspaceService } from '../service.js';
import { WorktreeSetupRepository } from '../setup/repository.js';
import { WorktreeSetupService } from '../setup/service.js';
import { buildWorkspaceSnapshot, FOLDER_ENVIRONMENT_TITLE } from '../snapshot.js';
import { StateFile, stateFromActiveContext, type WorkspaceState } from '../state-file.js';
import { NoDeletionParticipants } from '../testing.js';
import { testAgentSessionService, testWorktreeDeleteDiagnostics } from './test-support.js';

const testWorktreeSetup = {
  preflight: (candidate: ProjectRow) =>
    Effect.succeed({ projectId: candidate.id, status: 'not_configured' as const, summary: [] }),
  updateTrust: (input: {
    readonly project: ProjectRow;
    readonly request: { readonly action: string; readonly hash?: string };
  }) =>
    Effect.succeed({
      projectId: input.project.id,
      status:
        input.request.action === 'disable_hooks' ? ('disabled' as const) : ('trusted' as const),
      ...(input.request.action === 'disable_hooks' ? {} : { hash: input.request.hash ?? '' }),
    }),
  validateTrustForOpen: () => Effect.succeed({ status: 'not_configured' as const }),
} satisfies WorktreeSetupService['Service'];

const testWorktreeSetupRepository = {
  findTrust: () => Effect.succeed(null),
  setTrustedHash: () => Effect.void,
  disableHooks: () => Effect.void,
  createRunWithSteps: () => Effect.succeed(1),
  listRunSteps: () => Effect.succeed([]),
} satisfies WorktreeSetupRepository['Service'];

const testSurfaceService = {
  findSurface: () => Effect.succeed(null),
  listWorkspaceSurfaceMetadata: Effect.succeed([]),
  listEnvironmentFocusStates: Effect.succeed([]),
  listDurableSessions: Effect.succeed({ sessions: [] }),
  restorePaneBoundSessions: Effect.die('session restore is not used by workspace snapshot tests'),
  getSurfaceDetail: () => Effect.die('surface detail is not used by workspace snapshot tests'),
  renameSurface: () => Effect.die('surface rename is not used by workspace snapshot tests'),
  deleteSurface: () => Effect.die('surface delete is not used by workspace snapshot tests'),
  deleteSurfacePane: () =>
    Effect.die('surface pane delete is not used by workspace snapshot tests'),
  createSurface: () => Effect.die('surface creation is not used by workspace tests'),
  splitPane: () => Effect.die('surface split is not used by workspace tests'),
  startPane: () => Effect.die('surface pane start is not used by workspace tests'),
  setSplitWeights: () => Effect.die('surface layout update is not used by workspace tests'),
  createPaneSession: () => Effect.die('surface pane session create is not used by workspace tests'),
  claimPaneSession: () => Effect.die('surface pane session claim is not used by workspace tests'),
  createSinglePaneSurface: () => Effect.die('surface creation is not used by workspace tests'),
  createEmptySurface: () => Effect.die('surface creation is not used by workspace tests'),
  setWorktreeEnvironmentFocus: () => Effect.die('surface focus is not used by workspace tests'),
  requestFocus: () => Effect.die('surface focus request is not used here'),
  moveSurfaceOrder: () => Effect.die('surface reorder is not used by workspace tests'),
  openEditor: () => Effect.die('openEditor is not used by workspace tests'),
  openBrowser: () => Effect.die('openBrowser is not used by workspace tests'),
  openBrowserForUrl: () => Effect.die('openBrowserForUrl is not used by workspace tests'),
  promoteBrowserArtifact: () => Effect.die('promoteBrowserArtifact is not used by workspace tests'),
  openBrowserPopup: () => Effect.die('openBrowserPopup is not used by workspace tests'),
  listBrowsers: () => Effect.die('listBrowsers is not used by workspace tests'),
  getBrowserInfo: () => Effect.die('getBrowserInfo is not used by workspace tests'),
  closeBrowser: () => Effect.die('closeBrowser is not used by workspace tests'),
  closeBrowserPopupSession: () =>
    Effect.die('closeBrowserPopupSession is not used by workspace tests'),
} satisfies SurfaceService['Service'];

const testCommandService = {
  listForWorktree: () => Effect.die('command list is not used by workspace snapshot tests'),
  readLogMetadata: () => Effect.die('command log metadata is not used by workspace snapshot tests'),
  readLogs: () => Effect.die('command logs are not used by workspace snapshot tests'),
  run: () => Effect.die('command run is not used by workspace snapshot tests'),
  spawn: () => Effect.die('command spawn is not used by workspace snapshot tests'),
  stop: () => Effect.die('command stop is not used by workspace snapshot tests'),
  restart: () => Effect.die('command restart is not used by workspace snapshot tests'),
  delete: () => Effect.die('command delete is not used by workspace snapshot tests'),
  runPostCreateLifecycle: () => Effect.void,
  cleanupBeforeWorktreeDelete: () => Effect.void,
  cleanupBeforeWorktreePrune: () => Effect.void,
} satisfies CommandService['Service'];

const testPtyService = {
  allocateLaunch: () => Effect.die('pty allocateLaunch is not used'),
  readLogTail: () => Effect.die('readLogTail is not used'),
  launch: () => Effect.die('pty launch is not used by workspace snapshot tests'),
  getAttachmentPlan: () =>
    Effect.die('pty attachment planning is not used by workspace snapshot tests'),
  attach: () => Effect.die('pty attach is not used by workspace snapshot tests'),
  replay: () => Effect.die('pty replay is not used by workspace snapshot tests'),
  write: () => Effect.die('pty write is not used by workspace snapshot tests'),
  writeInput: () => Effect.die('pty write input is not used by workspace snapshot tests'),
  resize: () => Effect.die('pty resize is not used by workspace snapshot tests'),
  kill: () => Effect.succeed('terminated_live' as const),
  terminate: () => Effect.succeed('terminated_live' as const),
  escalateTermination: () => Effect.succeed(false),
  escalateAllTerminations: Effect.void,
  terminateMany: () => Effect.die('pty terminateMany is not used by workspace snapshot tests'),
  findProcess: () => Effect.die('pty findProcess is not used by workspace snapshot tests'),
  pin: () => Effect.void,
  unpin: () => Effect.void,
  cleanupProcess: () => Effect.die('pty cleanupProcess is not used'),
  isPinned: () => Effect.succeed(false),
  programStatusSnapshot: () => Effect.succeed(null),
} satisfies PtyService['Service'];

const testInternalEvents = {
  publish: () => Effect.void,
  subscribe: () => Effect.succeed(Stream.never),
} satisfies InternalEvents['Service'];

const testRuntimeEvents = {
  publish: () => Effect.void,
  subscribe: Effect.succeed(Stream.never),
} satisfies RuntimeEvents['Service'];

const project: ProjectRow = {
  id: 1,
  name: 'Isagi',
  rootPath: '/repo/isagi',
  kind: 'git',
  status: 'present',
  createdAt: '2026-06-04T00:00:00.000Z',
  updatedAt: '2026-06-04T00:00:00.000Z',
  lastSeenAt: '2026-06-04T00:00:00.000Z',
  missingReason: null,
};

const testDataDirectory = makeTestDataDirectory('/tmp/isagi-test');

const worktreeBase = {
  id: 10,
  projectId: project.id,
  path: '/repo/isagi',
  branch: 'main',
  head: 'abc123456789',
  createdAt: '2026-06-04T00:00:00.000Z',
  updatedAt: '2026-06-04T00:00:00.000Z',
  firstSeenAt: '2026-06-04T00:00:00.000Z',
  lastSeenAt: '2026-06-04T00:00:00.000Z',
} satisfies WorktreeRow;

test('workspace snapshots serialize worktrees for present projects', () => {
  const snapshot = buildWorkspaceSnapshot([project], [worktreeBase]);

  assert.equal(snapshot.projects[0]?.worktrees[0]?.id, worktreeBase.id);
  assert.equal('commands' in snapshot.projects[0]!.worktrees[0]!, false);
  assert.doesNotThrow(() => Schema.decodeUnknownSync(workspaceSnapshotSchema)(snapshot));
});

/**
 * A folder project's one environment is named by the product, not derived from
 * Git. The Git projections below it are asserted in the same test so a change
 * that made every environment `folder` could not pass.
 */
test('a folder project titles its single environment folder and fabricates no Git facts', () => {
  const folder = { ...project, id: 2, name: 'notes', kind: 'folder' as const, rootPath: '/notes' };
  const environment = {
    ...worktreeBase,
    id: 20,
    projectId: folder.id,
    path: '/notes',
    branch: null,
    head: null,
  } satisfies WorktreeRow;

  const snapshot = buildWorkspaceSnapshot([folder, project], [environment, worktreeBase]);

  const projected = snapshot.projects[0]?.worktrees[0];
  assert.equal(projected?.title, FOLDER_ENVIRONMENT_TITLE);
  assert.equal(projected?.title, 'folder');
  assert.equal(projected?.branch, null);
  assert.equal(projected?.head, null);
  assert.equal(projected?.isRoot, true);
  // Unchanged for Git: the branch still names the environment.
  assert.equal(snapshot.projects[1]?.worktrees[0]?.title, 'main');
  assert.doesNotThrow(() => Schema.decodeUnknownSync(workspaceSnapshotSchema)(snapshot));
});

/**
 * Hiding and deleting are different things. A missing folder project projects no
 * environments, but nothing in this phase removes the durable row — the caller
 * still holds it, and phase 08's recovery depends on it still being there.
 */
test('a missing folder project hides its environment without the row disappearing', () => {
  const folder = {
    ...project,
    id: 2,
    name: 'notes',
    kind: 'folder' as const,
    rootPath: '/notes',
    status: 'missing' as const,
    missingReason: 'Project path not found: /notes',
  };
  const environment = {
    ...worktreeBase,
    id: 20,
    projectId: folder.id,
    path: '/notes',
    branch: null,
    head: null,
  } satisfies WorktreeRow;
  const rows = [environment];

  const snapshot = buildWorkspaceSnapshot([folder], rows);

  assert.equal(snapshot.projects[0]?.status, 'missing');
  assert.deepEqual(snapshot.projects[0]?.worktrees, []);
  assert.deepEqual(rows, [environment]);
  assert.doesNotThrow(() => Schema.decodeUnknownSync(workspaceSnapshotSchema)(snapshot));
});

test('workspace snapshots pin the derived root first without resorting the other worktrees', () => {
  const feature = { ...worktreeBase, id: 11, path: '/repo/isagi-feature', branch: 'feature/one' };
  const chore = { ...worktreeBase, id: 12, path: '/repo/isagi-chore', branch: 'chore/two' };

  // Rows arrive with the root in the middle and the non-roots deliberately not
  // in identifier order, so a re-sort would be visible.
  const snapshot = buildWorkspaceSnapshot([project], [chore, worktreeBase, feature]);

  assert.deepEqual(
    snapshot.projects[0]?.worktrees.map((worktree) => worktree.id),
    [worktreeBase.id, chore.id, feature.id],
  );
  assert.equal(snapshot.projects[0]?.worktrees[0]?.isRoot, true);
  assert.doesNotThrow(() => Schema.decodeUnknownSync(workspaceSnapshotSchema)(snapshot));
});

/**
 * Project kind is a required wire fact on every project, of either kind and in
 * either status. These assert the production builder actually projects it and
 * that the shared schema rejects a snapshot that omits it or spells it wrong —
 * the runtime and the web ship together, so an absent kind is a broken build,
 * never something a client should tolerate.
 */
test('workspace snapshots carry project kind for both kinds in both statuses', () => {
  const folder = {
    ...project,
    id: 2,
    name: 'notes',
    rootPath: '/work/notes',
    kind: 'folder',
  } satisfies ProjectRow;
  const folderEnvironment = {
    ...worktreeBase,
    id: 20,
    projectId: folder.id,
    path: folder.rootPath,
    branch: null,
    head: null,
  } satisfies WorktreeRow;
  const missingFolder = {
    ...folder,
    id: 3,
    status: 'missing',
    missingReason: 'The folder is not on disk.',
  } satisfies ProjectRow;
  const missingGit = {
    ...project,
    id: 4,
    status: 'missing',
    missingReason: 'The repository is not on disk.',
  } satisfies ProjectRow;

  const snapshot = buildWorkspaceSnapshot(
    [project, folder, missingFolder, missingGit],
    [worktreeBase, folderEnvironment],
  );

  assert.deepEqual(
    snapshot.projects.map((candidate) => [candidate.status, candidate.kind]),
    [
      ['present', 'git'],
      ['present', 'folder'],
      ['missing', 'folder'],
      ['missing', 'git'],
    ],
  );
  // A folder environment is an ordinary branchless row whose path is the project
  // root, so the existing derived root-ness applies to it unchanged.
  assert.equal(snapshot.projects[1]?.worktrees[0]?.isRoot, true);
  assert.equal(snapshot.projects[1]?.worktrees[0]?.branch, null);
  assert.doesNotThrow(() => Schema.decodeUnknownSync(workspaceSnapshotSchema)(snapshot));
});

test('the workspace snapshot schema rejects a project whose kind is absent or unknown', () => {
  const valid = buildWorkspaceSnapshot([project], [worktreeBase]);
  // Guards the two negative cases below from passing for some unrelated reason.
  assert.doesNotThrow(() => Schema.decodeUnknownSync(workspaceSnapshotSchema)(valid));

  const [encoded] = valid.projects;
  assert.ok(encoded);
  const { kind: _omitted, ...withoutKind } = encoded;

  assert.throws(() =>
    Schema.decodeUnknownSync(workspaceSnapshotSchema)({ projects: [withoutKind] }),
  );
  assert.throws(() =>
    Schema.decodeUnknownSync(workspaceSnapshotSchema)({
      projects: [{ ...withoutKind, kind: 'repository' }],
    }),
  );
});

test('workspace snapshots preserve worktree order when no worktree is the project root', () => {
  const feature = { ...worktreeBase, id: 11, path: '/repo/isagi-feature', branch: 'feature/one' };
  const chore = { ...worktreeBase, id: 12, path: '/repo/isagi-chore', branch: 'chore/two' };

  const snapshot = buildWorkspaceSnapshot(
    [{ ...project, rootPath: '/repo/isagi-relocated' }],
    [chore, feature],
  );

  assert.deepEqual(
    snapshot.projects[0]?.worktrees.map((worktree) => worktree.id),
    [chore.id, feature.id],
  );
});

test('workspace snapshots include surface rail metadata, pane summaries, and active focus ids', () => {
  const snapshot = buildWorkspaceSnapshot(
    [project],
    [worktreeBase],
    [
      {
        id: 101,
        worktreeId: worktreeBase.id,
        title: 'Pi',
        panes: [
          { id: 1001, kind: 'agent_session', harness: 'pi' },
          { id: 1002, kind: 'terminal_session' },
        ],
        sortOrder: 0,
      },
      {
        id: 102,
        worktreeId: worktreeBase.id,
        title: 'Editor',
        panes: [{ id: 1003, kind: 'editor_context' }],
        sortOrder: 1,
      },
    ],
    [{ worktreeId: worktreeBase.id, activeSurfaceId: 101, activePaneId: 1002 }],
  );

  assert.deepEqual(snapshot.projects[0]?.worktrees[0]?.surfaces, [
    {
      id: 101,
      title: 'Pi',
      activePaneId: 1002,
      panes: [
        { id: 1001, kind: 'agent_session', harness: 'pi' },
        { id: 1002, kind: 'terminal_session' },
      ],
    },
    {
      id: 102,
      title: 'Editor',
      activePaneId: null,
      panes: [{ id: 1003, kind: 'editor_context' }],
    },
  ]);
  assert.equal(snapshot.projects[0]?.worktrees[0]?.activeSurfaceId, 101);
  assert.doesNotThrow(() => Schema.decodeUnknownSync(workspaceSnapshotSchema)(snapshot));
});

test('workspace snapshots clear surface activePaneId when focused pane is not in surface panes', () => {
  const snapshot = buildWorkspaceSnapshot(
    [project],
    [worktreeBase],
    [
      {
        id: 101,
        worktreeId: worktreeBase.id,
        title: 'Agent',
        panes: [{ id: 1001, kind: 'agent_session', harness: 'claude' }],
        sortOrder: 0,
      },
    ],
    [{ worktreeId: worktreeBase.id, activeSurfaceId: 101, activePaneId: 9999 }],
  );

  assert.equal(snapshot.projects[0]?.worktrees[0]?.surfaces[0]?.activePaneId, null);
});

test('workspace reconciliation prunes every undiscovered worktree row', () => {
  assert.deepEqual(
    prunedWorktreeIds({
      discovered: [{ path: '/repo/isagi' }],
      existing: [
        { id: 10, path: '/repo/isagi' },
        { id: 11, path: '/repo/isagi-feature' },
        { id: 12, path: '/repo/isagi-stale-root' },
      ],
    }),
    [11, 12],
  );
});

test('workspace reads known rows without reconciling Git state', async () => {
  const projectRoot = mkdtempSync(join(tmpdir(), 'isagi-project-'));
  let currentProject: ProjectRow = { ...project, rootPath: projectRoot };
  let reconcileCalls = 0;
  let state: WorkspaceState = stateFromActiveContext(project.id, worktreeBase.id);
  const worktrees: readonly WorktreeRow[] = [
    { ...worktreeBase, path: projectRoot },
    {
      ...worktreeBase,
      id: 11,
      path: join(projectRoot, '../isagi-feature'),
      branch: 'feature/kept',
    },
  ];

  const repository = {
    findProject: (projectId) =>
      Effect.succeed(projectId === currentProject.id ? currentProject : null),
    findProjectByRootPath: () => Effect.succeed(currentProject),
    findWorktree: (worktreeId) =>
      Effect.succeed(worktrees.find((worktree) => worktree.id === worktreeId) ?? null),
    findProjectWorktree: (lookup) =>
      Effect.succeed(
        worktrees.find(
          (worktree) =>
            worktree.projectId === lookup.projectId && worktree.id === lookup.worktreeId,
        ) ?? null,
      ),
    findProjectRootWorktree: (lookup) =>
      Effect.succeed(
        worktrees.find(
          (worktree) =>
            worktree.projectId === lookup.projectId && worktree.path === lookup.rootPath,
        ) ?? null,
      ),
    findProjectWorktreeByBranch: (lookup) =>
      Effect.succeed(
        worktrees.find(
          (worktree) =>
            worktree.projectId === lookup.projectId && worktree.branch === lookup.branch,
        ) ?? null,
      ),
    findProjectWorktreeByPath: (lookup) =>
      Effect.succeed(
        worktrees.find(
          (worktree) => worktree.projectId === lookup.projectId && worktree.path === lookup.path,
        ) ?? null,
      ),
    deleteProject: () => Effect.succeed(false),
    deleteWorktree: () => Effect.succeed(false),
    createProject: () => Effect.succeed(project),
    listProjects: Effect.sync(() => [currentProject]),
    listWorktrees: Effect.succeed([...worktrees]),
    reconcileProjectWorktrees: () =>
      Effect.sync(() => {
        reconcileCalls += 1;
        return { added: [], missing: [] };
      }),
    restoreProjectAtRootPath: (input) =>
      Effect.sync(() => {
        currentProject = { ...currentProject, rootPath: input.rootPath, status: 'present' };
        return { added: [], missing: [] };
      }),
    setProjectStatus: (input) =>
      Effect.sync(() => {
        currentProject = {
          ...currentProject,
          status: input.status,
          missingReason: input.missingReason ?? null,
        };
      }),
    moveProjectOrder: () => Effect.die('project reorder is not used by workspace snapshot tests'),
    moveProjectWorktreeOrder: () =>
      Effect.die('worktree reorder is not used by workspace snapshot tests'),
  } satisfies ProjectRepository['Service'];

  const git = {
    run: (args: readonly string[], options: { readonly cwd?: string | undefined } = {}) =>
      Effect.fail(
        new GitCommandError({
          args,
          cause: new Error('Git failed'),
          cwd: options.cwd,
          failure: { kind: 'exited', exitCode: 128 },
          stderr: 'fatal: not a git repository',
        }),
      ),
  };

  const stateFile = {
    read: Effect.sync(() => state),
    write: (nextState: WorkspaceState) =>
      Effect.sync(() => {
        state = nextState;
      }),
    writeActiveContextIfFresh: (input: {
      readonly activeProjectId: number | null;
      readonly activeWorktreeId: number | null;
      readonly revision: number;
    }) =>
      Effect.sync(() => {
        if (input.revision > state.workspace.activeContextRevision) {
          state = stateFromActiveContext(
            input.activeProjectId,
            input.activeWorktreeId,
            input.revision,
          );
        }
        return state;
      }),
  };

  const originalConsoleError = console.error;
  console.error = () => {};

  try {
    const snapshot = await Effect.runPromise(
      Effect.gen(function* () {
        const service = yield* WorkspaceService;
        return yield* service.get;
      }).pipe(
        Effect.provide(WorkspaceService.layerNoDeps),
        Effect.provide(NoDeletionParticipants),
        Effect.provideService(CommandService, testCommandService),
        Effect.provideService(PtyService, testPtyService),
        Effect.provideService(InternalEvents, testInternalEvents),
        Effect.provideService(RuntimeEvents, testRuntimeEvents),
        Effect.provideService(ProjectRepository, repository),
        Effect.provideService(WorktreeDeleteDiagnosticsReader, testWorktreeDeleteDiagnostics),
        Effect.provideService(SurfaceService, testSurfaceService),
        Effect.provideService(AgentSessionService, testAgentSessionService),
        Effect.provideService(StateFile, stateFile),
        Effect.provideService(Git, git),
        Effect.provideService(DataDirectory, testDataDirectory),
        Effect.provideService(WorktreeSetupService, testWorktreeSetup),
        Effect.provideService(WorktreeSetupRepository, testWorktreeSetupRepository),
      ),
    );

    assert.equal(reconcileCalls, 0);
    assert.equal(snapshot.projects[0]?.status, 'present');
    assert.equal(worktrees.length, 2);
  } finally {
    console.error = originalConsoleError;
    rmSync(projectRoot, { recursive: true, force: true });
  }
});
