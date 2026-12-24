import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { CompactionRun } from '../../lib/chat/compaction-run.js';
import {
  canDismissPeek,
  dismissPeek,
  initialPeekState,
  peekPanel,
  reconcilePeek,
  togglePeek,
  type PeekState,
} from './peek-state.js';

const run = (phase: CompactionRun['phase'], trigger: 'manual' | null = 'manual', startedAt = 10) =>
  ({
    phase,
    startedAt,
    trigger,
    instructions: null,
    before: null,
    ...(phase === 'finished' ? { entryId: `c${startedAt}` } : {}),
  }) as CompactionRun;

const kind = (state: PeekState, current: CompactionRun | null) =>
  peekPanel(state, current)?.kind ?? null;

describe('peek', () => {
  test('a command opens its panel, another takes it over, the same one closes it', () => {
    const context = togglePeek(initialPeekState, 'context');
    assert.equal(kind(context, null), 'context');
    const usage = togglePeek(context, 'usage');
    assert.equal(kind(usage, null), 'usage');
    assert.equal(kind(togglePeek(usage, 'usage'), null), null);
  });

  test('a compaction Isagi asked for takes over; any other leaves /usage open', () => {
    const usage = togglePeek(initialPeekState, 'usage');
    const context = togglePeek(initialPeekState, 'context');
    assert.equal(kind(reconcilePeek(usage, run('running'), false), run('running')), 'compact');
    assert.equal(
      kind(reconcilePeek(usage, run('running', null), false), run('running', null)),
      'usage',
    );
    assert.equal(
      kind(reconcilePeek(context, run('running', null), false), run('running', null)),
      'compact',
    );
  });

  test('/usage opened over a compaction gives the panel back when it closes', () => {
    const running = run('running');
    const over = togglePeek(reconcilePeek(initialPeekState, running, false), 'usage');
    const same = reconcilePeek(over, running, false);
    assert.equal(kind(same, running), 'usage', 'the same run does not take over twice');
    assert.equal(kind(dismissPeek(same, running), running), 'compact');
  });

  test('a result shows until it is dismissed, covered or behind another panel', () => {
    const finished = run('finished');
    const shown = reconcilePeek(initialPeekState, finished, false);
    assert.equal(kind(shown, finished), 'compact');
    assert.equal(kind(dismissPeek(shown, finished), finished), null);

    const covered = reconcilePeek(shown, finished, true);
    assert.equal(kind(covered, finished), null);
    assert.equal(kind(reconcilePeek(covered, finished, false), finished), null, 'it is over');

    const behind = reconcilePeek(togglePeek(shown, 'usage'), finished, false);
    assert.equal(kind(dismissPeek(behind, finished), finished), null);
  });

  test('a new run opens the panel again after an ended result', () => {
    const ended = dismissPeek(
      reconcilePeek(initialPeekState, run('finished'), false),
      run('finished'),
    );
    const next = run('running', 'manual', 30);
    assert.equal(kind(reconcilePeek(ended, next, false), next), 'compact');
  });

  test('Esc can close every panel except a compaction still going, or one that is covered', () => {
    const dismissible = (panel: Parameters<typeof canDismissPeek>[0], covered = false) =>
      canDismissPeek(panel, covered);
    assert.equal(dismissible({ kind: 'context' }), true);
    assert.equal(dismissible({ kind: 'usage' }), true);
    assert.equal(dismissible({ kind: 'usage' }, true), false);
    assert.equal(dismissible({ kind: 'compact', run: run('running') }), false);
    assert.equal(dismissible({ kind: 'compact', run: run('awaiting') }), false);
    assert.equal(dismissible({ kind: 'compact', run: run('finished') }), true);
    assert.equal(dismissible(null), false);
  });
});
