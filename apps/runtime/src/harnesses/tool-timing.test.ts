/**
 * One rule for every harness: a stored tool call restores with the times its harness recorded, and says
 * `undefined` where the harness recorded none. The table names every harness, so a new one must join it.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { SessionMessage } from '@anthropic-ai/claude-agent-sdk';

import type { AgentHarness } from '@isagi/shared/contracts';

import { childStepsToEntries, initialChildSteps } from './antigravity/sdk/fluidcast-transcript.js';
import { parseAgyTranscriptLine } from './antigravity/transcript.js';
import { historyEntries as claudeHistory } from './claude/sdk/transcript.js';
import { command, itemCompleted, itemStarted, main } from './codex/sdk/frames-testing.js';
import { itemOf } from './codex/sdk/protocol.js';
import { historyEntries as codexHistory } from './codex/sdk/transcript.js';
import { initialTurnState, step as stepCodexTurn } from './codex/sdk/turn.js';
import type { LiveSdkEntry } from './drivers/sdk/index.js';
import { projectOpenCodeMessagesToEntries } from './opencode/sdk/hydrate.js';
import { projectPiEntriesToHistory, projectPiMessagesToEntries } from './pi/sdk/hydrate.js';
import { createInitialPiTurnState, stepPiTurn } from './pi/sdk/turn.js';

const startedAt = Date.parse('2026-12-04T05:36:46Z');
const finishedAt = startedAt + 4_000;
const iso = (at: number) => new Date(at).toISOString();

const timingOf = (entries: readonly LiveSdkEntry[]) => {
  const call = entries.find((entry) => entry._tag === 'toolCall');
  const result = entries.find((entry) => entry._tag === 'toolResult');
  assert.ok(call && result, 'the call and its result are both restored');
  return {
    startedAt: call.startedAt,
    finishedAt: result.finishedAt,
    durationMs: result.durationMs,
  };
};

const claude = (timed: boolean) => {
  const row = (type: 'assistant' | 'user', uuid: string, content: unknown, at: number) =>
    ({
      type,
      uuid,
      session_id: 's',
      parent_tool_use_id: null,
      message: { role: type, content },
      ...(timed ? { timestamp: iso(at) } : {}),
    }) as unknown as SessionMessage;
  return claudeHistory(
    [
      row(
        'assistant',
        'u1',
        [{ type: 'tool_use', id: 't', name: 'Bash', input: { command: 'ls' } }],
        startedAt,
      ),
      row('user', 'u2', [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }], finishedAt),
    ],
    [],
  );
};

const codex = (recorded: Readonly<Record<string, number>>) => {
  const item = itemOf({ ...command('t'), durationMs: null, ...recorded });
  assert.ok(item);
  return codexHistory('main', new Map([['main', [item]]]));
};

const opencode = (timed: boolean) =>
  projectOpenCodeMessagesToEntries(
    [
      {
        id: 'm',
        type: 'assistant',
        content: [
          {
            type: 'tool',
            id: 't',
            name: 'shell',
            state: { status: 'completed', input: { command: 'ls' }, content: [], metadata: {} },
            ...(timed ? { time: { created: startedAt, completed: finishedAt } } : {}),
          },
        ],
      },
    ],
    'resume',
  ).entries.map(({ entry }) => entry);

/** One assistant message calling a tool per result, then those results, as bare Pi messages. */
const piMessages = (call: object, ...results: readonly object[]) => [
  {
    role: 'assistant',
    content: results.map((_, index) => ({
      type: 'toolCall',
      id: `t${index}`,
      name: 'bash',
      arguments: { command: 'ls' },
    })),
    ...call,
  },
  ...results.map((result, index) => ({
    role: 'toolResult',
    toolCallId: `t${index}`,
    toolName: 'bash',
    content: [{ type: 'text', text: 'ok' }],
    ...result,
  })),
];

/** A sub-agent transcript: messages alone. */
const piBare = (call: object, ...results: readonly object[]) =>
  projectPiMessagesToEntries(piMessages(call, ...results)).entries;

/** A stored session: each message in an entry stamped when the message was written. */
const piSession = (writtenAt: readonly number[] | null, call: object, result: object) =>
  projectPiEntriesToHistory(
    piMessages(call, result).map((message, index) => ({
      id: `e${index}`,
      parentId: index === 0 ? null : `e${index - 1}`,
      type: 'message',
      ...(writtenAt ? { timestamp: iso(writtenAt[index]!) } : {}),
      message,
    })),
    'e1',
  ).entries;

const antigravity = (timed: boolean) => {
  const step = (record: object) => {
    const parsed = parseAgyTranscriptLine(JSON.stringify(record));
    assert.ok(parsed);
    return parsed;
  };
  const [, entries] = childStepsToEntries(
    initialChildSteps,
    [
      step({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        source: 'MODEL',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'ls' } }],
        ...(timed ? { created_at: iso(startedAt) } : {}),
      }),
      step({
        step_index: 2,
        type: 'GENERIC',
        status: 'DONE',
        source: 'SYSTEM',
        content: timed
          ? `Created At: ${iso(startedAt)}\nCompleted At: ${iso(finishedAt)}\nok`
          : 'ok',
      }),
    ],
    { conversationId: 'child', parentToolUseId: 'call' },
  );
  return entries;
};

const restored: Record<
  AgentHarness,
  { readonly timed: readonly LiveSdkEntry[]; readonly untimed: readonly LiveSdkEntry[] }
> = {
  claude: { timed: claude(true), untimed: claude(false) },
  codex: {
    timed: codex({ startedAtMs: startedAt, completedAtMs: finishedAt }),
    untimed: codex({}),
  },
  opencode: { timed: opencode(true), untimed: opencode(false) },
  pi: {
    // The model began its message well before the entry was written and the tool started.
    timed: piSession(
      [startedAt, finishedAt],
      { timestamp: startedAt - 20_000 },
      { timestamp: finishedAt },
    ),
    untimed: piSession(null, {}, {}),
  },
  antigravity: { timed: antigravity(true), untimed: antigravity(false) },
};

describe('restored tool timing', () => {
  for (const [harness, { timed, untimed }] of Object.entries(restored)) {
    test(`${harness}: recorded times are kept`, () => {
      assert.deepEqual(timingOf(timed), { startedAt, finishedAt, durationMs: undefined });
    });
    test(`${harness}: unrecorded times stay unknown`, () => {
      assert.deepEqual(timingOf(untimed), {
        startedAt: undefined,
        finishedAt: undefined,
        durationMs: undefined,
      });
    });
  }

  test('codex: the measured duration fills in only for a span that was not recorded', () => {
    assert.equal(timingOf(codex({ durationMs: 3_000 })).durationMs, 3_000);
    assert.equal(
      timingOf(codex({ startedAtMs: startedAt, completedAtMs: finishedAt, durationMs: 3_000 }))
        .durationMs,
      undefined,
    );
  });

  test('codex: a live call first seen as it completes uses its measured duration', () => {
    const live = (seenStart: boolean) => {
      const item = { ...command('t'), durationMs: 3_000 };
      let state = initialTurnState(main);
      let result: Extract<LiveSdkEntry, { readonly _tag: 'toolResult' }> | undefined;
      for (const frame of [...(seenStart ? [itemStarted(item)] : []), itemCompleted(item)]) {
        const [next, events] = stepCodexTurn(state, frame);
        state = next;
        for (const event of events) {
          if (event._tag === 'Entry' && event.entry._tag === 'toolResult') result = event.entry;
        }
      }
      assert.ok(result);
      return result.durationMs;
    };
    assert.equal(live(false), 3_000);
    assert.equal(live(true), undefined);
  });

  test("pi: a bare message's tools start when it ends, never when the model began it", () => {
    const began = startedAt - 20_000;
    const measured = piBare({ timestamp: began, durationMs: 20_000 }, { timestamp: finishedAt });
    assert.deepEqual(timingOf(measured), { startedAt, finishedAt, durationMs: undefined });
    const unmeasured = piBare({ timestamp: began }, { timestamp: finishedAt });
    assert.equal(timingOf(unmeasured).startedAt, undefined);
  });

  test('pi: parallel results written together keep their own measured durations', () => {
    const entries = piBare(
      { timestamp: startedAt },
      { timestamp: finishedAt, durationMs: 200 },
      { timestamp: finishedAt, durationMs: 3_900 },
    );
    assert.deepEqual(
      entries.flatMap((entry) => (entry._tag === 'toolResult' ? [entry.durationMs] : [])),
      [200, 3_900],
    );
  });

  test('pi: a live result carries the same measurement a restored one will', () => {
    const { events } = stepPiTurn(createInitialPiTurnState({ sessionId: 's', isResume: false }), {
      _tag: 'RpcEvent',
      event: { type: 'tool_execution_end', toolCallId: 't', toolName: 'bash', durationMs: 200 },
      nowMs: finishedAt,
    });
    const result = events.flatMap((event) =>
      event._tag === 'Entry' && event.entry._tag === 'toolResult' ? [event.entry] : [],
    )[0];
    assert.deepEqual([result?.finishedAt, result?.durationMs], [finishedAt, 200]);
  });
});
