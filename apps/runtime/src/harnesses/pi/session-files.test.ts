import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Effect } from 'effect';

import {
  listPiSessionFiles,
  piAgentDirectory,
  piSessionFolderName,
  resolvePiSessionFile,
} from './session-files.js';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeSessionJsonl(path: string, lines: readonly Record<string, unknown>[]): void {
  writeFileSync(path, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');
}

test('piSessionFolderName matches Pi 1.10.0 exact --<cwd>-- encoding (F9)', () => {
  assert.equal(piSessionFolderName('/work/repo'), '--work-repo--');
  assert.equal(
    piSessionFolderName('/private/var/folders/0n/work'),
    '--private-var-folders-0n-work--',
  );
  // Replaces colons and backslashes as well.
  assert.equal(piSessionFolderName('/work/a:b'), '--work-a-b--');
});

test('piAgentDirectory honors PI_CODING_AGENT_DIR over HOME', () => {
  assert.equal(
    piAgentDirectory({ PI_CODING_AGENT_DIR: '/custom/pi-agent', HOME: '/home/u' }),
    '/custom/pi-agent',
  );
  assert.equal(piAgentDirectory({ HOME: '/home/u' }), '/home/u/.pi/agent');
});

test('resolvePiSessionFile finds direct match, symlinked cwd, legacy sibling fallback, and null when missing', async () => {
  const root = makeTempDir('isagi-pi-session-files-');
  try {
    const agentDir = join(root, 'pi-agent');
    const workDir = join(root, 'work');
    const linkDir = join(root, 'link-to-work');
    mkdirSync(workDir, { recursive: true });
    symlinkSync(workDir, linkDir);

    const directDir = join(agentDir, 'sessions', piSessionFolderName(workDir));
    mkdirSync(directDir, { recursive: true });
    const directFile = join(directDir, '2026-12-18T10-00-00-000Z_sess-direct.jsonl');
    writeSessionJsonl(directFile, [
      { type: 'session', id: 'sess-direct', cwd: workDir, timestamp: '2026-12-18T10:00:00.000Z' },
    ]);

    const legacyDir = join(agentDir, 'sessions', '-legacy-folder-');
    mkdirSync(legacyDir, { recursive: true });
    const legacyFile = join(legacyDir, '2026-12-18T10-00-00-000Z_sess-legacy.jsonl');
    writeSessionJsonl(legacyFile, [
      { type: 'session', id: 'sess-legacy', cwd: workDir, timestamp: '2026-12-18T10:00:00.000Z' },
    ]);

    const env = { PI_CODING_AGENT_DIR: agentDir };

    // Direct hit for realpath cwd
    assert.equal(
      await Effect.runPromise(
        resolvePiSessionFile({ cwd: workDir, sessionId: 'sess-direct', environment: env }),
      ),
      directFile,
    );

    // Symlinked cwd resolves via canonical realpath
    assert.equal(
      await Effect.runPromise(
        resolvePiSessionFile({ cwd: linkDir, sessionId: 'sess-direct', environment: env }),
      ),
      directFile,
    );

    // Legacy sibling fallback still works
    assert.equal(
      await Effect.runPromise(
        resolvePiSessionFile({ cwd: workDir, sessionId: 'sess-legacy', environment: env }),
      ),
      legacyFile,
    );

    // Missing session returns null
    assert.equal(
      await Effect.runPromise(
        resolvePiSessionFile({ cwd: workDir, sessionId: 'nonexistent', environment: env }),
      ),
      null,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('listPiSessionFiles prefers session_info name, orders by Pi modified rule, caps at limit, and handles ENOENT', async () => {
  const root = makeTempDir('isagi-pi-list-');
  try {
    const agentDir = join(root, 'pi-agent');
    const workDir = join(root, 'work');
    mkdirSync(workDir, { recursive: true });
    const env = { PI_CODING_AGENT_DIR: agentDir };

    // Missing folder returns []
    assert.deepEqual(
      await Effect.runPromise(listPiSessionFiles({ cwd: workDir, environment: env })),
      [],
    );

    const dir = join(agentDir, 'sessions', piSessionFolderName(workDir));
    mkdirSync(dir, { recursive: true });

    const fHeaderOnly = join(dir, '2026-12-17T13-00-00-000Z_s-header.jsonl');
    writeSessionJsonl(fHeaderOnly, [
      { type: 'session', id: 's-header', cwd: workDir, timestamp: '2026-12-17T13:00:00.000Z' },
    ]);

    const fNamed = join(dir, '2026-12-17T11-00-00-000Z_s-named.jsonl');
    writeSessionJsonl(fNamed, [
      { type: 'session', id: 's-named', cwd: workDir, timestamp: '2026-12-17T11:00:00.000Z' },
      {
        type: 'message',
        id: 'm1',
        timestamp: '2026-12-17T11:05:00.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'First prompt\u2028with sep' }] },
      },
      { type: 'session_info', name: 'Refactor auth' },
    ]);

    const fNewerMsg = join(dir, '2026-12-17T10-00-00-000Z_s-newer.jsonl');
    writeSessionJsonl(fNewerMsg, [
      { type: 'session', id: 's-newer', cwd: workDir, timestamp: '2026-12-17T10:00:00.000Z' },
      {
        type: 'message',
        id: 'm1',
        timestamp: '2026-12-17T12:30:00.000Z',
        message: { role: 'user', content: 'Older session newer msg' },
      },
      {
        type: 'message',
        id: 'm2',
        timestamp: '2026-12-17T12:31:00.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Done' }] },
      },
    ]);

    const now = new Date('2026-12-18T00:00:00.000Z');
    utimesSync(fHeaderOnly, now, new Date('2026-12-17T13:00:00.000Z'));
    utimesSync(fNewerMsg, now, new Date('2026-12-17T12:31:00.000Z'));
    utimesSync(fNamed, now, new Date('2026-12-17T11:05:00.000Z'));

    const all = await Effect.runPromise(listPiSessionFiles({ cwd: workDir, environment: env }));
    assert.deepEqual(
      all.map((s) => s.id),
      ['s-header', 's-newer', 's-named'],
    );
    const named = all.find((s) => s.id === 's-named')!;
    assert.equal(named.name, 'Refactor auth');
    assert.equal(named.firstMessage, 'First prompt\u2028with sep');
    assert.equal(named.messageCount, 1);

    // Capping by limit keeps newest by mtime
    const capped = await Effect.runPromise(
      listPiSessionFiles({ cwd: workDir, environment: env, limit: 2 }),
    );
    assert.equal(capped.length, 2);
    assert.deepEqual(
      capped.map((s) => s.id),
      ['s-header', 's-newer'],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
