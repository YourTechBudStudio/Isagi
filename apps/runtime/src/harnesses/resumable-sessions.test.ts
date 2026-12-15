import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import Database from 'better-sqlite3';
import { Effect, Exit } from 'effect';

import {
  findActiveAntigravityExternalIds,
  queryAntigravitySummaryRows,
} from './antigravity/sdk/resumable-sessions.js';
import { readLiveClaudeExternalSessionIds } from './claude/sdk/resumable-sessions.js';
import {
  findActiveCodexExternalThreadIds,
  queryCodexResumableRows,
} from './codex/sdk/resumable-sessions.js';
import type { SdkDriver } from './contract.js';
import { sdkIncarnation } from './incarnation.js';
import { nativeRef, nativeValue } from './native-ref.js';
import { sdkIdentityEvidence } from './observation/sdk-events.js';
import { listResumableSessionsWithDriver, prepareResumeWithDriver } from './resume.js';

describe('resumable sessions external active detection', () => {
  it('detects live Claude external PIDs and ignores dead or malformed files', () => {
    const root = mkdtempSync(join(tmpdir(), 'isagi-claude-sessions-'));
    try {
      const sessionsDir = join(root, 'sessions');
      mkdirSync(sessionsDir, { recursive: true });
      writeFileSync(
        join(sessionsDir, '1001.json'),
        JSON.stringify({ pid: 1001, sessionId: 'ses-live' }),
      );
      writeFileSync(
        join(sessionsDir, '1002.json'),
        JSON.stringify({ pid: 1002, sessionId: 'ses-dead' }),
      );
      writeFileSync(join(sessionsDir, 'broken.json'), '{not-json');

      const result = readLiveClaudeExternalSessionIds(
        { CLAUDE_CONFIG_DIR: root },
        (pid) => pid === 1001,
      );
      assert.equal(result.ok, true);
      if (result.ok) {
        assert.deepEqual([...result.active], ['ses-live']);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('matches exact Codex lockfile names and surfaces probe failures honestly', async () => {
    const root = mkdtempSync(join(tmpdir(), 'isagi-codex-locks-'));
    try {
      const locksDir = join(root, 'thread-writer-locks');
      const daemonDir = join(root, 'app-server-daemon');
      mkdirSync(locksDir, { recursive: true });
      mkdirSync(daemonDir, { recursive: true });

      const exactLock = join(locksDir, 'thr-1.lock');
      const substringLock = join(locksDir, 'thr-10.lock');
      writeFileSync(exactLock, '');
      writeFileSync(substringLock, '');
      writeFileSync(join(locksDir, '.coordination.lock'), '');
      writeFileSync(join(daemonDir, 'daemon.pid'), '4242\n');
      writeFileSync(join(daemonDir, 'loaded-threads.json'), JSON.stringify(['thr-daemon']));

      const probedPaths: string[] = [];
      const okResult = await Effect.runPromise(
        findActiveCodexExternalThreadIds(
          root,
          ['thr-1', 'thr-idle', 'thr-daemon'],
          (paths) =>
            Effect.sync(() => {
              probedPaths.push(...paths);
              return { ok: true as const, open: new Set([exactLock]) };
            }),
          (pid) => pid === 4242,
        ),
      );
      assert.equal(okResult.ok, true);
      if (okResult.ok) {
        assert.deepEqual([...okResult.active].sort(), ['thr-1', 'thr-daemon']);
      }
      // Must NOT pass unrelated `thr-10.lock` to lsof just because its name contains `thr-1`.
      assert.deepEqual(probedPaths, [exactLock]);

      // Probe failure must return ok: false, never an empty "not in use" set.
      const failedResult = await Effect.runPromise(
        findActiveCodexExternalThreadIds(
          root,
          ['thr-1'],
          () => Effect.succeed({ ok: false as const, diagnostic: 'lsof missing' }),
          () => false,
        ),
      );
      assert.equal(failedResult.ok, false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('filters Codex SQLite rows by interactive source, non-empty preview, and cwd', () => {
    const root = mkdtempSync(join(tmpdir(), 'isagi-codex-db-'));
    try {
      const dbPath = join(root, 'state_5.sqlite');
      const db = new Database(dbPath);
      db.exec(`
        CREATE TABLE threads (
          id TEXT PRIMARY KEY,
          cwd TEXT,
          title TEXT,
          name TEXT,
          preview TEXT,
          first_user_message TEXT,
          git_branch TEXT,
          source TEXT,
          archived INTEGER,
          attached_thread_parent_id TEXT,
          created_at_ms INTEGER,
          updated_at_ms INTEGER,
          recency_at_ms INTEGER
        );
      `);
      const insert = db.prepare(
        `INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insert.run(
        't-cli',
        '/repo/wt1',
        'CLI title',
        null,
        'hello',
        'hello',
        'main',
        'cli',
        0,
        null,
        1,
        2,
        200,
      );
      insert.run(
        't-exec',
        '/repo/wt1',
        'Exec run',
        null,
        'hello',
        'hello',
        'main',
        'exec',
        0,
        null,
        1,
        2,
        300,
      );
      insert.run('t-empty', '/repo/wt1', 'Empty', null, '', '', 'main', 'cli', 0, null, 1, 2, 400);
      insert.run(
        't-other-wt',
        '/repo/wt2',
        'Other',
        null,
        'hello',
        'hello',
        'main',
        'cli',
        0,
        null,
        1,
        2,
        500,
      );
      db.close();

      const rows = queryCodexResumableRows(dbPath, '/repo/wt1', '/repo/wt1');
      assert.deepEqual(
        rows.map((r) => r.id),
        ['t-cli'],
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('detects active Antigravity presence lockfiles, skips non-UUID IDs, and surfaces probe failures honestly', async () => {
    const root = mkdtempSync(join(tmpdir(), 'isagi-agy-presence-'));
    try {
      const cliId = '11111111-1111-4111-8111-111111111111';
      const ideId = '22222222-2222-4222-8222-222222222222';
      const idleId = '33333333-3333-4333-8333-333333333333';
      const cliLock = join(root, 'antigravity-cli', 'presence', `${cliId}.lock`);
      const ideLock = join(root, 'antigravity', 'presence', `${ideId}.lock`);
      let probedPaths: readonly string[] = [];
      const okResult = await Effect.runPromise(
        findActiveAntigravityExternalIds(root, [cliId, ideId, idleId, '../not-a-uuid'], (paths) => {
          probedPaths = paths;
          return Effect.succeed({ ok: true as const, open: new Set([cliLock, ideLock]) });
        }),
      );
      assert.equal(
        probedPaths.some((p) => p.includes('not-a-uuid')),
        false,
      );
      assert.equal(okResult.ok, true);
      if (okResult.ok) {
        assert.deepEqual([...okResult.active].sort(), [cliId, ideId]);
      }

      const failResult = await Effect.runPromise(
        findActiveAntigravityExternalIds(root, [cliId], () =>
          Effect.succeed({ ok: false as const, diagnostic: 'lsof timed out' }),
        ),
      );
      assert.equal(failResult.ok, false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('queries Antigravity SQLite summaries without truncating older worktree sessions at 250', () => {
    const root = mkdtempSync(join(tmpdir(), 'isagi-agy-db-'));
    try {
      const dbPath = join(root, 'conversation_summaries.db');
      const db = new Database(dbPath);
      db.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          title TEXT,
          preview TEXT,
          step_count INTEGER,
          workspace_uris TEXT,
          last_modified_time TEXT,
          last_user_input_time TEXT,
          parent_conversation_id TEXT,
          app_data_dir TEXT
        );
      `);
      const insert = db.prepare(
        `INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (let i = 0; i < 260; i++) {
        insert.run(
          `other-${i}`,
          `Other ${i}`,
          'p',
          2,
          JSON.stringify(['file:///other']),
          `2026-12-15T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}Z`,
          null,
          '',
          'antigravity-cli',
        );
      }
      insert.run(
        'target-old',
        'Older session',
        'p',
        5,
        JSON.stringify(['file:///target']),
        '2026-12-14T00:00:00Z',
        null,
        '',
        'antigravity-cli',
      );
      db.close();

      const rows = queryAntigravitySummaryRows(dbPath);
      assert.equal(
        rows.some((r) => r.conversation_id === 'target-old'),
        true,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('sdkIdentityEvidence explicit resume', () => {
  it('counts SessionResumed immediately without waiting for a turn start', () => {
    const inc1 = sdkIncarnation('exec-1');
    const inc2 = sdkIncarnation('exec-2');
    const evidence = sdkIdentityEvidence([
      {
        incarnation: inc1,
        receivedAt: '2026-12-15T00:00:01.000Z',
        line: { _tag: 'Event', event: { _tag: 'SessionStarted', sessionId: 'old-ses' } },
      },
      {
        incarnation: inc1,
        receivedAt: '2026-12-15T00:00:02.000Z',
        line: { _tag: 'Event', event: { _tag: 'Consumed', ids: ['p1'] } },
      },
      {
        incarnation: inc2,
        receivedAt: '2026-12-15T00:05:00.000Z',
        line: { _tag: 'Event', event: { _tag: 'SessionResumed', sessionId: 'resumed-ses' } },
      },
    ]);
    assert.equal(evidence.current, true);
    assert.equal(evidence.timeline.length, 2);
    assert.equal(nativeValue(evidence.timeline[1]!.native), 'resumed-ses');
  });
});

describe('HarnessLaunchers resume token and filtering', () => {
  const fakeDriver: SdkDriver = {
    protocolLabel: 'Fake',
    openSession: () => Effect.die('unused'),
    observe: () => ({ poll: Effect.die('unused') }),
    listResumableSessions: ({ targetId }) => {
      const all = [
        {
          id: 'ses-idle',
          title: 'Idle session',
          updatedAt: '2026-12-15T00:00:00.000Z',
          activeExternally: false,
        },
        {
          id: 'ses-external',
          title: 'External session',
          updatedAt: '2026-12-15T00:00:00.000Z',
          activeExternally: true,
        },
        {
          id: 'ses-pane',
          title: 'In-use pane session',
          updatedAt: '2026-12-15T00:00:00.000Z',
          activeExternally: false,
        },
      ];
      return Effect.succeed(targetId ? all.filter((item) => item.id === targetId) : all);
    },
  };

  it('filters inUse and activeExternally, roundtrips opaque tokens, and rejects cross-harness tokens', async () => {
    const listed = await Effect.runPromise(
      listResumableSessionsWithDriver(fakeDriver, {
        harness: 'claude',
        cwd: '/repo/wt1',
        environment: {},
        inUse: [nativeRef('ses-pane')],
      }),
    );
    assert.equal(listed.length, 1);
    assert.equal(listed[0]!.title, 'Idle session');
    const token = listed[0]!.token;

    const plan = await Effect.runPromise(
      prepareResumeWithDriver(fakeDriver, {
        harness: 'claude',
        cwd: '/repo/wt1',
        environment: {},
        token,
        inUse: [nativeRef('ses-pane')],
      }),
    );
    assert.equal(plan._tag, 'Resume');
    if (plan._tag === 'Resume') {
      assert.equal(nativeValue(plan.native), 'ses-idle');
    }

    const wrongHarness = await Effect.runPromise(
      Effect.exit(
        prepareResumeWithDriver(fakeDriver, {
          harness: 'codex',
          cwd: '/repo/wt1',
          environment: {},
          token,
          inUse: [],
        }),
      ),
    );
    assert.equal(Exit.isFailure(wrongHarness), true);
    if (Exit.isFailure(wrongHarness) && wrongHarness.cause.reasons[0]?._tag === 'Fail') {
      assert.equal(
        (wrongHarness.cause.reasons[0].error as { reason?: string }).reason,
        'not_found',
      );
    }

    const nowInUse = await Effect.runPromise(
      Effect.exit(
        prepareResumeWithDriver(fakeDriver, {
          harness: 'claude',
          cwd: '/repo/wt1',
          environment: {},
          token,
          inUse: [nativeRef('ses-idle')],
        }),
      ),
    );
    assert.equal(Exit.isFailure(nowInUse), true);
    if (Exit.isFailure(nowInUse) && nowInUse.cause.reasons[0]?._tag === 'Fail') {
      assert.equal((nowInUse.cause.reasons[0].error as { reason?: string }).reason, 'in_use');
    }

    const externalToken = Buffer.from(
      JSON.stringify({ v: 1, h: 'claude', id: 'ses-external' }),
      'utf8',
    ).toString('base64url');
    const externalExit = await Effect.runPromise(
      Effect.exit(
        prepareResumeWithDriver(fakeDriver, {
          harness: 'claude',
          cwd: '/repo/wt1',
          environment: {},
          token: externalToken,
          inUse: [],
        }),
      ),
    );
    assert.equal(Exit.isFailure(externalExit), true);
    if (Exit.isFailure(externalExit) && externalExit.cause.reasons[0]?._tag === 'Fail') {
      assert.equal((externalExit.cause.reasons[0].error as { reason?: string }).reason, 'in_use');
    }
  });
});
