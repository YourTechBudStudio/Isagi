/**
 * Reading conversations and stored models from OpenCode's store (program design §4.4, §4.9) over a temporary SQLite
 * built from `fixtures/store.sql` (the captured `nav` run's staged-revert dump). Never reads the user's store.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import BetterSqlite from 'better-sqlite3';
import { Effect, Exit } from 'effect';

import { makeLogCapture } from '../../../test/test-support.js';
import { fixturesDirectory, unusedFolder } from '../capture-fixtures.js';
import type { ConversationTurn } from '../contract.js';
import { ptyIncarnation } from '../incarnation.js';
import { nativeRef } from '../native-ref.js';
import type { ReplyWindow } from '../observation/reply-window.js';
import { readOpenCodeConversation } from './conversation.js';
import { openCodeHarness } from './harness.js';
import { openCodeStorePath, readOpenCodeSessionModel } from './store.js';

const main = 'ses_dd1522c91ffePvE3Vpua7cvFBH';
const child = 'ses_dd151ffc4ffewPTevDdHdMIi1K';
const reverted = 'ses_dd150d2d4ffe47J3UGSckq5j0X';

function withStore<T>(run: (dbPath: string) => Promise<T>, extra = ''): Promise<T> {
  const directory = mkdtempSync(join(tmpdir(), 'isagi-opencode-store-'));
  const dbPath = join(directory, 'opencode.db');
  const database = new BetterSqlite(dbPath);
  database.exec(readFileSync(join(fixturesDirectory('opencode'), 'store.sql'), 'utf8') + extra);
  database.close();
  return run(dbPath).finally(() => rmSync(directory, { recursive: true, force: true }));
}

const window = (lo: number, hi: number): ReplyWindow => ({
  lo: new Date(lo).toISOString(),
  hi: new Date(hi).toISOString(),
  loInclusive: true,
  hiInclusive: true,
});

const read = (
  dbPath: string,
  sessionId: string,
  replyWindow: ReplyWindow | null,
  logs = makeLogCapture(),
) =>
  Effect.runPromiseExit(
    readOpenCodeConversation({ agentSessionId: 1, dbPath, sessionId, window: replyWindow }).pipe(
      Effect.provide(logs.layer),
    ),
  );

const texts = (
  exit: Exit.Exit<readonly { role: string; parts: readonly { text: string }[] }[], unknown>,
) => {
  assert.ok(Exit.isSuccess(exit));
  return exit.value.map(
    (message) => `${message.role}: ${message.parts.map((part) => part.text).join('')}`,
  );
};

const failureReason = (exit: Exit.Exit<unknown, { readonly reason: string }>) => {
  if (Exit.isSuccess(exit)) return 'succeeded';
  const failure = exit.cause.reasons.find((reason) => reason._tag === 'Fail');
  return failure === undefined
    ? 'no failure'
    : (failure.error as { readonly reason: string }).reason;
};

test('a plain turn: the prompt and its reply', () =>
  withStore(async (dbPath) => {
    assert.deepEqual(texts(await read(dbPath, main, window(1796079473500, 1796079474899))), [
      'user: Reply with exactly the single word PONG and nothing else.',
      'assistant: PONG',
    ]);
  }));

test('a tool step then a text step: the tool-only step has no text and is dropped', () =>
  withStore(async (dbPath) => {
    const messages = texts(await read(dbPath, main, window(1796079476700, 1796079480045)));
    assert.equal(messages.length, 2);
    assert.match(messages[0] ?? '', /^user: Use the read tool/);
    assert.equal(messages[1], 'assistant: beta');
  }));

test('a subagent turn: the parent’s steps only, the launch note and the wake-up report', () =>
  withStore(async (dbPath) => {
    const messages = texts(await read(dbPath, main, window(1796079481800, 1796079486854)));
    assert.deepEqual(messages.slice(1), ['assistant: LAUNCHED', 'assistant: GOTCHILD']);
    assert.equal(messages.includes('assistant: CHILDDONE'), false);
  }));

test('a staged revert cuts the reverted message and everything after it', () =>
  withStore(async (dbPath) => {
    assert.deepEqual(texts(await read(dbPath, reverted, null)), [
      'user: Reply with exactly the word ALPHA and nothing else.',
      'assistant: ALPHA',
    ]);
  }));

test('the latest conversation without a window, in seq order; a child session reads on its own', () =>
  withStore(async (dbPath) => {
    const all = texts(await read(dbPath, main, null));
    assert.equal(all[0], 'user: Reply with exactly the single word PONG and nothing else.');
    assert.equal(all.at(-1)?.startsWith('assistant: 1\n2\n3'), true);
    assert.deepEqual(texts(await read(dbPath, child, null)).slice(1), ['assistant: CHILDDONE']);
  }));

test('the window clips by time_created', () =>
  withStore(async (dbPath) => {
    // Only the tool step's prompt and its tool-only step fall inside.
    assert.deepEqual(
      texts(await read(dbPath, main, window(1796079476700, 1796079477000))).length,
      1,
    );
  }));

test('a missing store is native_source_unreadable, with a warning; a missing session is reply_not_found', async () => {
  const logs = makeLogCapture();
  const missing = await read('/nonexistent/opencode.db', main, null, logs);
  assert.equal(failureReason(missing), 'native_source_unreadable');
  const warning = logs.lines.find((line) => line.message === 'OpenCode store could not be read');
  assert.equal(warning?.annotations['path'], '/nonexistent/opencode.db');
  await withStore(async (dbPath) => {
    assert.equal(failureReason(await read(dbPath, 'ses_missing', null)), 'reply_not_found');
  });
});

const turn = (startedAt: number, endedAt: number): ConversationTurn => ({
  incarnation: ptyIncarnation(1),
  startedAt: new Date(startedAt).toISOString(),
  endedAt: new Date(endedAt).toISOString(),
  notBefore: new Date(startedAt).toISOString(),
  notAfter: new Date(endedAt).toISOString(),
  conversation: nativeRef(main),
});

/** The harness reads the store path from the runtime environment when it is called; set it only for that call. */
function readThroughHarness(dbPath: string, input: ConversationTurn | { readonly latest: null }) {
  const saved = process.env['OPENCODE_DB'];
  process.env['OPENCODE_DB'] = dbPath;
  try {
    return openCodeHarness.readConversation(
      { id: 1, harness: 'opencode', cwd: '/c' },
      unusedFolder,
      input,
    );
  } finally {
    if (saved === undefined) delete process.env['OPENCODE_DB'];
    else process.env['OPENCODE_DB'] = saved;
  }
}

test('harness: a turn with no assistant text is reply_not_found; a turn with one returns it', () =>
  withStore(async (dbPath) => {
    const toolOnly = await Effect.runPromiseExit(
      readThroughHarness(dbPath, turn(1796079476700, 1796079477000)),
    );
    assert.equal(failureReason(toolOnly), 'reply_not_found');
    const plain = await Effect.runPromiseExit(
      readThroughHarness(dbPath, turn(1796079473500, 1796079474899)),
    );
    assert.deepEqual(texts(plain), [
      'user: Reply with exactly the single word PONG and nothing else.',
      'assistant: PONG',
    ]);
    assert.deepEqual(await Effect.runPromise(readThroughHarness(dbPath, { latest: null })), []);
  }));

test('stored model: parsed from session_v2.model; null for a missing row or another shape', () =>
  withStore(
    async (dbPath) => {
      const model = (id: string) => Effect.runPromise(readOpenCodeSessionModel(dbPath, id));
      assert.deepEqual(await model(main), {
        id: 'deepseek-v4.1-flash-free',
        providerID: 'opencode',
        variant: null,
      });
      assert.deepEqual(await model(child), {
        id: 'deepseek-v4.1-flash-free',
        providerID: 'opencode',
        variant: 'default',
      });
      assert.deepEqual(await model('ses_alias'), {
        id: 'mock-r@isagi-42',
        providerID: 'mockv',
        variant: 'high',
      });
      assert.equal(await model('ses_shape'), null);
      assert.equal(await model('ses_missing'), null);
      const unreadable = await Effect.runPromiseExit(
        readOpenCodeSessionModel('/nonexistent/opencode.db', main),
      );
      assert.ok(Exit.isFailure(unreadable));
    },
    // Synthetic rows: an Isagi alias as P3-Q2 stored it, and a model column of another shape.
    `INSERT INTO session_v2 (id, project_id, slug, directory, version, model, time_created, time_updated)
       VALUES ('ses_alias', 'p', 's', '/d', '2.4.2', '{"id":"mock-r@isagi-42","providerID":"mockv","variant":"high"}', 0, 0);
     INSERT INTO session_v2 (id, project_id, slug, directory, version, model, time_created, time_updated)
       VALUES ('ses_shape', 'p', 's', '/d', '2.4.2', '"mock-r"', 0, 0);`,
  ));

test('store path: OPENCODE_DB, then XDG_DATA_HOME, then HOME', () => {
  assert.equal(openCodeStorePath({ HOME: '/h' }), '/h/.local/share/opencode/opencode.db');
  assert.equal(openCodeStorePath({ HOME: '/h', XDG_DATA_HOME: '/x' }), '/x/opencode/opencode.db');
  assert.equal(
    openCodeStorePath({ HOME: '/h', OPENCODE_DB: 'other.db' }),
    '/h/.local/share/opencode/other.db',
  );
  assert.equal(openCodeStorePath({ HOME: '/h', OPENCODE_DB: '/abs/db.sqlite' }), '/abs/db.sqlite');
});
