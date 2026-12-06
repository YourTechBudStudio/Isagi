import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';

import { Effect } from 'effect';

import { CommandService } from '../../commands/index.js';
import { AgentSessionService, SurfaceService } from '../../environment/index.js';
import { InternalEvents, RuntimeEvents } from '../../platform/events/index.js';
import { Git } from '../../platform/git/index.js';
import { DataDirectory } from '../../platform/persistence/index.js';
import { ProjectRepository } from '../../projects/index.js';
import type { ProjectRow } from '../../projects/index.js';
import { PtyService } from '../../pty-processes/index.js';
import { WorktreeDeleteDiagnosticsReader } from '../delete-diagnostics.js';
import { WorkspaceError } from '../errors.js';
import { WorkspaceService } from '../service.js';
import { WorktreeSetupRepository } from '../setup/repository.js';
import { WorktreeSetupService } from '../setup/service.js';
import { StateFile } from '../state-file.js';
import { NoDeletionParticipants } from '../testing.js';
import {
  git,
  project,
  repositoryWith,
  stateFileWithWriteCounter,
  testCommandService,
  testDataDirectory,
  testInternalEvents,
  testRuntimeEvents,
  testPtyService,
  testWorktreeDeleteDiagnostics,
  testAgentSessionService,
  testSurfaceService,
  testWorktreeSetup,
  testWorktreeSetupRepository,
  worktree,
} from './test-support.js';

test('project deletion does not touch frontend-owned active context persistence', async () => {
  let writeCalls = 0;
  let deleteCalls = 0;
  const stateFile = stateFileWithWriteCounter(() => {
    writeCalls += 1;
  });
  const repository = {
    ...repositoryWith({ project, worktree }),
    deleteProject: (projectId: number) =>
      Effect.sync(() => {
        deleteCalls += 1;
        return projectId === project.id;
      }),
  } satisfies ProjectRepository['Service'];

  const output = await Effect.runPromise(
    Effect.gen(function* () {
      const workspace = yield* WorkspaceService;
      return yield* workspace.deleteProject(project.id);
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

  assert.deepEqual(output, { projectId: project.id, deleted: true });
  assert.equal(deleteCalls, 1);
  assert.equal(writeCalls, 0);
});

test('project relocation rejects projects that are not missing before touching git', async () => {
  let gitCalls = 0;
  const repository = repositoryWith({ project, worktree });
  const stateFile = stateFileWithWriteCounter(() => {});
  const quietGit = {
    run: () =>
      Effect.sync(() => {
        gitCalls += 1;
        return { stdout: '', stderr: '' };
      }),
  } satisfies Git['Service'];

  const error = await Effect.runPromise(
    Effect.flip(
      Effect.gen(function* () {
        const workspace = yield* WorkspaceService;
        return yield* workspace.relocateProject({ projectId: project.id, path: '/repo/elsewhere' });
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
        Effect.provideService(Git, quietGit),
        Effect.provideService(DataDirectory, testDataDirectory),
        Effect.provideService(WorktreeSetupService, testWorktreeSetup),
        Effect.provideService(WorktreeSetupRepository, testWorktreeSetupRepository),
      ),
    ),
  );

  assert.ok(error instanceof WorkspaceError);
  assert.equal(error.code, 'project_not_missing');
  assert.equal(gitCalls, 0);
});

test('project relocation restores the same project id and reconciles discovered worktrees', async () => {
  const projectRoot = realpathSync(mkdtempSync(join(tmpdir(), 'isagi-relocated-project-')));
  mkdirSync(join(projectRoot, '.git'));
  const missingProject: ProjectRow = {
    ...project,
    rootPath: '/repo/missing-isagi',
    status: 'missing',
    lastSeenAt: null,
    missingReason: 'Project path not found: /repo/missing-isagi',
  };
  let restoredRootPath: string | null = null;
  let restoredProjectId: number | null = null;
  const repository = {
    ...repositoryWith({ project: missingProject, worktree: null }),
    findProjectByRootPath: () => Effect.succeed(null),
    restoreProjectAtRootPath: (input) =>
      Effect.sync(() => {
        restoredProjectId = input.projectId;
        restoredRootPath = input.rootPath;
        return { added: [{ id: worktree.id, path: input.rootPath, branch: 'main' }], missing: [] };
      }),
  } satisfies ProjectRepository['Service'];
  const stateFile = stateFileWithWriteCounter(() => {});
  const relocationGit = {
    run: (args: readonly string[]) =>
      Effect.sync(() => {
        const command = args.join(' ');
        if (command.endsWith('rev-parse --is-bare-repository')) {
          return { stdout: 'false\n', stderr: '' };
        }
        if (command.endsWith('rev-parse --show-toplevel')) {
          return { stdout: `${projectRoot}\n`, stderr: '' };
        }
        if (command.endsWith('rev-parse --git-common-dir')) {
          return { stdout: '.git\n', stderr: '' };
        }
        if (command.endsWith('worktree list --porcelain')) {
          return {
            stdout: `worktree ${projectRoot}\nHEAD abc123456789\nbranch refs/heads/main\n`,
            stderr: '',
          };
        }
        return { stdout: '', stderr: '' };
      }),
  } satisfies Git['Service'];

  try {
    const output = await Effect.runPromise(
      Effect.gen(function* () {
        const workspace = yield* WorkspaceService;
        return yield* workspace.relocateProject({ projectId: project.id, path: projectRoot });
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
        Effect.provideService(Git, relocationGit),
        Effect.provideService(DataDirectory, testDataDirectory),
        Effect.provideService(WorktreeSetupService, testWorktreeSetup),
        Effect.provideService(WorktreeSetupRepository, testWorktreeSetupRepository),
      ),
    );

    assert.equal(restoredProjectId, project.id);
    assert.equal(restoredRootPath, projectRoot);
    assert.deepEqual(output, {
      projectId: project.id,
      findings: [
        { kind: 'project_restored', projectId: project.id, path: projectRoot },
        {
          kind: 'worktree_added',
          projectId: project.id,
          worktreeId: worktree.id,
          path: projectRoot,
          branch: 'main',
        },
      ],
    });
  } finally {
    rmSync(projectRoot, { recursive: true, force: true });
  }
});

test('registering a new project reconciles the created row without a follow-up lookup', async () => {
  const projectRoot = realpathSync(mkdtempSync(join(tmpdir(), 'isagi-registered-project-')));
  mkdirSync(join(projectRoot, '.git'));
  const created: ProjectRow = { ...project, id: 42, rootPath: projectRoot };
  let createInput: { name: string; rootPath: string; kind: string } | null = null;
  let reconciledProjectId: number | null = null;
  const repository = {
    ...repositoryWith({ project: null, worktree: null }),
    // The point of the assertion: registration must reconcile the row
    // `createProject` returned. Re-reading it would be an extra query whose
    // null case silently skipped reconciliation.
    findProject: () => Effect.die('registration must not re-read the project it just created'),
    findProjectByRootPath: () => Effect.succeed(null),
    createProject: (input) =>
      Effect.sync(() => {
        createInput = { ...input };
        return created;
      }),
    reconcileProjectWorktrees: (input) =>
      Effect.sync(() => {
        reconciledProjectId = input.projectId;
        return { added: [], missing: [] };
      }),
  } satisfies ProjectRepository['Service'];
  const registrationGit = {
    run: (args: readonly string[]) =>
      Effect.sync(() => {
        const command = args.join(' ');
        if (command.endsWith('rev-parse --is-bare-repository')) {
          return { stdout: 'false\n', stderr: '' };
        }
        if (command.endsWith('rev-parse --show-toplevel')) {
          return { stdout: `${projectRoot}\n`, stderr: '' };
        }
        if (command.endsWith('rev-parse --git-common-dir')) {
          return { stdout: '.git\n', stderr: '' };
        }
        if (command.endsWith('worktree list --porcelain')) {
          return {
            stdout: `worktree ${projectRoot}\nHEAD abc123456789\nbranch refs/heads/main\n`,
            stderr: '',
          };
        }
        return { stdout: '', stderr: '' };
      }),
  } satisfies Git['Service'];

  try {
    const output = await Effect.runPromise(
      Effect.gen(function* () {
        const workspace = yield* WorkspaceService;
        return yield* workspace.registerProject({ path: projectRoot });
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
        Effect.provideService(
          StateFile,
          stateFileWithWriteCounter(() => {}),
        ),
        Effect.provideService(Git, registrationGit),
        Effect.provideService(DataDirectory, testDataDirectory),
        Effect.provideService(WorktreeSetupService, testWorktreeSetup),
        Effect.provideService(WorktreeSetupRepository, testWorktreeSetupRepository),
      ),
    );

    // A validated Git root is still registered as a Git project; classification
    // arrives in phase 05.
    assert.deepEqual(createInput, {
      name: basename(projectRoot),
      rootPath: projectRoot,
      kind: 'git',
    });
    assert.equal(reconciledProjectId, created.id);
    // The add response stays minimal: no snapshot, no reconciliation findings.
    assert.deepEqual(output, { projectId: created.id, alreadyExisted: false });
  } finally {
    rmSync(projectRoot, { recursive: true, force: true });
  }
});
