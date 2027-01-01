/**
 * Target resolution precedence: explicit flag -> ISAGI_RUNTIME_TOKEN (workspace.context) ->
 * cwd match (workspace.get), plus error propagation when workspace.context fails unexpectedly.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';

import type { WorkspaceContext } from '@isagi/shared/contracts';
import { RuntimeApiError, RuntimeTransportError } from '@isagi/shared/runtime-client';

import { fail, fakeRuntime, onlyJsonDocument, runIsagi } from '../testing/cli-harness.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeTempDirs() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'isagi-cli-target-')));
  roots.push(root);
  const repo = join(root, 'repo');
  const other = join(root, 'other');
  const outside = join(root, 'outside');
  mkdirSync(repo, { recursive: true });
  mkdirSync(other, { recursive: true });
  mkdirSync(outside, { recursive: true });
  return { root, repo, other, outside };
}

const tokenEnv = {
  ISAGI_RUNTIME_URL: 'http://127.0.0.1:4100',
  ISAGI_RUNTIME_TOKEN: 'live-process-token',
};

const agentContext: WorkspaceContext = {
  project: { id: 2, name: 'repo', rootPath: '/work/repo' },
  worktree: { id: 21, title: 'feat', path: '/work/repo/.wt/feat' },
  surface: { id: 7, title: 'Main' },
  pane: {
    id: 12,
    title: 'Codex',
    kind: 'agent_session',
    content: { agentSessionId: 44, harness: 'codex', interfaceMode: 'terminal' },
  },
  command: null,
};

test('ISAGI_RUNTIME_TOKEN resolves worktree, project, and full origin from workspace.context without workspace.get', async () => {
  const { outside } = makeTempDirs();
  const runtime = fakeRuntime({
    'workspace.context': () => agentContext,
    'commands.run': (params, body) => ({ params, body }),
    'worktrees.branches': (params) => ({ branches: [], params }),
    'workflows.descriptors': () => ({ workflows: [] }),
  });

  // Worktree target resolves from token even when cwd is outside any known worktree.
  const cmd = await runIsagi(['commands', 'run', 'dev', '--json'], {
    runtime,
    env: tokenEnv,
    cwd: outside,
  });
  assert.equal(cmd.code, 0, cmd.stdout);
  assert.deepEqual(
    runtime.calls.map((c) => c.endpointId),
    ['workspace.context', 'commands.run'],
  );
  assert.deepEqual(runtime.calls[1]?.args, [{ worktreeId: 21 }, { commandName: 'dev' }]);

  // Project target resolves from token without workspace.get.
  runtime.calls.length = 0;
  const branches = await runIsagi(['worktrees', 'branches', '--json'], {
    runtime,
    env: tokenEnv,
    cwd: outside,
  });
  assert.equal(branches.code, 0, branches.stdout);
  assert.deepEqual(
    runtime.calls.map((c) => c.endpointId),
    ['workspace.context', 'worktrees.branches'],
  );
  assert.deepEqual(runtime.calls[1]?.args, [{ projectId: 2 }]);

  // Workflow origin includes exact surfaceId, paneId, and agentSessionId.
  runtime.calls.length = 0;
  const workflows = await runIsagi(['workflows', 'list', '--json'], {
    runtime,
    env: tokenEnv,
    cwd: outside,
  });
  assert.equal(workflows.code, 0, workflows.stdout);
  assert.deepEqual(
    runtime.calls.map((c) => c.endpointId),
    ['workspace.context', 'workflows.descriptors'],
  );
  assert.deepEqual(runtime.calls[1]?.args, [
    { origin: { worktreeId: 21, surfaceId: 7, paneId: 12, agentSessionId: 44 } },
  ]);
});

test('ISAGI_RUNTIME_TOKEN wins over cwd when cwd is inside a different registered worktree', async () => {
  const { other } = makeTempDirs();
  const runtime = fakeRuntime({
    'workspace.context': () => agentContext,
    'workspace.get': () => ({
      projects: [
        {
          id: 3,
          rootPath: other,
          worktrees: [{ id: 30, path: other, activeSurfaceId: 300 }],
        },
      ],
    }),
    'commands.run': (params, body) => ({ params, body }),
  });

  const cmd = await runIsagi(['commands', 'run', 'dev', '--json'], {
    runtime,
    env: tokenEnv,
    cwd: other,
  });
  assert.equal(cmd.code, 0, cmd.stdout);
  assert.deepEqual(
    runtime.calls.map((c) => c.endpointId),
    ['workspace.context', 'commands.run'],
  );
  assert.deepEqual(runtime.calls[1]?.args, [{ worktreeId: 21 }, { commandName: 'dev' }]);
});

test('explicit flags skip both workspace.context and workspace.get even when ISAGI_RUNTIME_TOKEN is set', async () => {
  const { outside } = makeTempDirs();
  const runtime = fakeRuntime({
    'commands.run': (params, body) => ({ params, body }),
    'worktrees.branches': (params) => ({ branches: [], params }),
    'workflows.descriptors': () => ({ workflows: [] }),
  });

  const cmd = await runIsagi(['commands', 'run', 'dev', '--worktree', '99', '--json'], {
    runtime,
    env: tokenEnv,
    cwd: outside,
  });
  assert.equal(cmd.code, 0, cmd.stdout);
  assert.deepEqual(
    runtime.calls.map((c) => c.endpointId),
    ['commands.run'],
  );

  runtime.calls.length = 0;
  const branches = await runIsagi(['worktrees', 'branches', '--project', '5', '--json'], {
    runtime,
    env: tokenEnv,
    cwd: outside,
  });
  assert.equal(branches.code, 0, branches.stdout);
  assert.deepEqual(
    runtime.calls.map((c) => c.endpointId),
    ['worktrees.branches'],
  );

  runtime.calls.length = 0;
  const workflows = await runIsagi(
    ['workflows', 'list', '--origin', '{"worktreeId":99}', '--json'],
    {
      runtime,
      env: tokenEnv,
      cwd: outside,
    },
  );
  assert.equal(workflows.code, 0, workflows.stdout);
  assert.deepEqual(
    runtime.calls.map((c) => c.endpointId),
    ['workflows.descriptors'],
  );
});

test('resolveOrigin shapes terminal pane and command contexts cleanly', async () => {
  const { outside } = makeTempDirs();

  const terminalContext: WorkspaceContext = {
    ...agentContext,
    pane: {
      id: 15,
      title: 'Shell',
      kind: 'terminal_session',
      content: { terminalSessionId: 8 },
    },
  };
  const terminalRuntime = fakeRuntime({
    'workspace.context': () => terminalContext,
    'workflows.descriptors': () => ({ workflows: [] }),
  });
  const termRun = await runIsagi(['workflows', 'list', '--json'], {
    runtime: terminalRuntime,
    env: tokenEnv,
    cwd: outside,
  });
  assert.equal(termRun.code, 0, termRun.stdout);
  assert.deepEqual(terminalRuntime.calls[1]?.args, [
    { origin: { worktreeId: 21, surfaceId: 7, paneId: 15 } },
  ]);

  const commandContext: WorkspaceContext = {
    ...agentContext,
    surface: null,
    pane: null,
    command: { name: 'dev', runId: 3 },
  };
  const commandRuntime = fakeRuntime({
    'workspace.context': () => commandContext,
    'workflows.descriptors': () => ({ workflows: [] }),
  });
  const cmdRun = await runIsagi(['workflows', 'list', '--json'], {
    runtime: commandRuntime,
    env: tokenEnv,
    cwd: outside,
  });
  assert.equal(cmdRun.code, 0, cmdRun.stdout);
  assert.deepEqual(commandRuntime.calls[1]?.args, [
    { origin: { worktreeId: 21, surfaceId: null } },
  ]);
});

test('not_in_isagi_context falls back to cwd matching against workspace.get', async () => {
  const { repo, outside } = makeTempDirs();
  const runtime = fakeRuntime({
    'workspace.context': () =>
      fail(
        new RuntimeApiError({
          endpointId: 'workspace.context',
          apiError: {
            code: 'not_in_isagi_context',
            status: 400,
            message:
              'This request is not associated with a live Isagi pane, editor, or command process.',
            requestId: 'req-ctx-fallback',
          },
        }),
      ),
    'workspace.get': () => ({
      projects: [
        {
          id: 1,
          rootPath: repo,
          worktrees: [{ id: 10, path: repo, activeSurfaceId: 100 }],
        },
      ],
    }),
    'commands.run': (params, body) => ({ params, body }),
  });

  const inside = await runIsagi(['commands', 'run', 'dev', '--json'], {
    runtime,
    env: tokenEnv,
    cwd: repo,
  });
  assert.equal(inside.code, 0, inside.stdout);
  assert.deepEqual(
    runtime.calls.map((c) => c.endpointId),
    ['workspace.context', 'workspace.get', 'commands.run'],
  );
  assert.deepEqual(runtime.calls[2]?.args, [{ worktreeId: 10 }, { commandName: 'dev' }]);

  runtime.calls.length = 0;
  const miss = await runIsagi(['commands', 'run', 'dev', '--json'], {
    runtime,
    env: tokenEnv,
    cwd: outside,
  });
  assert.equal(miss.code, 1);
  assert.equal(
    (onlyJsonDocument(miss.stdout) as { error: { code: string } }).error.code,
    'origin_unresolved',
  );
});

test('non-context errors from workspace.context propagate without falling back to workspace.get', async () => {
  const { repo } = makeTempDirs();

  const authRuntime = fakeRuntime({
    'workspace.context': () =>
      fail(
        new RuntimeApiError({
          endpointId: 'workspace.context',
          apiError: {
            code: 'auth_required',
            status: 401,
            message: 'Authentication required.',
            requestId: 'req-auth-1',
          },
        }),
      ),
  });
  const authRun = await runIsagi(['commands', 'run', 'dev', '--json'], {
    runtime: authRuntime,
    env: tokenEnv,
    cwd: repo,
  });
  assert.equal(authRun.code, 1);
  assert.deepEqual(
    authRuntime.calls.map((c) => c.endpointId),
    ['workspace.context'],
  );
  assert.equal(
    (onlyJsonDocument(authRun.stdout) as { error: { code: string } }).error.code,
    'auth_required',
  );

  const downRuntime = fakeRuntime({
    'workspace.context': () =>
      fail(
        new RuntimeTransportError({
          endpointId: 'workspace.context',
          cause: new Error('connect ECONNREFUSED'),
        }),
      ),
  });
  const downRun = await runIsagi(['commands', 'run', 'dev', '--json'], {
    runtime: downRuntime,
    env: tokenEnv,
    cwd: repo,
  });
  assert.equal(downRun.code, 1);
  assert.deepEqual(
    downRuntime.calls.map((c) => c.endpointId),
    ['workspace.context'],
  );
  assert.equal(
    (onlyJsonDocument(downRun.stdout) as { error: { code: string } }).error.code,
    'runtime_unreachable',
  );
});

test('without ISAGI_RUNTIME_TOKEN, external terminals skip workspace.context and match cwd directly', async () => {
  const { repo } = makeTempDirs();
  const runtime = fakeRuntime({
    'workspace.get': () => ({
      projects: [
        {
          id: 1,
          rootPath: repo,
          worktrees: [{ id: 10, path: repo, activeSurfaceId: 100 }],
        },
      ],
    }),
    'commands.run': (params, body) => ({ params, body }),
  });

  const run = await runIsagi(['commands', 'run', 'dev', '--json'], {
    runtime,
    env: { ISAGI_RUNTIME_URL: 'http://127.0.0.1:4100' },
    cwd: repo,
  });
  assert.equal(run.code, 0, run.stdout);
  assert.deepEqual(
    runtime.calls.map((c) => c.endpointId),
    ['workspace.get', 'commands.run'],
  );
});
