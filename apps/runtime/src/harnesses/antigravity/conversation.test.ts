/**
 * The transcript reader (program design §3.6, §4.4) over captured agy 1.5.20 transcripts, placed under a temporary
 * home directory: the reader never reads the real `~/.gemini`.
 */
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { Effect, Exit } from 'effect';

import { makeLogCapture } from '../../../test/test-support.js';
import { fixturesDirectory } from '../capture-fixtures.js';
import type { ConversationUnavailable } from '../contract.js';
import type { ConversationMessage } from '../types.js';
import {
  messagesFromSteps,
  parseAntigravityTranscript,
  readAntigravityConversation,
  selectTurnSteps,
} from './conversation.js';
import { agyTranscriptPaths } from './paths.js';

const alpha = '0c5587cf-81fd-42ee-8037-779266a9db13';
const theta = '02dc31c8-0441-4235-a236-1b2ace602585';

const transcriptFixture = (name: string) =>
  join(fixturesDirectory('antigravity'), 'transcripts', `${name}.jsonl`);

/** A temporary home holding the given conversations' transcripts where agy keeps them. */
const withHome = async (conversations: readonly string[], run: (home: string) => Promise<void>) => {
  const home = mkdtempSync(join(tmpdir(), 'isagi-agy-home-'));
  try {
    for (const conversation of conversations) {
      const paths = agyTranscriptPaths(conversation, home);
      mkdirSync(dirname(paths.transcript), { recursive: true });
      copyFileSync(transcriptFixture(`${conversation}.transcript`), paths.transcript);
      try {
        copyFileSync(transcriptFixture(`${conversation}.transcript_full`), paths.full);
      } catch {
        // Not every fixture conversation keeps its full transcript.
      }
    }
    await run(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
};

const read = (input: Omit<Parameters<typeof readAntigravityConversation>[0], 'agentSessionId'>) =>
  Effect.runPromiseExit(readAntigravityConversation({ agentSessionId: 1, ...input }));

const texts = (messages: readonly ConversationMessage[]) =>
  messages.map((message) => [message.role, message.parts.map((part) => part.text).join('')]);

const replyNotFound = (exit: Exit.Exit<unknown, ConversationUnavailable>) => {
  assert.ok(Exit.isFailure(exit));
  assert.deepEqual(exit.cause.reasons[0]?._tag === 'Fail' ? exit.cause.reasons[0].error : null, {
    _tag: 'ConversationUnavailable',
    reason: 'reply_not_found',
  });
};

const success = <A>(exit: Exit.Exit<A, unknown>): A => {
  assert.ok(Exit.isSuccess(exit), `expected success, got ${String(exit)}`);
  return exit.value;
};

test('parse: steps keep their index, type, whole-second time, content and truncation', () => {
  const steps = parseAntigravityTranscript(
    readFileSync(transcriptFixture(`${theta}.transcript`), 'utf8'),
  );
  assert.equal(steps.length, 25);
  assert.deepEqual(steps[0], {
    stepIndex: 0,
    type: 'USER_INPUT',
    createdAt: Date.parse('2026-11-30T22:16:05Z'),
    content: steps[0]?.content,
    truncated: false,
  });
  assert.equal(steps[3]?.content, null, 'a tool-call step has no content');
  assert.equal(steps[4]?.truncated, true);
  assert.deepEqual(
    parseAntigravityTranscript(
      'not json\n{"type":7}\n[]\n{"type":"FUTURE_STEP","created_at":"soon"}\n',
    ),
    [{ stepIndex: null, type: 'FUTURE_STEP', createdAt: null, content: null, truncated: false }],
  );
});

test('B1 worked example: the turn anchors on its own prompt and its reply is the final planner response', () =>
  withHome([theta], async (home) => {
    const turn = { startedAt: '2026-11-30T22:16:08.455Z', endedAt: '2026-11-30T22:16:28.750Z' };
    const messages = success(await read({ conversation: theta, turn, home }));
    assert.deepEqual(texts(messages), [
      [
        'user',
        'Use your file viewing tool to read big.txt in full, then reply with only the word read.',
      ],
      ['assistant', 'read'],
    ]);
    const steps = parseAntigravityTranscript(
      readFileSync(transcriptFixture(`${theta}.transcript`), 'utf8'),
    );
    assert.deepEqual(
      selectTurnSteps(steps, turn)?.map((step) => step.stepIndex),
      [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13],
    );
    // The interrupted turn after it anchors on step 14 and has no planner text.
    replyNotFound(
      await read({
        conversation: theta,
        turn: { startedAt: '2026-11-30T22:16:30.546Z', endedAt: '2026-11-30T22:16:31.000Z' },
        home,
      }),
    );
  }));

test('A2: an interrupted turn reads reply_not_found; a resumed turn skips the system message', () =>
  withHome([alpha], async (home) => {
    replyNotFound(
      await read({
        conversation: alpha,
        turn: { startedAt: '2026-11-30T22:14:42.640Z', endedAt: '2026-11-30T22:14:44.180Z' },
        home,
      }),
    );
    const resumed = success(
      await read({
        conversation: alpha,
        turn: { startedAt: '2026-11-30T22:14:38.090Z', endedAt: '2026-11-30T22:14:39.500Z' },
        home,
      }),
    );
    assert.deepEqual(texts(resumed), [
      ['user', 'Reply with only the word epsilon.'],
      ['assistant', 'epsilon'],
    ]);
    // The next turn after the interruption, stamped 6 s later, reads its own reply.
    const zeta = success(
      await read({
        conversation: alpha,
        turn: { startedAt: '2026-11-30T22:14:48.420Z', endedAt: '2026-11-30T22:14:50.000Z' },
        home,
      }),
    );
    assert.deepEqual(texts(zeta).at(-1), ['assistant', 'zeta']);
  }));

test('the latest read returns the whole conversation', () =>
  withHome([alpha], async (home) => {
    const messages = success(await read({ conversation: alpha, home }));
    assert.deepEqual(
      texts(messages)
        .filter(([role]) => role === 'assistant')
        .map(([, text]) => text),
      ['alpha', 'beta', 'delta', 'epsilon', 'zeta'],
    );
    assert.equal(texts(messages).filter(([role]) => role === 'user').length, 6);
  }));

const step = (
  index: number,
  type: string,
  createdAt: string,
  content?: string,
  truncated = false,
) =>
  JSON.stringify({
    step_index: index,
    type,
    created_at: createdAt,
    ...(content === undefined ? {} : { content }),
    ...(truncated ? { truncated_fields: ['content'] } : {}),
  });

const writeTranscript = (
  home: string,
  conversation: string,
  lines: readonly string[],
  full?: readonly string[],
) => {
  const paths = agyTranscriptPaths(conversation, home);
  mkdirSync(dirname(paths.transcript), { recursive: true });
  writeFileSync(paths.transcript, `${lines.join('\n')}\n`);
  if (full !== undefined) writeFileSync(paths.full, `${full.join('\n')}\n`);
};

const synthetic = '11111111-2222-4333-8444-555555555555';

test('a truncated reply is read whole from transcript_full.jsonl, and kept trimmed when that file is missing', () =>
  withHome([], async (home) => {
    const trimmed = [
      step(0, 'USER_INPUT', '2026-11-30T10:00:05Z', '<USER_REQUEST>\nlong one\n</USER_REQUEST>'),
      step(1, 'PLANNER_RESPONSE', '2026-11-30T10:00:05Z', 'start…<trimmed>', true),
    ];
    const turn = { startedAt: '2026-11-30T10:00:05.400Z', endedAt: '2026-11-30T10:00:09.000Z' };
    writeTranscript(home, synthetic, trimmed, [
      step(0, 'USER_INPUT', '2026-11-30T10:00:05Z', '<USER_REQUEST>\nlong one\n</USER_REQUEST>'),
      step(1, 'PLANNER_RESPONSE', '2026-11-30T10:00:05Z', 'start and the whole rest'),
    ]);
    assert.deepEqual(texts(success(await read({ conversation: synthetic, turn, home }))).at(-1), [
      'assistant',
      'start and the whole rest',
    ]);
    rmSync(agyTranscriptPaths(synthetic, home).full);
    assert.deepEqual(texts(success(await read({ conversation: synthetic, turn, home }))).at(-1), [
      'assistant',
      'start…<trimmed>',
    ]);
  }));

test('a prompt stamped in the second before the turn start, after an interrupted turn, still anchors it', () => {
  const steps = parseAntigravityTranscript(
    [
      step(0, 'USER_INPUT', '2026-11-30T10:00:01Z', 'interrupted'),
      step(1, 'USER_INPUT', '2026-11-30T10:00:04Z', 'this one'),
      step(2, 'PLANNER_RESPONSE', '2026-11-30T10:00:04Z', 'reply'),
    ].join('\n'),
  );
  // `working` at 05.004 for a prompt step written at 04.995: the previous turn ended at this turn's own start.
  const selected = selectTurnSteps(steps, {
    startedAt: '2026-11-30T10:00:05.004Z',
    endedAt: '2026-11-30T10:00:06.000Z',
  });
  assert.deepEqual(texts(messagesFromSteps(selected ?? [])), [
    ['user', 'this one'],
    ['assistant', 'reply'],
  ]);
});

test('two prompts stamped in the same second are a tie: no anchor', () => {
  const steps = parseAntigravityTranscript(
    [
      step(0, 'USER_INPUT', '2026-11-30T10:00:05Z', 'first'),
      step(1, 'PLANNER_RESPONSE', '2026-11-30T10:00:05Z', 'one'),
      step(2, 'USER_INPUT', '2026-11-30T10:00:05Z', 'second'),
      step(3, 'PLANNER_RESPONSE', '2026-11-30T10:00:05Z', 'two'),
    ].join('\n'),
  );
  assert.equal(
    selectTurnSteps(steps, {
      startedAt: '2026-11-30T10:00:05.300Z',
      endedAt: '2026-11-30T10:00:05.900Z',
    }),
    null,
  );
  // No prompt near the start at all.
  assert.equal(
    selectTurnSteps(steps, {
      startedAt: '2026-11-30T10:00:09.000Z',
      endedAt: '2026-11-30T10:00:10.000Z',
    }),
    null,
  );
});

test('user text: the inside of <USER_REQUEST>, else the whole content (a skill expansion)', () => {
  const messages = messagesFromSteps(
    parseAntigravityTranscript(
      [
        step(
          0,
          'USER_INPUT',
          '2026-11-30T10:00:01Z',
          '<USER_REQUEST>\nline one\nline two\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nx\n</ADDITIONAL_METADATA>',
        ),
        step(
          1,
          'USER_INPUT',
          '2026-11-30T10:00:02Z',
          '/review is a [Slash Command]:\n<SKILL>…</SKILL>',
        ),
        step(2, 'SYSTEM_MESSAGE', '2026-11-30T10:00:02Z', 'system'),
        step(3, 'GENERIC', '2026-11-30T10:00:02Z', 'tool output'),
        step(4, 'PLANNER_RESPONSE', '2026-11-30T10:00:02Z', ''),
      ].join('\n'),
    ),
  );
  assert.deepEqual(messages, [
    { role: 'user', parts: [{ type: 'text', text: 'line one\nline two' }] },
    {
      role: 'user',
      parts: [{ type: 'text', text: '/review is a [Slash Command]:\n<SKILL>…</SKILL>' }],
    },
  ]);
});

test('a conversation value that is not a lower-case UUID is never joined into a path', () =>
  withHome([alpha], async (home) => {
    for (const conversation of ['../../../etc', alpha.toUpperCase(), '', `${alpha}/..`]) {
      assert.deepEqual(success(await read({ conversation, home })), [], conversation);
      replyNotFound(
        await read({
          conversation,
          turn: { startedAt: '2026-11-30T22:13:05.400Z', endedAt: '2026-11-30T22:13:06.000Z' },
          home,
        }),
      );
    }
  }));

test('a missing transcript reads as none; an unreadable one is logged and reads as none', () =>
  withHome([], async (home) => {
    assert.deepEqual(success(await read({ conversation: synthetic, home })), []);
    const logs = makeLogCapture();
    mkdirSync(agyTranscriptPaths(synthetic, home).transcript, { recursive: true });
    const exit = await Effect.runPromiseExit(
      readAntigravityConversation({ agentSessionId: 7, conversation: synthetic, home }).pipe(
        Effect.provide(logs.layer),
      ),
    );
    assert.deepEqual(success(exit), []);
    const warning = logs.lines.find(
      (line) => line.message === 'Antigravity transcript could not be read',
    );
    assert.equal(warning?.annotations.agentSessionId, 7);
    assert.equal(warning?.annotations.conversation, synthetic);
  }));
