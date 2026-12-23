import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type {
  CompactionEntryWire,
  LiveSdkEventWire,
  SessionContextUsageWire,
} from '@isagi/shared/contracts';

import type { CompactionRun } from './compaction-run.js';
import { chatReducer, foldObservation, initialChatState, type ChatState } from './reducer.js';
import { snapshot, text } from './test-support.js';

const context = (usedTokens: number | null): SessionContextUsageWire => ({
  usedTokens,
  estimated: false,
  maxTokens: 200_000,
  percentage: usedTokens === null ? null : usedTokens / 2_000,
  groups: null,
  autoCompactAtTokens: null,
  mayCompactSooner: false,
  inputTokens: null,
  cachedTokens: null,
  outputTokens: null,
});

const compaction = (id: string, extra: Partial<CompactionEntryWire> = {}): CompactionEntryWire => ({
  _tag: 'compaction',
  parentToolUseId: null,
  id,
  trigger: 'manual',
  before: { tokens: 184_000, estimated: false, groups: null },
  after: null,
  durationMs: null,
  instructions: null,
  completedAt: 20,
  ...extra,
});

const started = (extra: object = {}): LiveSdkEventWire => ({
  _tag: 'CompactionState',
  compacting: true,
  startedAt: 10,
  trigger: 'manual',
  instructions: null,
  ...extra,
});
const stopped: LiveSdkEventWire = { _tag: 'CompactionState', compacting: false };
const entry = (id = 'c1'): LiveSdkEventWire => ({ _tag: 'Entry', entry: compaction(id) });
const reply: LiveSdkEventWire = { _tag: 'Entry', entry: text('A reply.') };
const childReply: LiveSdkEventWire = { _tag: 'Entry', entry: text('A reply.', 'task-1') };
const turnEnd: LiveSdkEventWire = {
  _tag: 'Entry',
  entry: { _tag: 'turnEnd', parentToolUseId: null, outcome: 'success' },
};
const settled: LiveSdkEventWire = { _tag: 'Settled' };
const fault: LiveSdkEventWire = { _tag: 'SessionFaulted', code: 'x', diagnostic: '' };
const contextEvent = (used: number | null): LiveSdkEventWire => ({
  _tag: 'ContextUpdated',
  context: context(used),
  sessionCostUsd: null,
  cacheHitRate: null,
});
const notice = (code: string): LiveSdkEventWire => ({
  _tag: 'Notice',
  tone: 'info',
  code,
  text: '',
  at: 20,
});

const live = (overrides = {}): ChatState =>
  foldObservation(
    initialChatState,
    snapshot({ busy: true, context: context(184_000), ...overrides }),
  );
const play = (state: ChatState, events: readonly LiveSdkEventWire[]) =>
  events.reduce(foldObservation, state);
const phaseAfter = (...events: readonly LiveSdkEventWire[]): CompactionRun['phase'] | null =>
  play(live(), events).compactionRun?.phase ?? null;

const textDelta = (parentToolUseId: string | null): LiveSdkEventWire => ({
  _tag: 'TextDelta',
  parentToolUseId,
  delta: 'And so',
});
const toolDelta: LiveSdkEventWire = {
  _tag: 'ToolCallDelta',
  parentToolUseId: null,
  toolUseId: 'tool-1',
  name: 'Read',
};

describe('compaction run', () => {
  test('only its own end closes a running one; an unrelated entry does not', () => {
    assert.equal(phaseAfter(started()), 'running');
    assert.equal(phaseAfter(started(), reply), 'running');
    assert.equal(phaseAfter(started(), stopped), 'awaiting');
    assert.equal(phaseAfter(started(), entry()), 'finished');
    assert.equal(phaseAfter(started(), settled), null);
    assert.equal(phaseAfter(started(), fault), null);
  });

  test('awaiting the result ends when anything on the main thread moves on', () => {
    assert.equal(phaseAfter(started(), stopped, entry()), 'finished');
    assert.equal(phaseAfter(started(), stopped, childReply), 'awaiting');
    assert.equal(phaseAfter(started(), stopped, reply), null);
    assert.equal(phaseAfter(started(), stopped, settled), null);
    assert.equal(phaseAfter(started(), stopped, fault), null);
  });

  test('a result outlives the entry and the Settled right behind it, but not a fault', () => {
    assert.equal(phaseAfter(started(), stopped, entry(), settled), 'finished');
    assert.equal(phaseAfter(started(), stopped, entry(), reply), 'finished');
    assert.equal(phaseAfter(started(), stopped, entry(), fault), null);
  });

  test('stopped, failed and nothing to compact all close it', () => {
    for (const code of [
      'compaction_interrupted',
      'compaction_failed',
      'compaction_nothing_to_compact',
    ]) {
      assert.equal(phaseAfter(started(), stopped, notice(code)), null, code);
    }
    assert.equal(phaseAfter(started(), notice('set_model_failed')), 'running');
  });

  test('a new run replaces a finished result', () => {
    const run = play(live(), [
      started(),
      stopped,
      entry(),
      started({ startedAt: 30 }),
    ]).compactionRun;
    assert.equal(run?.phase, 'running');
    assert.equal(run?.startedAt, 30);
  });

  test('a repeated start is the same run, and its starting size never moves', () => {
    const run = play(live(), [started(), contextEvent(9_000), started()]).compactionRun;
    assert.equal(run?.before?.tokens, 184_000);
    assert.equal(run?.startedAt, 10);
    assert.equal(
      play(live({ context: context(null) }), [started()]).compactionRun?.before,
      null,
      'an unreported size stays unknown',
    );
  });

  test('an entry with no run opens nothing', () => {
    assert.equal(phaseAfter(entry()), null);
  });

  test('a reconnect resumes a running one and shows no panel for one that ended', () => {
    const resumed = live({
      compactingStartedAt: 10,
      compactingTrigger: 'manual',
      compactingInstructions: 'the auth decisions',
    }).compactionRun;
    assert.deepEqual(resumed, {
      phase: 'running',
      startedAt: 10,
      trigger: 'manual',
      instructions: 'the auth decisions',
      before: { tokens: 184_000, estimated: false, groups: null },
    });
    const ended = foldObservation(
      play(live(), [started(), stopped]),
      snapshot({ history: [compaction('c1')] }),
    );
    assert.equal(ended.compactionRun, null);
    assert.deepEqual(ended.liveCompactionIds, []);
  });

  test('a missing request stays unknown, never automatic', () => {
    const run = play(live(), [started({ trigger: null })]).compactionRun;
    assert.equal(run?.trigger, null);
  });

  test('only a failed manual run offers to try again, with what it was asked to keep', () => {
    const retry = (trigger: 'manual' | null) => {
      const state = play(live(), [
        started({ trigger, instructions: 'the auth decisions' }),
        stopped,
        notice('compaction_failed'),
      ]);
      const extra = state.extras.at(-1)?.extra;
      return extra?.kind === 'notice' ? extra.retryCompact : 'no notice';
    };
    assert.deepEqual(retry('manual'), { instructions: 'the auth decisions' });
    assert.equal(retry(null), undefined);
  });
});

/** The order each harness's worker and `live-session.ts` emit, folded in one go as one batch. */
describe('compaction run, in the order each harness reports it', () => {
  const sequences: Record<string, readonly LiveSdkEventWire[]> = {
    'Claude repeats the start and the stop': [
      started(),
      started(),
      stopped,
      stopped,
      entry(),
      contextEvent(null),
      turnEnd,
      settled,
    ],
    'Claude mid-turn, then the turn goes on': [
      started({ trigger: null }),
      stopped,
      stopped,
      entry(),
      reply,
      turnEnd,
      settled,
    ],
    'Codex stops, then the entry': [started(), stopped, entry(), contextEvent(47_000), settled],
    'OpenCode holds the entry for its id': [started(), stopped, entry(), reply, settled],
    'Pi looks its id up, then refreshes stats': [
      started(),
      stopped,
      entry(),
      settled,
      contextEvent(47_000),
    ],
    'Antigravity has no size yet': [started(), stopped, entry(), settled],
    'a harness that never says it stopped': [started(), entry(), stopped, settled],
  };
  for (const [name, events] of Object.entries(sequences)) {
    test(name, () => {
      const state = play(live(), events);
      assert.equal(state.compactionRun?.phase, 'finished');
      assert.equal(state.compactionRun?.phase === 'finished' && state.compactionRun.entryId, 'c1');
      assert.deepEqual(state.liveCompactionIds, ['c1']);
    });
  }

  test('Claude drops an automatic one without a word, and the turn goes on', () => {
    assert.equal(phaseAfter(started({ trigger: null }), stopped, reply), null);
    // A long reply streams for a while before its entry; the panel must not claim to compact then.
    assert.equal(phaseAfter(started({ trigger: null }), stopped, textDelta(null)), null);
    assert.equal(phaseAfter(started({ trigger: null }), stopped, toolDelta), null);
  });

  test('streamed output ends only the wait for a result, and only on the main thread', () => {
    assert.equal(phaseAfter(started(), textDelta(null)), 'running');
    assert.equal(phaseAfter(started(), stopped, textDelta('task-1')), 'awaiting');
    assert.equal(phaseAfter(started(), stopped, entry(), textDelta(null)), 'finished');
  });

  test('a later size changes the entry and leaves the run alone', () => {
    const before = play(live(), [started(), stopped, entry(), settled]);
    const after = foldObservation(before, {
      _tag: 'CompactionUpdated',
      compaction: compaction('c1', { after: { tokens: 47_000, estimated: false, groups: null } }),
    });
    assert.equal(after.compactionRun, before.compactionRun);
    assert.equal(after.liveCompactionIds, before.liveCompactionIds);
  });

  test('a reset forgets the run', () => {
    assert.equal(chatReducer(live(), { type: 'reset' }).compactionRun, null);
  });
});
