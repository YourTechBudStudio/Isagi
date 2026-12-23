import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { CompactionEntryWire, LiveSdkSnapshotWire } from '@isagi/shared/contracts';

import { formatCompactionLine, formatContextSize } from './compaction.js';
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
    assert.equal(formatContextSize({ tokens: 850, estimated: false, groups: null }), '850');
    assert.equal(formatContextSize({ tokens: 31_885, estimated: false, groups: null }), '32k');
    assert.equal(formatContextSize({ tokens: 184_000, estimated: false, groups: null }), '184k');
    assert.equal(formatContextSize({ tokens: 47_000, estimated: true, groups: null }), '≈47k');
  });

  test('follows all compaction size rules', () => {
    assert.equal(
      formatCompactionLine({
        before: { tokens: 184_000, estimated: false, groups: null },
        after: { tokens: 47_000, estimated: false, groups: null },
      }),
      'Compacted · 184k → 47k',
    );
    assert.equal(
      formatCompactionLine({
        before: { tokens: 184_000, estimated: false, groups: null },
        after: { tokens: 47_000, estimated: true, groups: null },
      }),
      'Compacted · 184k → ≈47k',
    );
    // Equal or larger -> "Compacted, but no smaller" with no arrow
    assert.equal(
      formatCompactionLine({
        before: { tokens: 31_000, estimated: false, groups: null },
        after: { tokens: 31_000, estimated: false, groups: null },
      }),
      'Compacted, but no smaller',
    );
    assert.equal(
      formatCompactionLine({
        before: { tokens: 12_800, estimated: false, groups: null },
        after: { tokens: 15_300, estimated: true, groups: null },
      }),
      'Compacted, but no smaller',
    );
    // Before only -> "from X"
    assert.equal(
      formatCompactionLine({
        before: { tokens: 184_000, estimated: false, groups: null },
        after: null,
      }),
      'Compacted · from 184k',
    );
    // Neither known -> plain label
    assert.equal(formatCompactionLine({ before: null, after: null }), 'Compacted');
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
      assert.equal(formatCompactionLine(items[0].entry), 'Compacted · 184k → 47k');
    }
  });
});
