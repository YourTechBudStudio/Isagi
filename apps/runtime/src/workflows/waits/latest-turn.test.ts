import assert from 'node:assert/strict';
import test from 'node:test';

import type { ObservedTurn } from '../../harnesses/index.js';
import type { AgentTurnHistory } from '../engine/runtime.js';
import type { AgentTurnTarget } from '../types.js';
import { hasGapSince, latestTurn } from './latest-turn.js';

const target: AgentTurnTarget = { agentSessionId: 7, sentAt: at(10) };

function turn(seq: number, startedAt: number, end: ObservedTurn['end'] = null): ObservedTurn {
  return {
    ref: { agentSessionId: 7, seq },
    incarnation: 'pty:1',
    startedAt: at(startedAt),
    end,
    interrupted: false,
  };
}

const ended = (seconds: number) => ({ at: at(seconds), outcome: 'ended' }) as const;

function history(turns: readonly ObservedTurn[], gaps: readonly number[] = []): AgentTurnHistory {
  return { turns, gaps: gaps.map(at) };
}

test('no turn at or after sentAt keeps waiting, not started', () => {
  assert.deepEqual(latestTurn(target, history([turn(1, 5, ended(6))])), {
    kind: 'waiting',
    started: false,
  });
});

test('a turn that ended with no gap since its start is delivered, with its reference', () => {
  assert.deepEqual(latestTurn(target, history([turn(1, 11, ended(12))])), {
    kind: 'delivered',
    event: { kind: 'agent_turn', outcome: 'ended', recordedAt: at(12) },
    turn: { agentSessionId: 7, seq: 1 },
  });
});

test('a turn started exactly at sentAt counts: both times are the runtime clock', () => {
  assert.equal(latestTurn(target, history([turn(1, 10, ended(12))])).kind, 'delivered');
});

test('an open turn keeps waiting, interrupted or not', () => {
  assert.deepEqual(latestTurn(target, history([turn(1, 11)])), {
    kind: 'waiting',
    started: true,
  });
  const interrupted = { ...turn(1, 11), interrupted: true };
  assert.equal(latestTurn(target, history([interrupted])).kind, 'waiting');
});

test('an ambiguous turn keeps waiting: no outcome is invented', () => {
  const ambiguous = turn(1, 11, { at: at(12), outcome: 'ambiguous' });
  assert.equal(latestTurn(target, history([ambiguous])).kind, 'waiting');
});

test('a gap at or after the latest turn start keeps waiting (strict gap rule)', () => {
  assert.deepEqual(latestTurn(target, history([turn(1, 11, ended(13))], [12])), {
    kind: 'waiting',
    started: true,
  });
  assert.equal(latestTurn(target, history([turn(1, 11, ended(13))], [11])).kind, 'waiting');
});

test('a gap before sentAt never affects the wait', () => {
  assert.equal(latestTurn(target, history([turn(1, 11, ended(12))], [5])).kind, 'delivered');
});

test('a later clean turn after the gap answers the wait', () => {
  const result = latestTurn(
    target,
    history([turn(1, 11, { at: at(12), outcome: 'ambiguous' }), turn(2, 14, ended(15))], [12]),
  );
  assert.equal(result.kind, 'delivered');
  assert.deepEqual(result.kind === 'delivered' && result.turn, { agentSessionId: 7, seq: 2 });
});

test('the newest turn wins: a manually continued turn is what a Retry picks up', () => {
  const result = latestTurn(
    target,
    history([
      turn(1, 11, { at: at(12), outcome: 'failed', reason: 'harness_error' }),
      turn(2, 13, ended(14)),
    ]),
  );
  assert.deepEqual(result.kind === 'delivered' && result.event, {
    kind: 'agent_turn',
    outcome: 'ended',
    recordedAt: at(14),
  });
});

test('equal start times go to the higher seq', () => {
  const result = latestTurn(target, history([turn(1, 11, ended(12)), turn(2, 11)]));
  assert.equal(result.kind, 'waiting');
});

test('a harness error is failed and a dead session is interrupted', () => {
  const failed = latestTurn(
    target,
    history([turn(1, 11, { at: at(12), outcome: 'failed', reason: 'harness_error' })]),
  );
  assert.deepEqual(failed.kind === 'delivered' && failed.event, {
    kind: 'agent_turn',
    outcome: 'failed',
    recordedAt: at(12),
    reason: 'harness_error',
  });
  const died = latestTurn(
    target,
    history([turn(1, 11, { at: at(11), outcome: 'failed', reason: 'session_died' })]),
  );
  assert.deepEqual(died.kind === 'delivered' && died.event, {
    kind: 'agent_turn',
    outcome: 'interrupted',
    recordedAt: at(11),
    reason: 'session_died',
  });
});

test('another session’s turns are never considered', () => {
  const other = { ...turn(1, 11, ended(12)), ref: { agentSessionId: 8, seq: 1 } };
  assert.equal(latestTurn(target, history([other])).kind, 'waiting');
});

test('hasGapSince looks only at or after the given time', () => {
  assert.equal(hasGapSince(history([], [5]), at(10)), false);
  assert.equal(hasGapSince(history([], [10]), at(10)), true);
});

function at(seconds: number) {
  return new Date(Date.UTC(2026, 10, 29) + seconds * 1000).toISOString();
}
