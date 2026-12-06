import assert from 'node:assert/strict';
import test from 'node:test';

import type { ConversationMessage, ObservedTurn } from '../../harnesses/index.js';
import {
  classifyLatestTurn,
  flattenConversationMessages,
  hasGapSince,
  lastAssistantText,
  toAgentLatestTurn,
} from './latest-turn.js';

function at(seconds: number) {
  return new Date(Date.UTC(2026, 10, 29) + seconds * 1000).toISOString();
}

function turn(
  seq: number,
  startedAt: number,
  end: ObservedTurn['end'] = null,
  interrupted = false,
): ObservedTurn {
  return {
    ref: { agentSessionId: 7, seq },
    incarnation: 'pty:1',
    startedAt: at(startedAt),
    end,
    interrupted,
  };
}

const ended = (seconds: number) => ({ at: at(seconds), outcome: 'ended' }) as const;

function classify(input: {
  readonly turns?: readonly ObservedTurn[];
  readonly gaps?: readonly number[];
  readonly since?: number | undefined;
  readonly live?: boolean;
  readonly trustedObservation?: boolean;
  readonly now?: number;
}) {
  return classifyLatestTurn({
    agentSessionId: 7,
    turns: input.turns ?? [],
    gaps: (input.gaps ?? []).map(at),
    since: input.since === undefined ? undefined : at(input.since),
    live: input.live ?? true,
    trustedObservation: input.trustedObservation ?? true,
    now: at(input.now ?? 20),
  });
}

test('no turn at or after since returns none when live', () => {
  assert.deepEqual(classify({ turns: [turn(1, 5, ended(6))], since: 10, live: true }), {
    status: 'none',
  });
});

test('a turn that ended with no gap since its start is classified as ended', () => {
  const t = turn(1, 11, ended(12));
  assert.deepEqual(classify({ turns: [t], since: 10 }), {
    status: 'ended',
    turn: t,
    endedAt: at(12),
  });
});

test('a turn started exactly at since counts: both times are the runtime clock', () => {
  assert.equal(classify({ turns: [turn(1, 10, ended(12))], since: 10 }).status, 'ended');
});

test('an open turn preserves interrupted: false vs true', () => {
  const active = turn(1, 11, null, false);
  assert.deepEqual(classify({ turns: [active], since: 10 }), {
    status: 'open',
    turn: active,
    interrupted: false,
  });
  const interrupted = turn(1, 11, null, true);
  assert.deepEqual(classify({ turns: [interrupted], since: 10 }), {
    status: 'open',
    turn: interrupted,
    interrupted: true,
  });
});

test('an ambiguous turn is classified as ambiguous', () => {
  const ambiguous = turn(1, 11, { at: at(12), outcome: 'ambiguous' });
  assert.deepEqual(classify({ turns: [ambiguous], since: 10 }), {
    status: 'ambiguous',
    turn: ambiguous,
  });
});

test('a gap at or after the latest turn start is gapped (strict gap rule)', () => {
  const t = turn(1, 11, ended(13));
  assert.deepEqual(classify({ turns: [t], gaps: [12], since: 10 }), {
    status: 'gapped',
    turn: t,
  });
  assert.deepEqual(classify({ turns: [t], gaps: [11], since: 10 }), {
    status: 'gapped',
    turn: t,
  });
});

test('a gap before the turn start never invalidates the turn', () => {
  assert.equal(classify({ turns: [turn(1, 11, ended(12))], gaps: [5], since: 10 }).status, 'ended');
});

test('a later clean turn after the gap answers the classification', () => {
  const clean = turn(2, 14, ended(15));
  const result = classify({
    turns: [turn(1, 11, { at: at(12), outcome: 'ambiguous' }), clean],
    gaps: [12],
    since: 10,
  });
  assert.deepEqual(result, { status: 'ended', turn: clean, endedAt: at(15) });
});

test('the newest turn wins: a manually continued turn overrides an earlier failure', () => {
  const second = turn(2, 13, ended(14));
  const result = classify({
    turns: [turn(1, 11, { at: at(12), outcome: 'failed', reason: 'harness_error' }), second],
    since: 10,
  });
  assert.deepEqual(result, { status: 'ended', turn: second, endedAt: at(14) });
});

test('equal start times break ties by higher seq', () => {
  const second = turn(2, 11, null, false);
  const result = classify({ turns: [turn(1, 11, ended(12)), second], since: 10 });
  assert.deepEqual(result, { status: 'open', turn: second, interrupted: false });
});

test('failed turns preserve harness_error, new_start_supersedes, and session_died reasons', () => {
  for (const reason of ['harness_error', 'new_start_supersedes', 'session_died'] as const) {
    const t = turn(1, 11, { at: at(12), outcome: 'failed', reason });
    assert.deepEqual(classify({ turns: [t], since: 10 }), {
      status: 'failed',
      turn: t,
      endedAt: at(12),
      reason,
    });
  }
});

test('another session’s turns are never considered', () => {
  const other: ObservedTurn = { ...turn(1, 11, ended(12)), ref: { agentSessionId: 8, seq: 1 } };
  assert.deepEqual(classify({ turns: [other], since: 10 }), { status: 'none' });
});

test('since === undefined considers all turns for the session', () => {
  const first = turn(1, 2, ended(3));
  assert.deepEqual(classify({ turns: [first], since: undefined }), {
    status: 'ended',
    turn: first,
    endedAt: at(3),
  });
});

test('died_before_start fires only when !live && trustedObservation && !hasGap', () => {
  assert.deepEqual(
    classify({ turns: [], since: 10, live: false, trustedObservation: true, now: 25 }),
    { status: 'died_before_start', recordedAt: at(25) },
  );
  // Withheld when observation is not trusted.
  assert.deepEqual(classify({ turns: [], since: 10, live: false, trustedObservation: false }), {
    status: 'none',
  });
  // Withheld when a gap lies at or after since (or any gap when since is omitted).
  assert.deepEqual(
    classify({ turns: [], gaps: [10], since: 10, live: false, trustedObservation: true }),
    { status: 'none' },
  );
  assert.deepEqual(
    classify({ turns: [], gaps: [1], since: undefined, live: false, trustedObservation: true }),
    { status: 'none' },
  );
  // Gap strictly before since does not block died_before_start.
  assert.deepEqual(
    classify({ turns: [], gaps: [9], since: 10, live: false, trustedObservation: true, now: 30 }),
    { status: 'died_before_start', recordedAt: at(30) },
  );
});

test('hasGapSince handles both defined and undefined since', () => {
  assert.equal(hasGapSince([at(5)], at(10)), false);
  assert.equal(hasGapSince([at(10)], at(10)), true);
  assert.equal(hasGapSince([], undefined), false);
  assert.equal(hasGapSince([at(1)], undefined), true);
});

test('toAgentLatestTurn maps every classification variant to the wire DTO', () => {
  const t = turn(3, 11, { at: at(12), outcome: 'failed', reason: 'harness_error' }, true);
  assert.deepEqual(
    toAgentLatestTurn({ status: 'failed', turn: t, endedAt: at(12), reason: 'harness_error' }),
    {
      status: 'failed',
      reason: 'harness_error',
      turn: {
        seq: 3,
        startedAt: at(11),
        end: { at: at(12), outcome: 'failed', reason: 'harness_error' },
        interrupted: true,
      },
    },
  );
  assert.deepEqual(toAgentLatestTurn({ status: 'died_before_start', recordedAt: at(20) }), {
    status: 'died_before_start',
    recordedAt: at(20),
  });
});

test('lastAssistantText returns the last non-empty trimmed assistant message or null', () => {
  const messages: readonly ConversationMessage[] = [
    { role: 'user', parts: [{ type: 'text', text: 'hello' }] },
    {
      role: 'assistant',
      parts: [
        { type: 'text', text: '  first line' },
        { type: 'text', text: 'second line  ' },
      ],
    },
    { role: 'assistant', parts: [{ type: 'text', text: '   \n\t ' }] },
  ];
  assert.equal(lastAssistantText(messages), 'first line\nsecond line');
  assert.equal(lastAssistantText([{ role: 'user', parts: [{ text: 'hi' }] }]), null);
});

test('flattenConversationMessages joins parts with newline, trims, and drops empty messages', () => {
  const messages: readonly ConversationMessage[] = [
    { role: 'system', parts: [{ type: 'text', text: '   ' }] },
    {
      role: 'user',
      parts: [
        { type: 'text', text: ' line 1 ' },
        { type: 'text', text: 'line 2 ' },
      ],
    },
    { role: 'assistant', parts: [{ type: 'text', text: '  answer  ' }] },
  ];
  assert.deepEqual(flattenConversationMessages(messages), [
    { role: 'user', text: 'line 1 \nline 2' },
    { role: 'assistant', text: 'answer' },
  ]);
});
