import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { CompactionEntryWire, LiveSdkSnapshotWire } from '@isagi/shared/contracts';

import { compactionScale, compactionWording, formatContextSize } from './compaction.js';
import { formatClock } from './format.js';
import { initialChatState, foldObservation } from './reducer.js';
import { transcriptItems } from './transcript.js';

const compaction = (overrides: Partial<CompactionEntryWire> = {}): CompactionEntryWire => ({
  _tag: 'compaction',
  parentToolUseId: null,
  id: 'cmp-1',
  trigger: 'manual',
  before: null,
  after: null,
  durationMs: null,
  instructions: null,
  completedAt: 1_700_000_000_000,
  ...overrides,
});

const minimalSnapshot = (history: LiveSdkSnapshotWire['history']): LiveSdkSnapshotWire => ({
  _tag: 'Snapshot',
  sessionId: 'sess-1',
  busy: false,
  backgroundTasks: 0,
  history,
  capabilities: {
    harness: 'claude',
    protocolLabel: 'claude',
    models: [],
    optionGroups: [],
    plan: { supported: false, applies: 'now' },
    supportsSteer: false,
    supportsInterrupt: true,
    supportsImages: false,
    supportsResume: true,
    skills: [],
    updatedAt: new Date(0).toISOString(),
  },
  settings: {
    model: null,
    effort: null,
    options: {},
    effectiveOptions: {},
    pendingOptions: {},
    plan: false,
    pendingPlan: null,
  },
  context: null,
  spawns: [],
  activeInteraction: null,
  lastOutcome: null,
  lastError: null,
  usageLimitResetsAt: null,
  sessionCostUsd: null,
  cacheHitRate: null,
  thinkingStartedAt: null,
  approvedPlan: null,
  markers: [],
});

describe('compaction formatting', () => {
  test('formats exact vs estimated sizes using shared formatTokens', () => {
    assert.equal(formatContextSize({ tokens: 850, estimated: false }), '850');
    assert.equal(formatContextSize({ tokens: 31_885, estimated: false }), '32k');
    assert.equal(formatContextSize({ tokens: 184_000, estimated: false }), '184k');
    assert.equal(formatContextSize({ tokens: 47_000, estimated: true }), '≈47k');
  });

  test('says what is known: both sizes, one, none, no smaller, who asked and for what', () => {
    const size = (tokens: number, estimated = false) => ({ tokens, estimated, groups: null });
    const clock = formatClock(1_700_000_000_000);
    const wording = (overrides: Partial<CompactionEntryWire>) =>
      Object.values(compactionWording(compaction(overrides)));
    const before = size(184_000);
    assert.deepEqual(wording({ before, after: size(47_000) }), ['Compacted', '184k → 47k', clock]);
    assert.deepEqual(wording({ before, after: size(47_000, true) }), [
      'Compacted',
      '184k → ≈47k',
      clock,
    ]);
    assert.deepEqual(wording({ before }), ['Compacted', 'from 184k', clock]);
    assert.deepEqual(wording({ completedAt: null }), ['Compacted', null, null]);
    assert.deepEqual(wording({ before: size(8_000), after: size(8_000) }), [
      'Compacted, but no smaller',
      null,
      '8k',
    ]);
    // Sizes that round to the same display label (e.g. 13k -> ≈13k) use "no smaller" wording.
    assert.deepEqual(wording({ before: size(13_200), after: size(12_800, true) }), [
      'Compacted, but no smaller',
      null,
      '≈13k',
    ]);
    assert.deepEqual(wording({ trigger: 'auto', before, after: size(47_000) }), [
      'Auto-compacted',
      '184k → 47k',
      clock,
    ]);
    // Nothing proves who asked, so nothing claims it was automatic.
    assert.equal(wording({ trigger: null })[0], 'Compacted');
    assert.equal(
      wording({ before, after: size(47_000), instructions: 'the auth decisions' })[2],
      'asked to keep: the auth decisions',
    );
  });

  test('both trays of a seam share the larger of the window and the old size', () => {
    const before = { tokens: 184_000, estimated: false, groups: null };
    assert.equal(compactionScale(before, 200_000), 200_000);
    assert.equal(compactionScale(before, 100_000), 184_000);
    assert.equal(compactionScale(before, null), 184_000);
  });
});

describe('compaction reducer and transcript projection', () => {
  test('CompactionUpdated replaces matching entry by id and ignores unknown ids', () => {
    const initial = compaction({
      id: 'cmp-1',
      before: { tokens: 184_000, estimated: false, groups: null },
      after: null,
    });
    let state = foldObservation(initialChatState, minimalSnapshot([initial]));

    // Unknown id is ignored
    const unknown = compaction({
      id: 'cmp-unknown',
      before: { tokens: 100_000, estimated: false, groups: null },
      after: { tokens: 20_000, estimated: false, groups: null },
    });
    const afterUnknown = foldObservation(state, {
      _tag: 'CompactionUpdated',
      compaction: unknown,
    });
    assert.deepEqual(afterUnknown.session?.history, [initial]);

    // Matching id is replaced in place
    const updated = compaction({
      id: 'cmp-1',
      before: { tokens: 184_000, estimated: false, groups: null },
      after: { tokens: 47_000, estimated: false, groups: null },
    });
    state = foldObservation(state, { _tag: 'CompactionUpdated', compaction: updated });
    assert.deepEqual(state.session?.history, [updated]);

    const items = transcriptItems(state);
    assert.equal(items.length, 1);
    assert.equal(items[0]?.kind, 'compaction');
    if (items[0]?.kind === 'compaction') {
      assert.equal(compactionWording(items[0].entry).sizes, '184k → 47k');
    }
  });
});
