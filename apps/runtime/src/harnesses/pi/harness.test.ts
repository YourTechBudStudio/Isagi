import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { Effect } from 'effect';

import { fixturesDirectory, temporarySessionFolder, unusedFolder } from '../capture-fixtures.js';
import type { ConversationTurn, LaunchablePlan } from '../contract.js';
import { parseJsonlRecord } from '../ledger.js';
import { nativeRef } from '../native-ref.js';
import { replyWindow } from '../observation/reply-window.js';
import { piExtensionSource } from './artifacts.js';
import { readPiConversationIn } from './conversation.js';
import { piHarness } from './harness.js';

const session = { id: 7, harness: 'pi' as const, cwd: '/work/repo' };
const launch = (resume: LaunchablePlan, options: { model?: string; effort?: string } = {}) =>
  Effect.runPromise(
    piHarness.drivers.terminal.launch(session, {
      resume,
      folder: unusedFolder,
      dataRoot: '/data',
      envForProcess: () => Effect.succeed({}),
      ...options,
    }),
  );

test('terminal launch: --session only for Resume; no environment switch; program status recorded', async () => {
  const fresh = await launch({ _tag: 'Fresh' });
  assert.deepEqual(fresh.args, ['-e', '/data/harness-integrations/pi/isagi-session.ts']);
  assert.deepEqual(fresh.programStatus, { recordPath: unusedFolder.programStatusPath });
  assert.equal(fresh.envOverrides, undefined);
  const resumed = await launch(
    { _tag: 'Resume', native: nativeRef('p-1') },
    { model: 'm', effort: 'low' },
  );
  assert.deepEqual(resumed.args, [
    '--session',
    'p-1',
    '--model',
    'm',
    '--thinking',
    'low',
    '-e',
    '/data/harness-integrations/pi/isagi-session.ts',
  ]);
});

test('Pi wires its SDK driver with resume support and omits readQuota; tokens and parse', () => {
  assert.equal('sdk' in piHarness.drivers, true);
  assert.equal(piHarness.drivers.sdk.protocolLabel, 'Pi RPC');
  assert.equal(typeof piHarness.drivers.sdk.listResumableSessions, 'function');
  assert.equal('readQuota' in piHarness, false);
  const skill = { modifiers: [{ kind: 'skill', name: 'isagi-docs' }], text: 'task' } as const;
  assert.equal(piHarness.input.promptText(skill), '/skill:isagi-docs task');
  assert.deepEqual(piHarness.input.prepareInput(skill)[0], {
    write: '\x1b[200~/skill:isagi-docs \x1b[201~',
  });
  assert.equal(
    piHarness.input.promptText({
      modifiers: [{ kind: 'command', name: 'review' }],
      text: undefined,
    }),
    '/review',
  );
  assert.deepEqual(piHarness.input.interrupt, [{ write: '\x1b' }]);
  const parsed = piHarness.headless.parse('');
  assert.equal(parsed.sessionId, null);
  assert.equal(parsed.usage, null);
});

test('the extension records agent_start, agent_end and session_start only for reason "new"', async () => {
  const { folder, cleanup } = temporarySessionFolder();
  const saved = { ...process.env };
  try {
    Object.assign(process.env, {
      ISAGI_HARNESS_ARTIFACT_DIRECTORY: folder.directory,
      ISAGI_AGENT_SESSION_ID: '7',
      ISAGI_PTY_PROCESS_ID: '3',
    });
    const source = piExtensionSource();
    assert.equal(source.includes('writeHarnessMetadata'), false);
    assert.equal(source.includes('message_end'), false);
    assert.equal(source.includes('agent_error'), false);
    const extensionPath = join(folder.directory, 'isagi-session.ts');
    writeFileSync(extensionPath, source);
    const extension = (await import(pathToFileURL(extensionPath).href)) as {
      default: (pi: unknown) => void;
    };
    const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<void>>();
    extension.default({ on: (name: string, handler: never) => handlers.set(name, handler) });
    assert.deepEqual([...handlers.keys()].sort(), ['agent_end', 'agent_start', 'session_start']);
    let sessionId = 'p-1';
    const ctx = { sessionManager: { getSessionId: () => sessionId } };
    await handlers.get('session_start')?.({ reason: 'startup' }, ctx);
    await handlers.get('agent_start')?.({}, ctx);
    await handlers.get('agent_end')?.({}, ctx);
    sessionId = 'p-2';
    await handlers.get('session_start')?.(
      { reason: 'new', previousSessionFile: '/s/p-1.jsonl' },
      ctx,
    );
    const records = ['p-1', 'p-2'].flatMap((id) =>
      readFileSync(
        join(folder.directory, `${Buffer.from(id).toString('hex')}.harness.jsonl`),
        'utf8',
      )
        .split('\n')
        .filter((line) => line.trim())
        .map((line) => parseJsonlRecord(line)),
    );
    assert.deepEqual(
      records.map((record) => [
        record?.harnessSessionId,
        record?.nativeEvent,
        record?.ptyProcessId,
      ]),
      [
        ['p-1', 'agent_start', 3],
        ['p-1', 'agent_end', 3],
        ['p-2', 'session_start', 3],
      ],
    );
    assert.deepEqual(records[2]?.event, {
      nativeEvent: 'session_start',
      reason: 'new',
      previousSessionFile: '/s/p-1.jsonl',
    });
  } finally {
    process.env = saved;
    cleanup();
  }
});

// ---- Reply selection over the captured session files --------------------------------------------------------------

const turn = (fields: Partial<ConversationTurn>): ConversationTurn => ({
  incarnation: 'pty:1',
  startedAt: '2026-11-29T21:04:05.301Z',
  endedAt: '2026-11-29T21:04:06.826Z',
  notBefore: '2026-11-29T21:03:57.210Z',
  notAfter: '2026-11-29T21:04:18.015Z',
  conversation: nativeRef('01a2291f-2681-714a-95b3-0390b2b61abb'),
  ...fields,
});

test('reply: the turn fence keeps the entries inside the window', async () => {
  const { folder, cleanup } = temporarySessionFolder();
  try {
    const piDirectory = join(folder.directory, '.pi');
    const project = join(piDirectory, 'agent', 'sessions', '-work-repo-');
    mkdirSync(project, { recursive: true });
    for (const file of [
      '2026-11-29T21-03-57-057Z_01a2291f-2681-714a-95b3-0390b2b61abb.jsonl',
      '2026-11-29T21-04-10-027Z_01a2291f-592b-714a-95b3-03939659cdbf.jsonl',
    ]) {
      copyFileSync(join(fixturesDirectory('pi'), 'sessions', file), join(project, file));
    }
    const read = (fields: Partial<ConversationTurn>) =>
      Effect.runPromise(
        readPiConversationIn({
          agentSessionId: 7,
          cwd: '/work/repo',
          conversation: '01a2291f-2681-714a-95b3-0390b2b61abb',
          window: replyWindow(turn(fields)),
          piDirectory,
        }),
      );
    assert.deepEqual(await read({}), [
      { role: 'user', parts: [{ type: 'text', text: 'reply ok' }] },
      { role: 'assistant', parts: [{ type: 'text', text: 'ok' }] },
    ]);
    // A window that ends before the assistant entry leaves only the prompt.
    assert.deepEqual(
      await read({ endedAt: '2026-11-29T21:04:05.302Z', notAfter: '2026-11-29T21:04:05.400Z' }),
      [{ role: 'user', parts: [{ type: 'text', text: 'reply ok' }] }],
    );
  } finally {
    cleanup();
  }
});
