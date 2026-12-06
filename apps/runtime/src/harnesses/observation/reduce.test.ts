import assert from 'node:assert/strict';
import test from 'node:test';

import type { Observation } from '../contract.js';
import { reduceIncarnation } from './reduce.js';

const at = (second: number) => new Date(Date.UTC(2026, 10, 29, 21, 0, second)).toISOString();
const working = (
  second: number,
  turnStart: 'eligible' | 'ineligible' = 'eligible',
): Observation => ({
  _tag: 'Activity',
  at: at(second),
  state: 'working',
  turnStart,
});
const activity = (second: number, state: 'idle' | 'done' | 'error'): Observation => ({
  _tag: 'Activity',
  at: at(second),
  state,
});
const blocked = (second: number): Observation => ({
  _tag: 'Blocked',
  at: at(second),
  kind: 'permission',
});
const gap = (second: number): Observation => ({ _tag: 'Gap', at: at(second), lost: 1 });
const interrupted = (second: number): Observation => ({ _tag: 'Interrupted', at: at(second) });

test('initial state: idle, synced, not ready, no turns', () => {
  assert.deepEqual(reduceIncarnation([], true), {
    activity: 'idle',
    attention: 'idle',
    blockedKind: null,
    turns: [],
    gaps: [],
    synced: true,
    readyAt: null,
  });
});

test('working eligible with no open turn while synced starts a turn; done ends it', () => {
  const state = reduceIncarnation([working(1), activity(2, 'done')], true);
  assert.deepEqual(state.turns, [
    { startedAt: at(1), end: { at: at(2), outcome: 'ended' }, interrupted: false },
  ]);
  assert.equal(state.activity, 'idle');
  // The reducer leaves attention idle after done; the view applies the conversation rule.
  assert.equal(state.attention, 'idle');
});

test('a report before any input may open a turn', () => {
  const state = reduceIncarnation([activity(0, 'idle'), working(1)], true);
  assert.equal(state.turns.length, 1);
  assert.equal(state.turns[0]?.end, null);
  assert.equal(state.attention, 'working');
});

test('working ineligible changes live state only', () => {
  const state = reduceIncarnation([working(1, 'ineligible'), activity(2, 'idle')], true);
  assert.deepEqual(state.turns, []);
  assert.equal(state.activity, 'idle');
});

test('working during an open turn continues it (a permission approved)', () => {
  const state = reduceIncarnation([working(1), blocked(2), working(3), activity(4, 'done')], true);
  assert.equal(state.turns.length, 1);
  assert.deepEqual(state.turns[0]?.end, { at: at(4), outcome: 'ended' });
});

test('blocked shows waiting without changing the turn', () => {
  const state = reduceIncarnation([working(1), blocked(2)], true);
  assert.equal(state.activity, 'blocked');
  assert.equal(state.attention, 'waiting');
  assert.equal(state.turns[0]?.end, null);
});

test('idle during an open turn is a sticky interrupt; the turn stays open', () => {
  const state = reduceIncarnation(
    [working(1), activity(2, 'idle'), activity(3, 'done'), activity(4, 'error'), blocked(5)],
    true,
  );
  assert.deepEqual(state.turns, [{ startedAt: at(1), end: null, interrupted: true }]);
  assert.equal(state.activity, 'interrupted');
  assert.equal(state.attention, 'waiting');
});

test('Codex deny: blocked, working, idle interrupts the open turn and it stays open', () => {
  const state = reduceIncarnation([working(1), blocked(2), working(3), activity(4, 'idle')], true);
  assert.deepEqual(state.turns, [{ startedAt: at(1), end: null, interrupted: true }]);
  assert.equal(state.attention, 'waiting');
});

test('the next eligible working ends an interrupted turn as superseded and starts a new one', () => {
  const state = reduceIncarnation(
    [working(1), activity(2, 'idle'), working(3), activity(4, 'done')],
    true,
  );
  assert.deepEqual(state.turns, [
    {
      startedAt: at(1),
      end: { at: at(3), outcome: 'failed', reason: 'new_start_supersedes' },
      interrupted: true,
    },
    { startedAt: at(3), end: { at: at(4), outcome: 'ended' }, interrupted: false },
  ]);
});

test('an ineligible working during an interrupted turn sets working and changes no turn', () => {
  const state = reduceIncarnation(
    [working(1), activity(2, 'idle'), working(3, 'ineligible')],
    true,
  );
  assert.deepEqual(state.turns, [{ startedAt: at(1), end: null, interrupted: true }]);
  assert.equal(state.activity, 'working');
  assert.equal(state.attention, 'working');
});

test('error during an open turn ends it failed/harness_error', () => {
  const state = reduceIncarnation([working(1), activity(2, 'error')], true);
  assert.deepEqual(state.turns[0]?.end, { at: at(2), outcome: 'failed', reason: 'harness_error' });
  assert.equal(state.attention, 'error');
});

test('a gap ends the open turn ambiguous, unsyncs, and shows error until the next report', () => {
  const afterGap = reduceIncarnation([working(1), gap(2)], true);
  assert.deepEqual(afterGap.turns[0]?.end, { at: at(2), outcome: 'ambiguous' });
  assert.equal(afterGap.activity, 'unknown');
  assert.equal(afterGap.attention, 'error');
  assert.equal(afterGap.synced, false);
  assert.deepEqual(afterGap.gaps, [at(2)]);
});

test('working A, gap, working A, done A: one ambiguous turn and no fabricated successor', () => {
  const state = reduceIncarnation([working(1), gap(2), working(3), activity(4, 'done')], true);
  assert.equal(state.turns.length, 1);
  assert.equal(state.turns[0]?.end?.outcome, 'ambiguous');
  assert.equal(state.synced, true);
});

test('history resyncs at an observed boundary, and the next turn is clean', () => {
  const state = reduceIncarnation(
    [working(1), gap(2), working(3), activity(4, 'done'), working(5), activity(6, 'done')],
    true,
  );
  assert.equal(state.turns.length, 2);
  assert.deepEqual(state.turns[1], {
    startedAt: at(5),
    end: { at: at(6), outcome: 'ended' },
    interrupted: false,
  });
});

test('an Interrupted observation marks an open turn interrupted', () => {
  const state = reduceIncarnation([working(1), interrupted(2), activity(3, 'done')], true);
  assert.deepEqual(state.turns, [{ startedAt: at(1), end: null, interrupted: true }]);
});

test('Interrupted with no open turn shows waiting and opens nothing; the next working clears it', () => {
  const shown = reduceIncarnation([interrupted(1)], true);
  assert.equal(shown.activity, 'interrupted');
  assert.equal(shown.attention, 'waiting');
  assert.deepEqual(shown.turns, []);
  assert.equal(
    reduceIncarnation([interrupted(1), working(2, 'ineligible')], true).activity,
    'working',
  );
});

test('a sticky Interrupted at the same time as a masking report folds after it (stable sort)', () => {
  // Codex re-emits its pre-readiness interrupt after the report at the same receivedAt.
  const state = reduceIncarnation([working(1, 'ineligible'), interrupted(1)], true);
  assert.equal(state.activity, 'interrupted');
  assert.equal(state.attention, 'waiting');
});

test('observations fold in time order, not array order', () => {
  const state = reduceIncarnation([activity(2, 'done'), working(1)], true);
  assert.deepEqual(state.turns[0]?.end, { at: at(2), outcome: 'ended' });
});

test('Ready latches the first readyAt', () => {
  const state = reduceIncarnation(
    [
      { _tag: 'Ready', at: at(3) },
      { _tag: 'Ready', at: at(5) },
    ],
    true,
  );
  assert.equal(state.readyAt, at(3));
});

test('an incarnation that is not live closes its open turn as session_died at its start', () => {
  const state = reduceIncarnation([working(1), activity(2, 'idle')], false);
  assert.deepEqual(state.turns, [
    {
      startedAt: at(1),
      end: { at: at(1), outcome: 'failed', reason: 'session_died' },
      interrupted: true,
    },
  ]);
  assert.equal(state.blockedKind, null);
});

test('blockedKind is non-null iff activity is blocked, unchanged on Ready, and cleared on other transitions', () => {
  const blockedState = reduceIncarnation(
    [working(1), { _tag: 'Blocked', at: at(2), kind: 'permission' }, { _tag: 'Ready', at: at(3) }],
    true,
  );
  assert.equal(blockedState.activity, 'blocked');
  assert.equal(blockedState.attention, 'waiting');
  assert.equal(blockedState.blockedKind, 'permission');

  const changedKind = reduceIncarnation(
    [
      working(1),
      { _tag: 'Blocked', at: at(2), kind: 'permission' },
      { _tag: 'Blocked', at: at(3), kind: 'question' },
    ],
    true,
  );
  assert.equal(changedKind.blockedKind, 'question');

  for (const clearing of [
    working(4),
    activity(4, 'done'),
    activity(4, 'error'),
    interrupted(4),
    gap(4),
  ]) {
    const cleared = reduceIncarnation(
      [working(1), { _tag: 'Blocked', at: at(2), kind: 'auth' }, clearing],
      true,
    );
    assert.equal(cleared.blockedKind, null, `expected null after ${clearing._tag}`);
  }

  // Blocked arriving during an already-interrupted turn holds interrupted with blockedKind === null.
  const held = reduceIncarnation(
    [working(1), interrupted(2), { _tag: 'Blocked', at: at(3), kind: 'permission' }],
    true,
  );
  assert.equal(held.activity, 'interrupted');
  assert.equal(held.blockedKind, null);
});
