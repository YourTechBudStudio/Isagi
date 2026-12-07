import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { Effect, Stream } from 'effect';

import { fixturesDirectory, temporarySessionFolder, unusedFolder } from '../capture-fixtures.js';
import type {
  ConversationTurn,
  LaunchablePlan,
  SdkWorkerFactories,
  SdkWorkerSource,
} from '../contract.js';
import { nativeRef } from '../native-ref.js';
import { replyWindow } from '../observation/reply-window.js';
import { readCodexTurnReply } from './conversation.js';
import { codexHarness } from './harness.js';

const session = { id: 7, harness: 'codex' as const, cwd: '/work/repo' };
const launch = (resume: LaunchablePlan, options: { model?: string; effort?: string } = {}) =>
  Effect.runPromise(
    codexHarness.drivers.terminal.launch(session, {
      resume,
      folder: unusedFolder,
      dataRoot: '/data',
      envForProcess: () => Effect.succeed({}),
      ...options,
    }),
  );

test('terminal launch: the SessionStart hook always; resume <id> last only for Resume', async () => {
  const fresh = await launch({ _tag: 'Fresh' });
  assert.deepEqual(fresh.args.slice(0, 4), [
    '--enable',
    'hooks',
    '--dangerously-bypass-hook-trust',
    '-c',
  ]);
  assert.match(fresh.args[4] ?? '', /^hooks\.SessionStart=\[\{ matcher = "startup\|resume\|clear"/);
  assert.match(fresh.args[4] ?? '', /harness-integrations\/codex\/isagi-codex-hook\.mjs/);
  assert.equal(fresh.args.includes('resume'), false);
  assert.deepEqual(fresh.programStatus, { recordPath: unusedFolder.programStatusPath });
  assert.equal(fresh.envRemove, undefined);
  const resumed = await launch(
    { _tag: 'Resume', native: nativeRef('thread-1') },
    { model: 'gpt-5', effort: 'high' },
  );
  assert.deepEqual(resumed.args.slice(5), [
    '--model',
    'gpt-5',
    '-c',
    'model_reasoning_effort="high"',
    'resume',
    'thread-1',
  ]);
});

test('SDK worker: no args and no thread; sessionId comes from the resume plan', async () => {
  const options: Record<string, unknown>[] = [];
  const source: SdkWorkerSource = {
    sessionId: null,
    history: [],
    composeMessage: (prompt) => prompt,
    connect: () => Stream.empty,
    skills: Effect.succeed([]),
  };
  const factories: SdkWorkerFactories = {
    codex: (option) => {
      options.push({ ...option });
      return Effect.succeed({ ...source, sessionId: option.sessionId ?? null });
    },
  };
  const resumed = await Effect.runPromise(
    Effect.scoped(
      codexHarness.drivers.sdk.worker(session, {
        resume: { _tag: 'Resume', native: nativeRef('thread-1') },
        environment: { PATH: '/bin' },
        workers: factories,
      }),
    ),
  );
  assert.deepEqual(options, [
    { cwd: '/work/repo', environment: { PATH: '/bin' }, sessionId: 'thread-1' },
  ]);
  assert.equal(resumed.sessionId, 'thread-1');
  const fresh = await Effect.runPromise(
    Effect.scoped(
      codexHarness.drivers.sdk.worker(session, {
        resume: { _tag: 'Fresh' },
        environment: {},
        workers: factories,
      }),
    ),
  );
  assert.equal(fresh.sessionId, null);
  assert.deepEqual(options[1], { cwd: '/work/repo', environment: {} });
});

test('hook script: no harness.json writer; parse; tokens', () => {
  const [hook] = codexHarness.runtimeArtifacts('/data');
  assert.equal(hook?.content.includes('writeHarnessMetadata'), false);
  assert.equal(hook?.path, '/data/harness-integrations/codex/isagi-codex-hook.mjs');
  const raw = [
    JSON.stringify({ type: 'thread.started', thread_id: 't' }),
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'all done' } }),
  ].join('\n');
  assert.deepEqual(codexHarness.headless.parse(raw), {
    reply: 'all done',
    sessionId: null,
    usage: null,
    error: null,
  });
  const prompt = { modifiers: [{ kind: 'skill', name: 'isagi-docs' }], text: 'task' } as const;
  assert.equal(codexHarness.input.promptText(prompt), '$isagi-docs task');
  assert.deepEqual(codexHarness.input.prepareInput(prompt).slice(0, 3), [
    { write: '\x1b[200~$isagi-docs \x1b[201~' },
    { pauseMs: 100 },
    { write: '\x1b[200~task\x1b[201~' },
  ]);
  assert.equal(codexHarness.input.newline, '\n');
  assert.deepEqual(codexHarness.input.interrupt, [{ write: '\x1b' }]);
});

// ---- Reply selection, over the captured turn1 rollout -------------------------------------------------------------

const thread = '01a2291e-5a1b-7143-9d3f-0b477bca0239';
const records = [
  {
    harness: 'codex' as const,
    harnessSessionId: thread,
    event: { transcript_path: join(fixturesDirectory('codex'), 'turn1.rollout.jsonl') },
  },
];
const turn = (fields: Partial<ConversationTurn>): ConversationTurn => ({
  incarnation: 'pty:1',
  startedAt: '2026-11-29T21:03:12.287Z',
  endedAt: '2026-11-29T21:03:14.544Z',
  notBefore: '2026-11-29T21:03:06.250Z',
  notAfter: null,
  conversation: nativeRef(thread),
  ...fields,
});

const reply = async (fields: Partial<ConversationTurn>) => {
  const { folder, cleanup } = temporarySessionFolder();
  try {
    return await Effect.runPromise(
      readCodexTurnReply({
        agentSessionId: 7,
        conversation: thread,
        records,
        window: replyWindow(turn(fields)),
        codexDirectory: join(folder.directory, '.codex'),
      }),
    );
  } finally {
    cleanup();
  }
};

test('reply: the first task_started in the window through its task_complete', async () => {
  // The fixture excerpt keeps response items, not the item_completed records the projection reads, so the selected
  // turn projects to no messages; selection itself is what this asserts (null would be reply not found).
  assert.deepEqual(await reply({}), []);
});

test('reply: the selected slice is projected, and a second task in the window is not reached', async () => {
  const { folder, cleanup } = temporarySessionFolder();
  try {
    const rollout = join(folder.directory, 'rollout.jsonl');
    const event = (timestamp: string, payload: Record<string, unknown>) =>
      `${JSON.stringify({ timestamp, type: 'event_msg', payload })}\n`;
    writeFileSync(
      rollout,
      event('2026-11-29T21:03:12.310Z', { type: 'task_started', turn_id: 'a' }) +
        event('2026-11-29T21:03:13.000Z', {
          type: 'item_completed',
          item: { type: 'AgentMessage', content: [{ type: 'Text', text: 'first reply' }] },
        }) +
        event('2026-11-29T21:03:14.546Z', { type: 'task_complete', turn_id: 'a' }) +
        event('2026-11-29T21:03:15.000Z', { type: 'task_started', turn_id: 'b' }) +
        event('2026-11-29T21:03:15.500Z', {
          type: 'item_completed',
          item: { type: 'AgentMessage', content: [{ type: 'Text', text: 'second reply' }] },
        }) +
        event('2026-11-29T21:03:16.000Z', { type: 'task_complete', turn_id: 'b' }),
    );
    const messages = await Effect.runPromise(
      readCodexTurnReply({
        agentSessionId: 7,
        conversation: thread,
        records: [
          { harness: 'codex', harnessSessionId: thread, event: { transcript_path: rollout } },
        ],
        window: replyWindow(turn({})),
        codexDirectory: join(folder.directory, '.codex'),
      }),
    );
    assert.deepEqual(messages, [
      { role: 'assistant', parts: [{ type: 'text', text: 'first reply' }] },
    ]);
  } finally {
    cleanup();
  }
});

test('reply: a window clipped before the task_started, or ending before the task_complete, finds nothing', async () => {
  // The previous turn (or readiness) bounds the window after this turn's task_started.
  assert.equal(await reply({ notBefore: '2026-11-29T21:03:12.320Z' }), null);
  // The next turn's start bounds it before this turn's task_complete.
  assert.equal(await reply({ notAfter: '2026-11-29T21:03:14.000Z' }), null);
});
