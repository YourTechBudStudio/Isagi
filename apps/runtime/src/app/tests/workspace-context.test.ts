import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Effect, Redacted } from 'effect';

import { ProcessTokens } from '../../access/index.js';
import { sessionCookieName, signSession } from '../../access/testing.js';
import { surfacePanes, terminalSessions, worktreeSurfaces } from '../../environment/tables.js';
import { RuntimeDatabase } from '../../platform/persistence/index.js';
import { projects, worktrees } from '../../projects/tables.js';
import { ptyProcesses } from '../../pty-processes/tables.js';
import { bootRuntime, type BootedRuntime } from './runtime-harness.js';

const now = '2026-01-01T00:00:00.000Z';
const launcherToken = 'launcher-token-for-context-tests';
const signingSecret = 'context-test-signing-secret';

type ErrorBody = { error: { code: string; status: number } };
type SuccessBody = {
  data: {
    project: { id: number; name: string; rootPath: string };
    worktree: { id: number; title: string; path: string };
    surface: { id: number; title: string } | null;
    pane: {
      id: number;
      title: string;
      kind: 'terminal_session';
      content: { terminalSessionId: number };
    } | null;
    command: null;
  };
};

async function seedTerminalPane(runtime: BootedRuntime) {
  return runtime.run(
    Effect.gen(function* () {
      const database = yield* RuntimeDatabase;
      const tokens = yield* ProcessTokens;
      const seeded = yield* database.use('seed_terminal_pane_for_context', (db) => {
        const project = db
          .insert(projects)
          .values({
            name: 'Demo',
            rootPath: '/work/demo',
            kind: 'git',
            status: 'present',
            createdAt: now,
            updatedAt: now,
          })
          .returning({ id: projects.id })
          .get();
        const worktree = db
          .insert(worktrees)
          .values({
            projectId: project.id,
            path: '/work/demo',
            branch: 'main',
            head: 'abc123',
            createdAt: now,
            updatedAt: now,
            firstSeenAt: now,
          })
          .returning({ id: worktrees.id })
          .get();
        const pty = db
          .insert(ptyProcesses)
          .values({
            backend: 'node_pty',
            backendRefJson: '{}',
            command: '/bin/sh',
            argsJson: '[]',
            cwd: '/work/demo',
            status: 'running',
            logMode: 'none',
            createdAt: now,
            updatedAt: now,
          })
          .returning({ id: ptyProcesses.id })
          .get();
        const terminal = db
          .insert(terminalSessions)
          .values({
            worktreeId: worktree.id,
            cwd: '/work/demo',
            shellCommand: '/bin/sh',
            shellArgsJson: '[]',
            activePtyProcessId: pty.id,
            createdAt: now,
            updatedAt: now,
          })
          .returning({ id: terminalSessions.id })
          .get();
        const surface = db
          .insert(worktreeSurfaces)
          .values({
            worktreeId: worktree.id,
            title: 'Main',
            layoutJson: '{}',
            sortOrder: 0,
            createdAt: now,
            updatedAt: now,
          })
          .returning({ id: worktreeSurfaces.id })
          .get();
        const pane = db
          .insert(surfacePanes)
          .values({
            surfaceId: surface.id,
            title: 'Shell',
            sortOrder: 0,
            sessionKind: 'terminal_session',
            sessionId: terminal.id,
            createdAt: now,
            updatedAt: now,
          })
          .returning({ id: surfacePanes.id })
          .get();
        return {
          projectId: project.id,
          worktreeId: worktree.id,
          ptyProcessId: pty.id,
          terminalSessionId: terminal.id,
          surfaceId: surface.id,
          paneId: pane.id,
        };
      });
      const token = yield* tokens.issue({ _tag: 'pty', ptyProcessId: seeded.ptyProcessId });
      return { ...seeded, token };
    }),
  );
}

test('GET /api/v1/workspace/context works with login off and rejects non-process callers with 400 not_in_isagi_context', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-context-login-off-'));
  const runtime = await bootRuntime({ dataDirectory: dataRoot, launcherToken });
  try {
    const seeded = await seedTerminalPane(runtime);

    const ok = await runtime.server.inject({
      method: 'GET',
      url: '/api/v1/workspace/context',
      headers: { authorization: `Bearer ${seeded.token}` },
    });
    assert.equal(ok.statusCode, 200);
    assert.deepEqual((ok.json() as SuccessBody).data, {
      project: { id: seeded.projectId, name: 'Demo', rootPath: '/work/demo' },
      worktree: { id: seeded.worktreeId, title: 'main', path: '/work/demo' },
      surface: { id: seeded.surfaceId, title: 'Main' },
      pane: {
        id: seeded.paneId,
        title: 'Shell',
        kind: 'terminal_session',
        content: { terminalSessionId: seeded.terminalSessionId },
      },
      command: null,
    });

    for (const [label, headers] of [
      ['missing bearer', {}],
      ['invalid bearer', { authorization: 'Bearer invalid-token' }],
      ['launcher token', { authorization: `Bearer ${launcherToken}` }],
      ['human cookie', { cookie: `${sessionCookieName}=some-cookie` }],
    ] as const) {
      const rejected = await runtime.server.inject({
        method: 'GET',
        url: '/api/v1/workspace/context',
        headers,
      });
      assert.equal(rejected.statusCode, 400, label);
      assert.equal((rejected.json() as ErrorBody).error.code, 'not_in_isagi_context', label);
    }
  } finally {
    await runtime.close();
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('GET /api/v1/workspace/context works with login on and rejects non-process credentials appropriately', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-context-login-on-'));
  const passwordVariable = `CONTEXT_TEST_PASSWORD_${process.pid}`;
  process.env[passwordVariable] = 'test-password';
  writeFileSync(
    join(dataRoot, 'config.yaml'),
    [
      'server:',
      '  auth:',
      '    enabled: true',
      '    username: ada',
      `    password: env.${passwordVariable}`,
      `    signingSecret: ${signingSecret}`,
      '',
    ].join('\n'),
  );

  const runtime = await bootRuntime({ dataDirectory: dataRoot, launcherToken });
  try {
    const seeded = await seedTerminalPane(runtime);

    // Live process token passes both the access guard and context resolution.
    const ok = await runtime.server.inject({
      method: 'GET',
      url: '/api/v1/workspace/context',
      headers: { authorization: `Bearer ${seeded.token}` },
    });
    assert.equal(ok.statusCode, 200);
    assert.equal((ok.json() as SuccessBody).data.pane?.id, seeded.paneId);

    // Missing or invalid bearer without a cookie is rejected by the access guard with 401.
    for (const [label, headers] of [
      ['missing bearer', {}],
      ['invalid bearer', { authorization: 'Bearer invalid-token' }],
    ] as const) {
      const unauth = await runtime.server.inject({
        method: 'GET',
        url: '/api/v1/workspace/context',
        headers,
      });
      assert.equal(unauth.statusCode, 401, label);
      assert.equal((unauth.json() as ErrorBody).error.code, 'auth_required', label);
    }

    // Valid non-process credentials (login cookie, launcher token) pass the guard and hit 400 not_in_isagi_context.
    const cookie = `${sessionCookieName}=${signSession(Redacted.make(signingSecret), Math.floor(Date.now() / 1000))}`;
    for (const [label, headers] of [
      ['human login cookie', { cookie }],
      ['launcher token', { authorization: `Bearer ${launcherToken}` }],
    ] as const) {
      const rejected = await runtime.server.inject({
        method: 'GET',
        url: '/api/v1/workspace/context',
        headers,
      });
      assert.equal(rejected.statusCode, 400, label);
      assert.equal((rejected.json() as ErrorBody).error.code, 'not_in_isagi_context', label);
    }
  } finally {
    await runtime.close();
    delete process.env[passwordVariable];
    rmSync(dataRoot, { recursive: true, force: true });
  }
});
