import assert from 'node:assert/strict';
import test from 'node:test';

import { Effect } from 'effect';

import { CommandService } from '../../commands/index.js';
import { AgentSessionService, SurfaceService } from '../../environment/index.js';
import { InternalEvents, RuntimeEvents } from '../../platform/events/index.js';
import { Git } from '../../platform/git/index.js';
import { DataDirectory } from '../../platform/persistence/index.js';
import { ProjectRepository } from '../../projects/index.js';
import { PtyService } from '../../pty-processes/index.js';
import { WorktreeDeleteDiagnosticsReader } from '../delete-diagnostics.js';
import { WorkspaceService } from '../service.js';
import { WorktreeSetupRepository } from '../setup/repository.js';
import { WorktreeSetupService } from '../setup/service.js';
import { StateFile, stateFromActiveContext } from '../state-file.js';
import { NoDeletionParticipants } from '../testing.js';
import {
  featureWorktree,
  git,
  project,
  repositoryWith,
  repositoryWithWorktrees,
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

test('active context persistence validates before writing state', async () => {
  let writeCalls = 0;
  const stateFile = stateFileWithWriteCounter(() => {
    writeCalls += 1;
  });
  const repository = repositoryWith({ project: null, worktree });

  await assert.rejects(
    Effect.runPromise(
      Effect.gen(function* () {
        const workspace = yield* WorkspaceService;
        return yield* workspace.setActiveContext({
          activeContext: { projectId: project.id, worktreeId: worktree.id },
          revision: 1,
        });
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
    ),
  );

  assert.equal(writeCalls, 0);
});

test('valid active context persistence writes after validation', async () => {
  let writeCalls = 0;
  const stateFile = stateFileWithWriteCounter(() => {
    writeCalls += 1;
  });
  const repository = repositoryWith({ project, worktree });

  const output = await Effect.runPromise(
    Effect.gen(function* () {
      const workspace = yield* WorkspaceService;
      return yield* workspace.setActiveContext({
        activeContext: { projectId: project.id, worktreeId: worktree.id },
        revision: 1,
      });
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

  assert.equal(writeCalls, 1);
  assert.deepEqual(output.activeContext, { projectId: project.id, worktreeId: worktree.id });
});

test('active context persistence publishes internal activation changes for accepted transitions', async () => {
  const previous = { ...featureWorktree, id: 11 };
  const stateFile = stateFileWithWriteCounter(
    () => {},
    stateFromActiveContext(project.id, previous.id, 1),
  );
  const repository = repositoryWithWorktrees({
    project,
    worktrees: [worktree, previous],
  });
  const events: unknown[] = [];
  const internalEvents = {
    ...testInternalEvents,
    publish: (event: unknown) =>
      Effect.sync(() => {
        events.push(event);
      }),
  } satisfies InternalEvents['Service'];

  await Effect.runPromise(
    Effect.gen(function* () {
      const workspace = yield* WorkspaceService;
      return yield* workspace.setActiveContext({
        activeContext: { projectId: project.id, worktreeId: worktree.id },
        revision: 2,
      });
    }).pipe(
      Effect.provide(WorkspaceService.layerNoDeps),
      Effect.provide(NoDeletionParticipants),
      Effect.provideService(CommandService, testCommandService),
      Effect.provideService(PtyService, testPtyService),
      Effect.provideService(InternalEvents, internalEvents),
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

  assert.deepEqual(events, [
    {
      type: 'worktree_activation_change',
      previousWorktreeId: previous.id,
      nextWorktreeId: worktree.id,
      cause: 'active_context_changed',
    },
  ]);
});
