import assert from 'node:assert/strict';
import test from 'node:test';

import type { GroupedSdkLine, Incarnation, RecordedSdkLine } from '../contract.js';
import { buildIdentityRead } from '../identity-timeline.js';
import { nativeValue } from '../native-ref.js';
import { decideResumePlan } from './resume.js';
import { sdkIdentityEvidence, sdkObservations } from './sdk-events.js';

const at = (second: number) => new Date(Date.UTC(2026, 10, 29, 21, 0, second)).toISOString();
const event = (second: number, value: unknown): RecordedSdkLine => ({
  receivedAt: at(second),
  line: { _tag: 'Event', event: value },
});
const gap = (second: number): RecordedSdkLine => ({
  receivedAt: at(second),
  line: { _tag: 'Gap', lost: 1 },
});
const entry = (fields: Record<string, unknown>) => ({
  _tag: 'Entry',
  entry: { parentToolUseId: null, ...fields },
});
const consumed = { _tag: 'Consumed', ids: ['m1'] };
const settled = { _tag: 'Settled' };
const started = (sessionId: string) => ({ _tag: 'SessionStarted', sessionId });
const grouped = (incarnation: Incarnation, line: RecordedSdkLine): GroupedSdkLine => ({
  incarnation,
  ...line,
});

test('Consumed starts a turn and Settled ends it done', () => {
  assert.deepEqual(sdkObservations([event(1, consumed), event(2, settled)]).observations, [
    { _tag: 'Activity', at: at(1), state: 'working', turnStart: 'eligible' },
    { _tag: 'Activity', at: at(2), state: 'done' },
  ]);
});

test('a top-level Entry with no open turn starts one; a child entry does not', () => {
  assert.deepEqual(
    sdkObservations([
      event(1, entry({ _tag: 'text', parentToolUseId: 'tool-1', text: 'child' })),
      event(2, entry({ _tag: 'text', text: 'hello' })),
      event(3, entry({ _tag: 'text', text: 'more' })),
    ]).observations,
    [{ _tag: 'Activity', at: at(2), state: 'working', turnStart: 'eligible' }],
  );
});

test('a turnEnd with an outcome other than success makes the Settled an error', () => {
  assert.deepEqual(
    sdkObservations([
      event(1, consumed),
      event(2, entry({ _tag: 'turnEnd', outcome: 'error_max_turns' })),
      event(3, settled),
    ]).observations.at(-1),
    { _tag: 'Activity', at: at(3), state: 'error' },
  );
  assert.deepEqual(
    sdkObservations([
      event(1, consumed),
      event(2, entry({ _tag: 'turnEnd', outcome: 'success' })),
      event(3, settled),
    ]).observations.at(-1),
    { _tag: 'Activity', at: at(3), state: 'done' },
  );
});

test('Settled with no open turn is idle (an observed boundary)', () => {
  assert.deepEqual(sdkObservations([event(1, settled)]).observations, [
    { _tag: 'Activity', at: at(1), state: 'idle' },
  ]);
});

test('a gap clears the open turn and the remembered turnEnd', () => {
  assert.deepEqual(
    sdkObservations([
      event(1, consumed),
      event(2, entry({ _tag: 'turnEnd', outcome: 'error' })),
      gap(3),
      event(4, settled),
    ]).observations.slice(1),
    [
      { _tag: 'Gap', at: at(3), lost: 1 },
      { _tag: 'Activity', at: at(4), state: 'idle' },
    ],
  );
});

test('SessionStarted and BackgroundTasks give no observation; an unknown tag degrades', () => {
  const result = sdkObservations([
    event(1, started('s-1')),
    event(2, { _tag: 'BackgroundTasks', count: 2 }),
    event(3, { _tag: 'Teleported' }),
  ]);
  assert.deepEqual(result.observations, []);
  assert.deepEqual(
    result.degraded.map((degraded) => degraded.code),
    ['unrecognised_record'],
  );
});

test('sdkIdentityEvidence counts SessionStarted only with a turn start in the same incarnation', () => {
  const connectOnly = sdkIdentityEvidence([grouped('sdk:a', event(1, started('thread-a')))]);
  assert.deepEqual(connectOnly.timeline, []);
  assert.equal(connectOnly.current, true);
  const prompted = sdkIdentityEvidence([
    grouped('sdk:a', event(1, started('thread-a'))),
    grouped('sdk:a', event(2, consumed)),
    grouped('sdk:b', event(3, started('thread-b'))),
  ]);
  assert.deepEqual(
    prompted.timeline.map((item) => [nativeValue(item.native), item.at]),
    [['thread-a', at(1)]],
  );
});

test('a gap in the incarnation carrying the counted SessionStarted is lost and not current', () => {
  const evidence = sdkIdentityEvidence([
    grouped('sdk:a', event(1, started('thread-a'))),
    grouped('sdk:a', event(2, consumed)),
    grouped('sdk:a', gap(3)),
  ]);
  assert.equal(evidence.lost, true);
  assert.equal(evidence.current, false);
});

test('a gap in an earlier incarnation does not touch a later counted identity', () => {
  const evidence = sdkIdentityEvidence([
    grouped('sdk:a', gap(1)),
    grouped('sdk:b', event(2, started('thread-b'))),
    grouped('sdk:b', event(3, consumed)),
  ]);
  assert.equal(evidence.lost, false);
  assert.equal(evidence.current, true);
});

test('an unreadable file is not current and names the file', () => {
  assert.deepEqual(sdkIdentityEvidence('unreadable'), {
    timeline: [],
    resets: [],
    current: false,
    lost: false,
    unreadable: ['sdk-events.jsonl'],
  });
});

test('ConversationReset is ignored by sdkObservations and makes sdkIdentityEvidence + decideResumePlan resolve to Fresh', () => {
  const obs = sdkObservations([event(1, { _tag: 'ConversationReset' })]);
  assert.deepEqual(obs.observations, []);
  assert.deepEqual(obs.degraded, []);

  // A reset after a prior conversation (even one with a gap) supersedes it until a new conversation starts.
  const resetAfterGap = sdkIdentityEvidence([
    grouped('sdk:a', event(1, started('thread-a'))),
    grouped('sdk:a', event(2, consumed)),
    grouped('sdk:a', gap(3)),
    grouped('sdk:a', event(4, { _tag: 'ConversationReset' })),
  ]);
  assert.deepEqual(resetAfterGap.resets, [at(4)]);
  assert.equal(resetAfterGap.lost, false);
  assert.equal(resetAfterGap.current, true);

  const identityAfterReset = buildIdentityRead({
    legacySeed: null,
    native: [],
    resets: [],
    sdk: resetAfterGap,
    unreadable: [],
    unresolvedAfter: () => true,
  });
  assert.equal(identityAfterReset.resetSinceLatest, true);
  assert.equal(identityAfterReset.current, false);
  assert.equal(identityAfterReset.conversationSince, at(4));
  assert.deepEqual(
    decideResumePlan({
      marker: { status: 'valid', version: 2 },
      identity: identityAfterReset,
    }),
    { _tag: 'Fresh' },
  );

  // A new SessionStarted after reset with no turn yet stays Fresh.
  const startedWithoutTurn = sdkIdentityEvidence([
    grouped('sdk:a', event(1, started('thread-a'))),
    grouped('sdk:a', event(2, consumed)),
    grouped('sdk:a', event(4, { _tag: 'ConversationReset' })),
    grouped('sdk:b', event(5, started('thread-b'))),
  ]);
  assert.deepEqual(
    decideResumePlan({
      marker: { status: 'valid', version: 2 },
      identity: buildIdentityRead({
        legacySeed: null,
        native: [],
        resets: [],
        sdk: startedWithoutTurn,
        unreadable: [],
      }),
    }),
    { _tag: 'Fresh' },
  );

  // A new conversation after the reset becomes current while conversationAt still resolves older timestamps.
  const resumedAfterReset = sdkIdentityEvidence([
    grouped('sdk:a', event(1, started('thread-a'))),
    grouped('sdk:a', event(2, consumed)),
    grouped('sdk:a', event(4, { _tag: 'ConversationReset' })),
    grouped('sdk:b', event(5, started('thread-b'))),
    grouped('sdk:b', event(6, consumed)),
  ]);
  const identityNew = buildIdentityRead({
    legacySeed: null,
    native: [],
    resets: [],
    sdk: resumedAfterReset,
    unreadable: [],
  });
  assert.equal(identityNew.resetSinceLatest, false);
  assert.equal(identityNew.current, true);
  assert.equal(nativeValue(identityNew.latest!.native), 'thread-b');
  assert.equal(nativeValue(identityNew.conversationAt(at(2))!), 'thread-a');
  assert.equal(nativeValue(identityNew.conversationAt(at(6))!), 'thread-b');

  // Resuming the same conversation after a /new reset must clear resetSinceLatest.
  const resumedSameAfterReset = sdkIdentityEvidence([
    grouped('sdk:a', event(1, started('thread-a'))),
    grouped('sdk:a', event(2, consumed)),
    grouped('sdk:a', event(3, { _tag: 'ConversationReset' })),
    grouped('sdk:b', event(4, { _tag: 'SessionResumed', sessionId: 'thread-a' })),
  ]);
  const identitySame = buildIdentityRead({
    legacySeed: null,
    native: [],
    resets: [],
    sdk: resumedSameAfterReset,
    unreadable: [],
  });
  assert.equal(identitySame.resetSinceLatest, false);
  assert.equal(identitySame.current, true);
  assert.equal(nativeValue(identitySame.latest!.native), 'thread-a');
  assert.equal(identitySame.latest!.at, at(4));
});

test('InteractionRequested emits Blocked and InteractionResolved unblocks only while turn is open with zero degradations', () => {
  const result = sdkObservations([
    event(1, consumed),
    event(2, { _tag: 'InteractionRequested', requestId: 'r1', kind: 'approval' }),
    event(3, {
      _tag: 'InteractionResolved',
      requestId: 'r1',
      kind: 'approval',
      outcome: 'approved',
    }),
    event(4, { _tag: 'InteractionRequested', requestId: 'r2', kind: 'question' }),
    event(5, {
      _tag: 'InteractionResolved',
      requestId: 'r2',
      kind: 'question',
      outcome: 'answered',
    }),
    event(6, settled),
    // InteractionResolved after Settled (turn closed) must NOT re-enter working
    event(7, {
      _tag: 'InteractionResolved',
      requestId: 'r3',
      kind: 'question',
      outcome: 'aborted',
    }),
  ]);
  assert.deepEqual(result.degraded, []);
  assert.deepEqual(result.observations, [
    { _tag: 'Activity', at: at(1), state: 'working', turnStart: 'eligible' },
    { _tag: 'Blocked', at: at(2), kind: 'permission' },
    { _tag: 'Activity', at: at(3), state: 'working', turnStart: 'ineligible' },
    { _tag: 'Blocked', at: at(4), kind: 'question' },
    { _tag: 'Activity', at: at(5), state: 'working', turnStart: 'ineligible' },
    { _tag: 'Activity', at: at(6), state: 'done' },
  ]);
});

test('CompactionState records working (ineligible turn) and status completion settles to idle', () => {
  const result = sdkObservations([
    event(1, { _tag: 'CompactionState', compacting: true }),
    event(2, { _tag: 'CompactionState', compacting: false }),
    event(3, entry({ _tag: 'status', text: 'Conversation compacted.' })),
    event(4, settled),
  ]);
  assert.deepEqual(result.degraded, []);
  assert.deepEqual(result.observations, [
    { _tag: 'Activity', at: at(1), state: 'working', turnStart: 'ineligible' },
    { _tag: 'Activity', at: at(4), state: 'idle' },
  ]);
});

test('standalone compaction span never opens a turn on Codex, Claude, or cancelled Pi sequences', () => {
  // Codex successful compaction: CompactionState -> status -> turnEnd(success) -> Settled
  const codex = sdkObservations([
    event(1, { _tag: 'CompactionState', compacting: true }),
    event(2, { _tag: 'CompactionState', compacting: false }),
    event(3, entry({ _tag: 'status', text: 'Conversation compacted.' })),
    event(4, entry({ _tag: 'turnEnd', outcome: 'success' })),
    event(5, settled),
  ]);
  assert.deepEqual(codex.degraded, []);
  assert.deepEqual(codex.observations, [
    { _tag: 'Activity', at: at(1), state: 'working', turnStart: 'ineligible' },
    { _tag: 'Activity', at: at(5), state: 'idle' },
  ]);

  // Claude successful compaction: CompactionState -> Consumed -> status -> turnEnd(success) -> Settled
  const claude = sdkObservations([
    event(1, { _tag: 'CompactionState', compacting: true }),
    event(2, consumed),
    event(3, { _tag: 'CompactionState', compacting: false }),
    event(4, entry({ _tag: 'status', text: 'Conversation compacted.' })),
    event(5, entry({ _tag: 'turnEnd', outcome: 'success' })),
    event(6, settled),
  ]);
  assert.deepEqual(claude.degraded, []);
  assert.deepEqual(claude.observations, [
    { _tag: 'Activity', at: at(1), state: 'working', turnStart: 'ineligible' },
    { _tag: 'Activity', at: at(6), state: 'idle' },
  ]);

  // Pi cancelled compaction: CompactionState -> status -> turnEnd(interrupted) -> Settled -> idle (not error)
  const piCancelled = sdkObservations([
    event(1, { _tag: 'CompactionState', compacting: true }),
    event(2, { _tag: 'CompactionState', compacting: false }),
    event(3, entry({ _tag: 'status', text: 'Context compaction cancelled.' })),
    event(4, entry({ _tag: 'turnEnd', outcome: 'interrupted' })),
    event(5, settled),
  ]);
  assert.deepEqual(piCancelled.degraded, []);
  assert.deepEqual(piCancelled.observations, [
    { _tag: 'Activity', at: at(1), state: 'working', turnStart: 'ineligible' },
    { _tag: 'Activity', at: at(5), state: 'idle' },
  ]);

  // Auto-compaction inside an already-open turn keeps the turn intact and ends as done
  const inTurn = sdkObservations([
    event(1, consumed),
    event(2, { _tag: 'CompactionState', compacting: true }),
    event(3, { _tag: 'CompactionState', compacting: false }),
    event(4, entry({ _tag: 'status', text: 'Conversation compacted.' })),
    event(5, entry({ _tag: 'turnEnd', outcome: 'success' })),
    event(6, settled),
  ]);
  assert.deepEqual(inTurn.degraded, []);
  assert.deepEqual(inTurn.observations, [
    { _tag: 'Activity', at: at(1), state: 'working', turnStart: 'eligible' },
    { _tag: 'Activity', at: at(6), state: 'done' },
  ]);
});
