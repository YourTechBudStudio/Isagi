import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Effect, Result } from 'effect';

import { WorkspaceService } from '../service.js';
import { runWithLiveWorkspace } from './live-workspace-support.js';
import { recordingRuntimeEvents } from './test-support.js';

function initGitRepo(root: string): string {
  mkdirSync(root, { recursive: true });
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  execFileSync('git', ['init', '-b', 'main'], { cwd: root, env });
  writeFileSync(join(root, 'README.md'), 'hello\n');
  execFileSync('git', ['add', 'README.md'], { cwd: root, env });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: root, env });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, env, encoding: 'utf8' }).trim();
}

test('WorkspaceService publishes workspace_changed once per committed structural mutation and never on rejection or non-structural calls', async () => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'isagi-workspace-changed-')));
  const repoA = join(scratch, 'repo-a');
  const repoB = join(scratch, 'repo-b');
  const repoBMoved = join(scratch, 'repo-b-moved');
  const detachedDir = join(scratch, 'detached-checkout');
  const headA = initGitRepo(repoA);
  initGitRepo(repoB);

  const bus = recordingRuntimeEvents();
  const countEvents = () => bus.published.filter((e) => e.type === 'workspace_changed').length;

  try {
    await runWithLiveWorkspace(
      'workspace-changed-events',
      {
        runtimeEvents: bus.service,
        commands: {
          runPostCreateLifecycle: () => Effect.void,
          cleanupBeforeWorktreeDelete: () => Effect.void,
        },
      },
      Effect.gen(function* () {
        const workspace = yield* WorkspaceService;

        // Non-structural: publishRestoredActivation -> 0 events
        yield* workspace.publishRestoredActivation;
        assert.equal(countEvents(), 0);

        // 1. registerProject -> +1
        const projectA = yield* workspace.registerProject({ path: repoA });
        assert.equal(countEvents(), 1);

        // Rejected registerProject (nonexistent path) -> +0
        const rejectedAdd = yield* workspace
          .registerProject({ path: join(scratch, 'missing') })
          .pipe(Effect.result);
        assert.ok(Result.isFailure(rejectedAdd));
        assert.equal(countEvents(), 1);

        // 2. registerProject second repo -> +1
        const projectB = yield* workspace.registerProject({ path: repoB });
        assert.equal(countEvents(), 2);

        // 3. moveProjectOrder -> +1
        yield* workspace.moveProjectOrder({
          projectId: projectB.projectId,
          beforeProjectId: projectA.projectId,
        });
        assert.equal(countEvents(), 3);

        // 4. openWorktree -> +1 (single publish even though it internally reconciles)
        const opened1 = yield* workspace.openWorktree({
          projectId: projectA.projectId,
          request: { branch: 'feat/one', base: { kind: 'branch', ref: 'main' } },
        });
        assert.equal(countEvents(), 4);

        // 5. openWorktree second branch -> +1
        const opened2 = yield* workspace.openWorktree({
          projectId: projectA.projectId,
          request: { branch: 'feat/two', base: { kind: 'branch', ref: 'main' } },
        });
        assert.equal(countEvents(), 5);

        // Non-structural: setActiveContext -> +0
        yield* workspace.setActiveContext({
          activeContext: {
            projectId: projectA.projectId,
            worktreeId: opened1.worktreeId,
          },
          revision: 1,
        });
        assert.equal(countEvents(), 5);

        // 6. moveWorktreeOrder -> +1
        yield* workspace.moveWorktreeOrder({
          projectId: projectA.projectId,
          worktreeId: opened2.worktreeId,
          beforeWorktreeId: opened1.worktreeId,
        });
        assert.equal(countEvents(), 6);

        // 7. createDetachedWorktree -> +1
        const detached = yield* workspace.createDetachedWorktree({
          projectId: projectA.projectId,
          commit: headA,
          path: detachedDir,
        });
        assert.equal(countEvents(), 7);

        // 8. deleteWorktree -> +1
        yield* workspace.deleteWorktree({
          projectId: projectA.projectId,
          worktreeId: detached.worktreeId,
          request: { checkoutRemovalMode: 'force', branchRemovalMode: 'preserve' },
        });
        assert.equal(countEvents(), 8);

        // 9. reconcileWorkspace (marks projectB missing after moving on disk) -> +1
        renameSync(repoB, repoBMoved);
        yield* workspace.reconcileWorkspace({ projectId: projectB.projectId });
        assert.equal(countEvents(), 9);

        // 10. relocateProject -> +1
        yield* workspace.relocateProject({
          projectId: projectB.projectId,
          path: repoBMoved,
        });
        assert.equal(countEvents(), 10);

        // 11. deleteProject -> +1
        yield* workspace.deleteProject(projectB.projectId);
        assert.equal(countEvents(), 11);

        // Verify payload shape and unique event IDs
        const ids = new Set(bus.published.map((e) => e.id));
        assert.equal(ids.size, 11);
        for (const event of bus.published) {
          assert.equal(event.type, 'workspace_changed');
          assert.deepEqual(event.payload, {});
        }
      }),
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
