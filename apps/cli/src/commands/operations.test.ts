import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, test } from 'node:test';

import { RuntimeApiError } from '@isagi/shared/runtime-client';

import { fail, fakeRuntime, onlyJsonDocument, runIsagi } from '../testing/cli-harness.js';
import { resolveProjectPath } from './target-resolution.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function workspaceSetup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'isagi-cli-ops-')));
  roots.push(root);
  const repo = join(root, 'repo');
  const feature = join(repo, '.wt', 'feat');
  mkdirSync(join(feature, 'sub'), { recursive: true });

  const snapshot = {
    projects: [
      {
        id: 2,
        rootPath: repo,
        worktrees: [
          { id: 20, path: repo, activeSurfaceId: null },
          { id: 21, path: feature, activeSurfaceId: 7 },
        ],
      },
    ],
  };

  const runtime = fakeRuntime({
    'workspace.get': () => snapshot,
    'workspace.reconcile': (body) => ({ reconciled: body }),
    'projects.add': (body) => ({ project: body }),
    'projects.relocate': (params, body) => ({ params, body }),
    'projects.delete': (params) => ({ deleted: params }),
    'worktrees.branches': (params) => ({ branches: [], params }),
    'worktrees.open': (params, body) => ({ params, body }),
    'worktrees.setupPreflight': (params) => ({ params }),
    'worktrees.setupTrust': (params, body) => ({ params, body }),
    'worktrees.deletePreflight': (params) => ({ params }),
    'worktrees.delete': (params, body) => ({ params, body }),
    'commands.listForWorktree': (params) => ({ params }),
    'commands.run': (params, body) => ({ params, body }),
    'commands.stop': (params, body) => ({ params, body }),
    'commands.restart': (params, body) => ({ params, body }),
    'commands.logs': (params, query) => ({ params, query }),
    'surfaces.get': (params) => ({ params }),
    'worktrees.createSurface': (params, body) => ({ params, body }),
    'surfaces.rename': (params, body) => ({ params, body }),
    'surfaces.delete': (params) => ({ params }),
    'surfaces.startPane': (params, body) => ({ params, body }),
    'worktrees.splitPane': (params, body) => ({ params, body }),
    'surfaces.deletePane': (params) => ({ params }),
    'surfaces.requestFocus': (params, body) => ({ params, body }),
  });

  return { root, repo, feature, runtime };
}

test('resolveProjectPath resolves bare relative paths against cwd and keeps absolute and ~ paths verbatim', () => {
  assert.equal(resolveProjectPath('/work/app', '.'), resolve('/work/app', '.'));
  assert.equal(resolveProjectPath('/work/app', './repo'), resolve('/work/app', './repo'));
  assert.equal(resolveProjectPath('/work/app', '../other'), resolve('/work/app', '../other'));
  assert.equal(resolveProjectPath('/work/app', '~'), '~');
  assert.equal(resolveProjectPath('/work/app', '~/code/repo'), '~/code/repo');
  assert.equal(resolveProjectPath('/work/app', '/srv/repo'), '/srv/repo');
  assert.equal(resolveProjectPath('/work/app', '  ~/trimmed  '), '~/trimmed');
});

test('workspace show and reconcile (whole-workspace default vs --project)', async () => {
  const { runtime, feature } = workspaceSetup();

  const show = await runIsagi(['workspace', 'show', '--json'], { runtime, cwd: feature });
  assert.equal(show.code, 0, show.stdout);
  assert.equal(runtime.calls[0]?.endpointId, 'workspace.get');

  const all = await runIsagi(['workspace', 'reconcile', '--json'], { runtime, cwd: feature });
  assert.equal(all.code, 0, all.stdout);
  assert.deepEqual(runtime.calls[1], {
    endpointId: 'workspace.reconcile',
    args: [{ projectId: null }],
  });

  const one = await runIsagi(['workspace', 'reconcile', '--project', '2', '--json'], {
    runtime,
    cwd: feature,
  });
  assert.equal(one.code, 0, one.stdout);
  assert.deepEqual(runtime.calls[2], {
    endpointId: 'workspace.reconcile',
    args: [{ projectId: 2 }],
  });
});

test('workspace context returns runtime payload and maps not_in_isagi_context with recovery', async () => {
  const payload = {
    project: { id: 2, name: 'repo', rootPath: '/work/repo' },
    worktree: { id: 21, title: 'feat', path: '/work/repo/.wt/feat' },
    surface: { id: 7, title: 'Main' },
    pane: {
      id: 12,
      title: 'Codex',
      kind: 'agent_session',
      content: { agentSessionId: 4, harness: 'codex', interfaceMode: 'terminal' },
    },
    command: null,
  };
  const okRuntime = fakeRuntime({
    'workspace.context': () => payload,
  });

  const ok = await runIsagi(['workspace', 'context', '--json'], { runtime: okRuntime });
  assert.equal(ok.code, 0, ok.stdout);
  assert.equal(ok.stderr, '');
  assert.deepEqual(okRuntime.calls, [{ endpointId: 'workspace.context', args: [] }]);
  assert.deepEqual(onlyJsonDocument(ok.stdout), payload);

  const outsideRuntime = fakeRuntime({
    'workspace.context': () =>
      fail(
        new RuntimeApiError({
          endpointId: 'workspace.context',
          apiError: {
            code: 'not_in_isagi_context',
            status: 400,
            message: 'Request is not associated with an active Isagi process.',
            requestId: 'req-ctx-1',
          },
        }),
      ),
  });

  const outside = await runIsagi(['workspace', 'context', '--json'], { runtime: outsideRuntime });
  assert.equal(outside.code, 1);
  assert.equal(outside.stderr, '');
  const errorDoc = onlyJsonDocument(outside.stdout) as {
    error: { code: string; message: string; recovery: string; requestId: string };
  };
  assert.equal(errorDoc.error.code, 'not_in_isagi_context');
  assert.equal(errorDoc.error.requestId, 'req-ctx-1');
  assert.match(errorDoc.error.recovery, /inside an Isagi pane or command/);
  assert.match(errorDoc.error.recovery, /isagi workspace show --json/);
});

test('projects add, relocate, and delete apply path rules cleanly', async () => {
  const { runtime, feature } = workspaceSetup();

  const addRel = await runIsagi(['projects', 'add', '.', '--json'], { runtime, cwd: feature });
  assert.equal(addRel.code, 0, addRel.stdout);
  assert.deepEqual(runtime.calls[0], {
    endpointId: 'projects.add',
    args: [{ path: feature }],
  });

  const addTilde = await runIsagi(['projects', 'add', '~/remote/repo', '--json'], {
    runtime,
    cwd: feature,
  });
  assert.equal(addTilde.code, 0, addTilde.stdout);
  assert.deepEqual(runtime.calls[1], {
    endpointId: 'projects.add',
    args: [{ path: '~/remote/repo' }],
  });

  const relocate = await runIsagi(['projects', 'relocate', '2', '/new/path', '--json'], {
    runtime,
    cwd: feature,
  });
  assert.equal(relocate.code, 0, relocate.stdout);
  assert.deepEqual(runtime.calls[2], {
    endpointId: 'projects.relocate',
    args: [{ projectId: 2 }, { path: '/new/path' }],
  });

  const del = await runIsagi(['projects', 'delete', '2', '--json'], { runtime, cwd: feature });
  assert.equal(del.code, 0, del.stdout);
  assert.deepEqual(runtime.calls[3], {
    endpointId: 'projects.delete',
    args: [{ projectId: 2 }],
  });
});

test('worktrees branches, open, setup preflight/trust, and explicit delete [preflight]', async () => {
  const { runtime, feature } = workspaceSetup();

  // Cwd resolution picks projectId 2 via workspace.get.
  const branches = await runIsagi(['worktrees', 'branches', '--json'], {
    runtime,
    cwd: join(feature, 'sub'),
  });
  assert.equal(branches.code, 0, branches.stdout);
  assert.deepEqual(
    runtime.calls.map((c) => c.endpointId),
    ['workspace.get', 'worktrees.branches'],
  );
  assert.deepEqual(runtime.calls[1]?.args, [{ projectId: 2 }]);

  // Explicit --project skips workspace.get.
  const open = await runIsagi(
    [
      'worktrees',
      'open',
      'feat/x',
      '--project',
      '9',
      '--base',
      'commit:0123456789abcdef0123456789abcdef01234567',
      '--mode',
      'create_new',
      '--json',
    ],
    { runtime, cwd: feature },
  );
  assert.equal(open.code, 0, open.stdout);
  assert.deepEqual(runtime.calls[2], {
    endpointId: 'worktrees.open',
    args: [
      { projectId: 9 },
      {
        branch: 'feat/x',
        base: { kind: 'commit', commit: '0123456789abcdef0123456789abcdef01234567' },
        mode: 'create_new',
      },
    ],
  });

  const preflight = await runIsagi(
    ['worktrees', 'setup', 'preflight', '--project', '9', '--json'],
    {
      runtime,
      cwd: feature,
    },
  );
  assert.equal(preflight.code, 0);
  assert.deepEqual(runtime.calls[3], {
    endpointId: 'worktrees.setupPreflight',
    args: [{ projectId: 9 }],
  });

  const trustOnce = await runIsagi(
    ['worktrees', 'setup', 'trust', '--project', '9', '--hash', 'sha256:1', '--json'],
    { runtime, cwd: feature },
  );
  assert.equal(trustOnce.code, 0);
  assert.deepEqual(runtime.calls[4], {
    endpointId: 'worktrees.setupTrust',
    args: [{ projectId: 9 }, { action: 'trust_hook_config', hash: 'sha256:1' }],
  });

  const trustAlways = await runIsagi(
    ['worktrees', 'setup', 'trust', '--project', '9', '--hash', 'sha256:1', '--always', '--json'],
    { runtime, cwd: feature },
  );
  assert.equal(trustAlways.code, 0);
  assert.deepEqual(runtime.calls[5], {
    endpointId: 'worktrees.setupTrust',
    args: [{ projectId: 9 }, { action: 'always_trust_project', hash: 'sha256:1' }],
  });

  const trustDisable = await runIsagi(
    ['worktrees', 'setup', 'trust', '--project', '9', '--disable', '--json'],
    { runtime, cwd: feature },
  );
  assert.equal(trustDisable.code, 0);
  assert.deepEqual(runtime.calls[6], {
    endpointId: 'worktrees.setupTrust',
    args: [{ projectId: 9 }, { action: 'disable_hooks' }],
  });

  // Destructive delete and delete preflight require explicit IDs and make zero workspace.get calls.
  const delPre = await runIsagi(
    ['worktrees', 'delete', 'preflight', '--project', '2', '--worktree', '21', '--json'],
    { runtime, cwd: feature },
  );
  assert.equal(delPre.code, 0);
  assert.deepEqual(runtime.calls[7], {
    endpointId: 'worktrees.deletePreflight',
    args: [{ projectId: 2, worktreeId: 21 }],
  });

  const delNormal = await runIsagi(
    ['worktrees', 'delete', '--project', '2', '--worktree', '21', '--json'],
    { runtime, cwd: feature },
  );
  assert.equal(delNormal.code, 0);
  assert.deepEqual(runtime.calls[8], {
    endpointId: 'worktrees.delete',
    args: [
      { projectId: 2, worktreeId: 21 },
      { checkoutRemovalMode: 'normal', branchRemovalMode: 'preserve' },
    ],
  });

  const delForce = await runIsagi(
    [
      'worktrees',
      'delete',
      '--project',
      '2',
      '--worktree',
      '21',
      '--force',
      '--delete-branch',
      '--json',
    ],
    { runtime, cwd: feature },
  );
  assert.equal(delForce.code, 0);
  assert.deepEqual(runtime.calls[9], {
    endpointId: 'worktrees.delete',
    args: [
      { projectId: 2, worktreeId: 21 },
      { checkoutRemovalMode: 'force', branchRemovalMode: 'delete_if_safe' },
    ],
  });

  const missingFlag = await runIsagi(['worktrees', 'delete', '--project', '2', '--json'], {
    runtime,
    cwd: feature,
  });
  assert.equal(missingFlag.code, 2);
  assert.equal(
    (onlyJsonDocument(missingFlag.stdout) as { error: { code: string } }).error.code,
    'cli_usage_invalid',
  );
  assert.equal(runtime.calls.length, 10);
});

test('commands, surfaces, and panes route payloads and target resolution accurately', async () => {
  const { runtime, feature } = workspaceSetup();

  // commands list (cwd -> worktree 21) and commands logs (explicit --worktree + --tail).
  assert.equal((await runIsagi(['commands', 'list', '--json'], { runtime, cwd: feature })).code, 0);
  assert.deepEqual(runtime.calls.slice(0, 2), [
    { endpointId: 'workspace.get', args: [] },
    { endpointId: 'commands.listForWorktree', args: [{ worktreeId: 21 }] },
  ]);

  assert.equal(
    (
      await runIsagi(['commands', 'logs', 'dev', '--worktree', '21', '--tail', '50', '--json'], {
        runtime,
        cwd: feature,
      })
    ).code,
    0,
  );
  assert.deepEqual(runtime.calls[2], {
    endpointId: 'commands.logs',
    args: [{ worktreeId: 21 }, { commandName: 'dev', tail: 50 }],
  });

  for (const [verb, endpointId] of [
    ['run', 'commands.run'],
    ['stop', 'commands.stop'],
    ['restart', 'commands.restart'],
  ] as const) {
    const res = await runIsagi(['commands', verb, 'dev', '--worktree', '21', '--json'], {
      runtime,
      cwd: feature,
    });
    assert.equal(res.code, 0, verb);
    assert.deepEqual(runtime.calls.at(-1), {
      endpointId,
      args: [{ worktreeId: 21 }, { commandName: 'dev' }],
    });
  }

  // surfaces create (always empty, optional title), show, rename, delete.
  assert.equal(
    (
      await runIsagi(['surfaces', 'create', '--worktree', '21', '--title', 'BG', '--json'], {
        runtime,
        cwd: feature,
      })
    ).code,
    0,
  );
  assert.deepEqual(runtime.calls.at(-1), {
    endpointId: 'worktrees.createSurface',
    args: [{ worktreeId: 21 }, { title: 'BG' }],
  });

  assert.equal((await runIsagi(['surfaces', 'show', '7', '--json'], { runtime })).code, 0);
  assert.deepEqual(runtime.calls.at(-1), { endpointId: 'surfaces.get', args: [{ surfaceId: 7 }] });

  assert.equal(
    (await runIsagi(['surfaces', 'rename', '7', 'New Title', '--json'], { runtime })).code,
    0,
  );
  assert.deepEqual(runtime.calls.at(-1), {
    endpointId: 'surfaces.rename',
    args: [{ surfaceId: 7 }, { title: 'New Title' }],
  });

  assert.equal((await runIsagi(['surfaces', 'focus', '7', '--json'], { runtime })).code, 0);
  assert.deepEqual(runtime.calls.at(-1), {
    endpointId: 'surfaces.requestFocus',
    args: [{ surfaceId: 7 }, {}],
  });
  assert.equal(
    (await runIsagi(['surfaces', 'focus', '7', '--pane', '12', '--json'], { runtime })).code,
    0,
  );
  assert.deepEqual(runtime.calls.at(-1), {
    endpointId: 'surfaces.requestFocus',
    args: [{ surfaceId: 7 }, { paneId: 12 }],
  });

  assert.equal((await runIsagi(['surfaces', 'delete', '7', '--json'], { runtime })).code, 0);
  assert.deepEqual(runtime.calls.at(-1), {
    endpointId: 'surfaces.delete',
    args: [{ surfaceId: 7 }],
  });

  // panes start (agent with model/effort & terminal), split (cwd vs --worktree), delete.
  assert.equal(
    (
      await runIsagi(
        [
          'panes',
          'start',
          '7',
          '--agent',
          'opencode',
          '--model',
          'anthropic/claude-sonnet-4-5',
          '--effort',
          'high',
          '--json',
        ],
        { runtime },
      )
    ).code,
    0,
  );
  assert.deepEqual(runtime.calls.at(-1), {
    endpointId: 'surfaces.startPane',
    args: [
      { surfaceId: 7 },
      {
        newPane: {
          kind: 'agent_session',
          harness: 'opencode',
          model: 'anthropic/claude-sonnet-4-5',
          effort: 'high',
        },
      },
    ],
  });

  assert.equal(
    (
      await runIsagi(['panes', 'split', '12', '--direction', 'right', '--terminal', '--json'], {
        runtime,
        cwd: feature,
      })
    ).code,
    0,
  );
  assert.deepEqual(runtime.calls.slice(-2), [
    { endpointId: 'workspace.get', args: [] },
    {
      endpointId: 'worktrees.splitPane',
      args: [
        { worktreeId: 21 },
        { paneId: 12, direction: 'right', newPane: { kind: 'terminal_session' } },
      ],
    },
  ]);

  assert.equal(
    (await runIsagi(['panes', 'delete', '12', '--surface', '7', '--json'], { runtime })).code,
    0,
  );
  assert.deepEqual(runtime.calls.at(-1), {
    endpointId: 'surfaces.deletePane',
    args: [{ surfaceId: 7, paneId: 12 }],
  });
});

test('commands stop and restart forward --grace-period and --force and reject invalid combinations locally', async () => {
  const runtime = fakeRuntime({
    'commands.stop': (params, body) => ({ params, body }),
    'commands.restart': (params, body) => ({ params, body }),
  });

  for (const [verb, endpointId] of [
    ['stop', 'commands.stop'],
    ['restart', 'commands.restart'],
  ] as const) {
    const withGrace = await runIsagi(
      ['commands', verb, 'dev', '--worktree', '21', '--grace-period', '30s', '--json'],
      { runtime },
    );
    assert.equal(withGrace.code, 0, `${verb} --grace-period`);
    assert.deepEqual(runtime.calls.at(-1), {
      endpointId,
      args: [{ worktreeId: 21 }, { commandName: 'dev', gracePeriodMs: 30_000 }],
    });

    const withForce = await runIsagi(
      ['commands', verb, 'dev', '--worktree', '21', '--force', '--json'],
      { runtime },
    );
    assert.equal(withForce.code, 0, `${verb} --force`);
    assert.deepEqual(runtime.calls.at(-1), {
      endpointId,
      args: [{ worktreeId: 21 }, { commandName: 'dev', force: true }],
    });

    const callCountBeforeInvalid = runtime.calls.length;
    const bothFlags = await runIsagi(
      ['commands', verb, 'dev', '--worktree', '21', '--grace-period', '30s', '--force', '--json'],
      { runtime },
    );
    assert.equal(bothFlags.code, 2, `${verb} both flags`);
    const bothDoc = onlyJsonDocument(bothFlags.stdout) as {
      error: { code: string; recovery: string };
    };
    assert.equal(bothDoc.error.code, 'cli_usage_invalid');
    assert.match(bothDoc.error.recovery, /--grace-period.*--force/);

    const zeroGrace = await runIsagi(
      ['commands', verb, 'dev', '--worktree', '21', '--grace-period', '0s', '--json'],
      { runtime },
    );
    assert.equal(zeroGrace.code, 2, `${verb} 0s grace`);
    assert.equal(
      (onlyJsonDocument(zeroGrace.stdout) as { error: { code: string } }).error.code,
      'cli_usage_invalid',
    );

    const overMaxGrace = await runIsagi(
      ['commands', verb, 'dev', '--worktree', '21', '--grace-period', '5m', '--json'],
      { runtime },
    );
    assert.equal(overMaxGrace.code, 2, `${verb} 5m grace`);
    assert.equal(
      (onlyJsonDocument(overMaxGrace.stdout) as { error: { code: string } }).error.code,
      'cli_usage_invalid',
    );
    assert.equal(runtime.calls.length, callCountBeforeInvalid);
  }

  // `commands run` does not accept stop flags.
  const runWithForce = await runIsagi(
    ['commands', 'run', 'dev', '--worktree', '21', '--force', '--json'],
    { runtime },
  );
  assert.equal(runWithForce.code, 2);
});

test('commands spawn supports ergonomic flags, --config inline and @file, enforces mutual exclusivity, and documents schema in --help', async () => {
  const runtime = fakeRuntime({
    'commands.spawn': (params, body) => ({ params, body }),
  });

  const ergonomic = await runIsagi(
    [
      'commands',
      'spawn',
      'preview-a1b2',
      '--worktree',
      '21',
      '--command',
      'node server.js',
      '--cwd',
      'apps/web',
      '--grace-period',
      '30s',
      '--env',
      'NODE_ENV=test',
      '--env',
      'EXTRA=a=b',
      '--json',
    ],
    { runtime },
  );
  assert.equal(ergonomic.code, 0, ergonomic.stdout + ergonomic.stderr);
  assert.deepEqual(runtime.calls.at(-1), {
    endpointId: 'commands.spawn',
    args: [
      { worktreeId: 21 },
      {
        commandName: 'preview-a1b2',
        config: {
          command: 'node server.js',
          cwd: 'apps/web',
          gracePeriod: '30s',
          env: { NODE_ENV: 'test', EXTRA: 'a=b' },
        },
      },
    ],
  });

  const inlineConfig = await runIsagi(
    [
      'commands',
      'spawn',
      'web-e5f6',
      '--worktree',
      '21',
      '--config',
      '{"name":"web-e5f6","command":"pnpm dev --port $PORT","ports":[{"envVar":"PORT","paths":[{"label":"app","path":"/"}]}]}',
      '--json',
    ],
    { runtime },
  );
  assert.equal(inlineConfig.code, 0, inlineConfig.stdout + inlineConfig.stderr);
  assert.deepEqual(runtime.calls.at(-1), {
    endpointId: 'commands.spawn',
    args: [
      { worktreeId: 21 },
      {
        commandName: 'web-e5f6',
        config: {
          name: 'web-e5f6',
          command: 'pnpm dev --port $PORT',
          ports: [{ envVar: 'PORT', paths: [{ label: 'app', path: '/' }] }],
        },
      },
    ],
  });

  // @file support via temp directory as cwd.
  const dir = mkdtempSync(join(tmpdir(), 'isagi-cli-spawn-'));
  try {
    writeFileSync(
      join(dir, 'cmd.json'),
      JSON.stringify({ command: 'pnpm preview', gracePeriod: '1m' }),
    );
    const fromFile = await runIsagi(
      ['commands', 'spawn', 'file-1234', '--worktree', '21', '--config', '@cmd.json', '--json'],
      { runtime, cwd: dir },
    );
    assert.equal(fromFile.code, 0, fromFile.stdout + fromFile.stderr);
    assert.deepEqual(runtime.calls.at(-1), {
      endpointId: 'commands.spawn',
      args: [
        { worktreeId: 21 },
        {
          commandName: 'file-1234',
          config: { command: 'pnpm preview', gracePeriod: '1m' },
        },
      ],
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const callCountBeforeErrors = runtime.calls.length;

  // Missing both --config and --command.
  const missingBoth = await runIsagi(['commands', 'spawn', 'bad-1', '--worktree', '21', '--json'], {
    runtime,
  });
  assert.equal(missingBoth.code, 2);
  assert.equal(
    (onlyJsonDocument(missingBoth.stdout) as { error: { code: string } }).error.code,
    'cli_usage_invalid',
  );

  // Mixing --config with ergonomic flags.
  for (const extra of [
    ['--command', 'echo hi'],
    ['--cwd', 'apps/web'],
    ['--grace-period', '15s'],
    ['--env', 'A=1'],
  ]) {
    const mixed = await runIsagi(
      [
        'commands',
        'spawn',
        'bad-2',
        '--worktree',
        '21',
        '--config',
        '{"command":"echo hi"}',
        ...extra,
        '--json',
      ],
      { runtime },
    );
    assert.equal(mixed.code, 2, `mixed --config with ${extra[0]}`);
    assert.equal(
      (onlyJsonDocument(mixed.stdout) as { error: { code: string } }).error.code,
      'cli_usage_invalid',
    );
  }

  // Mismatched name inside --config.
  const mismatchedName = await runIsagi(
    [
      'commands',
      'spawn',
      'expected-name',
      '--worktree',
      '21',
      '--config',
      '{"name":"other-name","command":"echo hi"}',
      '--json',
    ],
    { runtime },
  );
  assert.equal(mismatchedName.code, 2);
  assert.equal(
    (onlyJsonDocument(mismatchedName.stdout) as { error: { code: string } }).error.code,
    'cli_usage_invalid',
  );

  assert.equal(runtime.calls.length, callCountBeforeErrors);

  // `--help` documents the complete --config schema and mutual-exclusivity rule.
  const help = await runIsagi(['commands', 'spawn', '--help'], { runtime });
  assert.equal(help.code, 0);
  const helpText = help.stdout + help.stderr;
  for (const needle of [
    '--config',
    'mutually exclusive',
    '"command"',
    '"cwd"',
    '"env"',
    '"envFiles"',
    '"ports"',
    '"gracePeriod"',
    '"lifecycle"',
    '4m',
  ]) {
    assert.match(helpText, new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'));
  }
});
