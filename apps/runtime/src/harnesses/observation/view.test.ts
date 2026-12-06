import assert from 'node:assert/strict';
import test from 'node:test';

import type { Incarnation, NativeRef, Observation } from '../contract.js';
import { buildIdentityRead } from '../identity-timeline.js';
import type { MarkerRead } from '../ledger.js';
import { nativeRef, nativeValue } from '../native-ref.js';
import { reduceIncarnation } from './reduce.js';
import { resumeCases } from './resume-cases.js';
import { sdkIdentityEvidence } from './sdk-events.js';
import { combineView, viewMarker, type ViewIncarnation } from './view.js';

const at = (second: number) => new Date(Date.UTC(2026, 10, 29, 21, 0, second)).toISOString();
const working = (second: number): Observation => ({
  _tag: 'Activity',
  at: at(second),
  state: 'working',
  turnStart: 'eligible',
});
const activity = (second: number, state: 'idle' | 'done' | 'error'): Observation => ({
  _tag: 'Activity',
  at: at(second),
  state,
});
const v2: MarkerRead = { status: 'valid', version: 2 };
const describe = (native: NativeRef | null) => ({
  displayName: 'Claude',
  nativeSessionId: native === null ? null : nativeValue(native),
});
const incarnation = (
  name: Incarnation,
  observations: readonly Observation[],
  live = true,
): ViewIncarnation => ({ incarnation: name, state: reduceIncarnation(observations, live), live });
const identity = (
  native: readonly { readonly id: string; readonly second: number }[] = [],
  resets: readonly number[] = [],
) =>
  buildIdentityRead({
    legacySeed: null,
    native: native.map((item) => ({ native: nativeRef(item.id), at: at(item.second) })),
    resets: resets.map(at),
    sdk: sdkIdentityEvidence([]),
    unreadable: [],
  });
const view = (incarnations: readonly ViewIncarnation[], identityRead = identity()) =>
  combineView({
    agentSessionId: 7,
    marker: v2,
    incarnations,
    identity: identityRead,
    describe,
    unreadable: [],
    degraded: [],
  });

test('conversation rule: idle before any turn', () => {
  assert.equal(view([incarnation('pty:1', [activity(1, 'idle')])]).attention, 'idle');
});

test('conversation rule: waiting after done, and after a later idle', () => {
  const afterDone = view([incarnation('pty:1', [working(1), activity(2, 'done')])]);
  assert.equal(afterDone.attention, 'waiting');
  assert.equal(afterDone.conversationHasTurn, true);
  const laterIdle = view([
    incarnation('pty:1', [working(1), activity(2, 'done'), activity(3, 'idle')]),
  ]);
  assert.equal(laterIdle.attention, 'waiting');
});

test('conversation rule: idle again after a reset until a turn ends after it', () => {
  const observations = [working(1), activity(2, 'done'), activity(4, 'idle')];
  const afterReset = view(
    [incarnation('pty:1', observations)],
    identity([{ id: 'a', second: 1 }], [3]),
  );
  assert.equal(afterReset.attention, 'idle');
  assert.equal(afterReset.conversationHasTurn, false);
  const turnInNew = view(
    [incarnation('pty:1', [...observations, working(5), activity(6, 'done')])],
    identity(
      [
        { id: 'a', second: 1 },
        { id: 'b', second: 5 },
      ],
      [3],
    ),
  );
  assert.equal(turnInNew.attention, 'waiting');
});

test('conversation rule: idle after an identity change until a turn ends in the new conversation', () => {
  const changed = view(
    [incarnation('pty:1', [working(1), activity(2, 'done')])],
    identity([
      { id: 'a', second: 1 },
      { id: 'b', second: 3 },
    ]),
  );
  assert.equal(changed.attention, 'idle');
});

test('conversation rule: waiting at once on resume into a conversation with ended turns', () => {
  const resumed = view(
    [
      incarnation('pty:1', [working(1), activity(2, 'done')], false),
      incarnation('pty:2', [activity(10, 'idle')]),
    ],
    identity([
      { id: 'a', second: 1 },
      // The resumed process confirms the same conversation again: it is still the conversation begun at 1.
      { id: 'a', second: 11 },
    ]),
  );
  assert.equal(resumed.attention, 'waiting');
});

test('conversation rule: a null conversationSince counts every ended turn, ambiguous included', () => {
  const ambiguous = view([
    incarnation('pty:1', [working(1), { _tag: 'Gap', at: at(2), lost: 1 }, activity(3, 'idle')]),
  ]);
  assert.equal(ambiguous.conversationHasTurn, true);
  assert.equal(ambiguous.attention, 'waiting');
});

test('conversation rule: working, waiting and error are never promoted or changed', () => {
  assert.equal(
    view([incarnation('pty:1', [working(1), activity(2, 'done'), working(3)])]).attention,
    'working',
  );
  assert.equal(
    view([
      incarnation('pty:1', [working(1), activity(2, 'done'), working(3), activity(4, 'error')]),
    ]).attention,
    'error',
  );
  assert.equal(
    view([incarnation('pty:1', [working(1), activity(2, 'idle')])]).attention,
    'waiting',
  );
});

test('no live incarnation: idle, idle, not ready, with every incarnation turn kept', () => {
  const ended = view([incarnation('pty:1', [{ _tag: 'Ready', at: at(0) }, working(1)], false)]);
  assert.equal(ended.activity, 'idle');
  assert.equal(ended.ready, false);
  assert.equal(ended.turns[0]?.end?.outcome, 'failed');
  // An ended turn does not promote attention when nothing is live.
  assert.equal(ended.conversationHasTurn, true);
  assert.equal(ended.attention, 'idle');
});

test('ready is the live incarnation readyAt', () => {
  assert.equal(view([incarnation('pty:1', [{ _tag: 'Ready', at: at(0) }])]).ready, true);
});

test('seq orders every incarnation turn by start and is stable across rebuilds', () => {
  const first = incarnation('pty:1', [working(1), activity(2, 'done')], false);
  const voice = incarnation('sdk:a', [working(5), activity(6, 'done')], false);
  const second = incarnation('pty:2', [working(10), activity(11, 'done')]);
  const turns = view([second, voice, first]).turns;
  assert.deepEqual(
    turns.map((turn) => [turn.ref.seq, turn.incarnation, turn.startedAt]),
    [
      [1, 'pty:1', at(1)],
      [2, 'sdk:a', at(5)],
      [3, 'pty:2', at(10)],
    ],
  );
  assert.deepEqual(view([first, voice, second]).turns, turns);
  assert.deepEqual(turns[0]?.ref, { agentSessionId: 7, seq: 1 });
});

test('gaps are the union of every incarnation, and the description reads the latest identity', () => {
  const combined = view(
    [
      incarnation('pty:1', [{ _tag: 'Gap', at: at(3), lost: 1 }], false),
      incarnation('pty:2', [{ _tag: 'Gap', at: at(8), lost: 1 }]),
    ],
    identity([{ id: 's-9', second: 1 }]),
  );
  assert.deepEqual(combined.gaps, [at(3), at(8)]);
  assert.deepEqual(combined.description, { displayName: 'Claude', nativeSessionId: 's-9' });
});

test('a change to conversationHasTurn changes the published marker', () => {
  const before = view([incarnation('pty:1', [working(1)])]);
  const after = view([incarnation('pty:1', [working(1), activity(2, 'done')])]);
  assert.notEqual(viewMarker(before), viewMarker(after));
  assert.equal(
    viewMarker(after),
    viewMarker(view([incarnation('pty:1', [working(1), activity(2, 'done')])])),
  );
});

test('combineView exposes atomic live, observed, and blockedKind and viewMarker tracks live and blockedKind', () => {
  const livePermission = view([
    incarnation('pty:1', [working(1), { _tag: 'Blocked', at: at(2), kind: 'permission' }], true),
  ]);
  const liveQuestion = view([
    incarnation('pty:1', [working(1), { _tag: 'Blocked', at: at(2), kind: 'question' }], true),
  ]);
  const deadIdle = view([incarnation('pty:1', [activity(1, 'idle')], false)]);
  const liveIdle = view([incarnation('pty:1', [activity(1, 'idle')], true)]);

  assert.equal(livePermission.live, true);
  assert.equal(livePermission.observed, true);
  assert.equal(livePermission.blockedKind, 'permission');

  assert.equal(liveQuestion.blockedKind, 'question');
  assert.notEqual(
    viewMarker(livePermission),
    viewMarker(liveQuestion),
    'transitioning blockedKind changes viewMarker',
  );

  assert.equal(deadIdle.live, false);
  assert.equal(deadIdle.observed, true);
  assert.equal(deadIdle.blockedKind, null);
  assert.equal(liveIdle.live, true);
  assert.notEqual(
    viewMarker(liveIdle),
    viewMarker(deadIdle),
    'transitioning live changes viewMarker even when activity/attention stay idle',
  );
});

for (const resumeCase of resumeCases) {
  test(`hint parity: ${resumeCase.name}`, () => {
    const hint = combineView({
      agentSessionId: 7,
      marker: resumeCase.marker,
      incarnations: [],
      identity: resumeCase.identity,
      describe,
      unreadable: [],
      degraded: [],
    }).resumeHint;
    assert.equal(hint._tag, resumeCase.plan.toLowerCase());
    if (hint._tag === 'unknown') assert.equal(hint.code, resumeCase.code);
  });
}
