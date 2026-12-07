/**
 * `pairTurnEnds` on synthetic inputs (program design §4.7, §6). Every case here is synthetic and labelled so: times
 * are milliseconds after `T0`; real captures are replayed in `capture-fixtures.test.ts`.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import type { Observation } from '../../contract.js';
import { reduceIncarnation } from '../../observation/reduce.js';
import type { OpenCodeLedger, OpenCodeOutcomeKind } from '../ledger.js';
import { pairTurnEnds } from './observe.js';

const T0 = Date.parse('2026-01-01T00:00:00.000Z');
const at = (ms: number) => new Date(T0 + ms).toISOString();
const ms = (iso: string) => Date.parse(iso) - T0;

const working = (time: number, turnStart: 'eligible' | 'ineligible' = 'eligible'): Observation => ({
  _tag: 'Activity',
  at: at(time),
  state: 'working',
  turnStart,
});
const idle = (time: number): Observation => ({ _tag: 'Activity', at: at(time), state: 'idle' });
const gap = (time: number): Observation => ({ _tag: 'Gap', at: at(time), lost: 1 });
const blocked = (time: number): Observation => ({
  _tag: 'Blocked',
  at: at(time),
  kind: 'permission',
});

const fact = { incarnation: 'pty:1' as const, sessionId: 'ses_root' };
function ledger(input: {
  readonly outcomes?: readonly (readonly [number, OpenCodeOutcomeKind])[];
  readonly jobs?: readonly (readonly [number, string, string])[];
}): OpenCodeLedger {
  return {
    children: new Set(),
    executionStarts: [],
    outcomes: (input.outcomes ?? []).map(([time, kind]) => ({ ...fact, at: at(time), kind })),
    jobUpdates: (input.jobs ?? []).map(([time, jobId, status]) => ({
      ...fact,
      at: at(time),
      jobId,
      status,
    })),
  };
}

/** Pairs, then renders each observation as `tag@ms` and folds the result with the shared reducer. */
function pair(base: readonly Observation[], facts: OpenCodeLedger, now: number | null) {
  const result = pairTurnEnds({
    base,
    ledger: facts,
    now: now === null || now === Infinity ? now : T0 + now,
  });
  const render = (observation: Observation) =>
    `${observation._tag === 'Activity' ? observation.state : observation._tag}@${ms(observation.at)}`;
  const state = reduceIncarnation(result.observations, true);
  return {
    emitted: result.observations.map(render),
    recheckAt: result.recheckAt === undefined ? undefined : ms(result.recheckAt),
    degraded: result.degraded.map((entry) => entry.code),
    turns: state.turns.map((turn) =>
      turn.end === null
        ? `open@${ms(turn.startedAt)}${turn.interrupted ? '(int)' : ''}`
        : `${turn.end.outcome}@${ms(turn.startedAt)}-${ms(turn.end.at)}`,
    ),
    activity: state.activity,
  };
}

test('synthetic: an outcome inside the span ends it at the idle', () => {
  const result = pair([working(0), idle(1000)], ledger({ outcomes: [[980, 'succeeded']] }), 1001);
  assert.deepEqual(result.emitted, ['working@0', 'done@1000']);
  assert.deepEqual(result.turns, ['ended@0-1000']);
});

test('synthetic: failed → error; interrupted → Interrupted then idle', () => {
  assert.deepEqual(
    pair([working(0), idle(1000)], ledger({ outcomes: [[980, 'failed']] }), 1001).turns,
    ['failed@0-1000'],
  );
  const interrupted = pair(
    [working(0), idle(1000)],
    ledger({ outcomes: [[990, 'interrupted']] }),
    1001,
  );
  assert.deepEqual(interrupted.emitted, ['working@0', 'Interrupted@1000', 'idle@1000']);
  assert.deepEqual(interrupted.turns, ['open@0(int)']);
});

test('synthetic: the last outcome in the span wins (a subagent parent wakes up)', () => {
  const result = pair(
    [working(0), idle(5000)],
    ledger({
      outcomes: [
        [2000, 'succeeded'],
        [4990, 'failed'],
      ],
    }),
    5001,
  );
  assert.deepEqual(result.turns, ['failed@0-5000']);
});

test('synthetic: second tier takes an outcome recorded within the grace after the idle', () => {
  const result = pair([working(0), idle(1000)], ledger({ outcomes: [[1400, 'succeeded']] }), 1401);
  assert.deepEqual(result.emitted, ['working@0', 'done@1000']);
});

test('synthetic: the second tier is clipped at the next working; that outcome serves the next span', () => {
  const base = [working(0), idle(1000), working(1100), idle(2000)];
  const facts = ledger({ outcomes: [[1200, 'succeeded']] });
  // While the first idle is undecided nothing after it is emitted (no end that the decision would withdraw).
  const before = pair(base, facts, 1500);
  assert.deepEqual(before.emitted, ['working@0']);
  assert.equal(before.recheckAt, 2000);
  const after = pair(base, facts, 2001);
  assert.deepEqual(after.emitted, [
    'working@0',
    'Gap@1000',
    'idle@1000',
    'working@1100',
    'done@2000',
  ]);
  assert.deepEqual(after.turns, ['ambiguous@0-1000', 'ended@1100-2000']);
  assert.deepEqual(after.degraded, ['native_source_unreadable']);
});

test('synthetic: an outcome outside every span serves none (ineligible neighbour, after a Gap)', () => {
  const ineligibleNeighbour = pair(
    [working(0, 'ineligible'), idle(500), working(1000), idle(2000)],
    ledger({ outcomes: [[400, 'succeeded']] }),
    3001,
  );
  assert.deepEqual(ineligibleNeighbour.emitted, [
    'working@0',
    'idle@500',
    'working@1000',
    'Gap@2000',
    'idle@2000',
  ]);
  const beforeGap = pair(
    [working(0), gap(1000), working(2000), idle(3000)],
    ledger({ outcomes: [[1500, 'succeeded']] }),
    4001,
  );
  assert.deepEqual(beforeGap.emitted, [
    'working@0',
    'Gap@1000',
    'working@2000',
    'Gap@3000',
    'idle@3000',
  ]);
});

test('synthetic: an outcome-less idle is never dropped, even with an execution in flight (nav, c2)', () => {
  const result = pair(
    [working(0), idle(18), working(36), idle(3000)],
    ledger({ outcomes: [[2990, 'succeeded']] }),
    3001,
  );
  assert.deepEqual(result.turns, ['ambiguous@0-18', 'ended@36-3000']);
});

test('synthetic: a missing outcome waits for the grace, then becomes Gap + idle with a degradation', () => {
  const base = [working(0), idle(1000)];
  const waiting = pair(base, ledger({}), 1999);
  assert.deepEqual(waiting.emitted, ['working@0']);
  assert.equal(waiting.recheckAt, 2000);
  assert.equal(waiting.activity, 'working');
  const decided = pair(base, ledger({}), 2000);
  assert.deepEqual(decided.emitted, ['working@0', 'Gap@1000', 'idle@1000']);
  assert.deepEqual(decided.turns, ['ambiguous@0-1000']);
  assert.equal(decided.activity, 'idle');
  assert.deepEqual(pair(base, ledger({}), null).emitted, ['working@0']);
  assert.deepEqual(pair(base, ledger({}), Infinity).emitted, [
    'working@0',
    'Gap@1000',
    'idle@1000',
  ]);
});

test('synthetic: an ineligible span and an idle with no span pass through', () => {
  const result = pair([idle(0), working(100, 'ineligible'), idle(200)], ledger({}), 5000);
  assert.deepEqual(result.emitted, ['idle@0', 'working@100', 'idle@200']);
  assert.deepEqual(result.turns, []);
});

test('synthetic: a Gap inside a span closes it; the idle after it has no span', () => {
  const result = pair(
    [working(0), gap(500), idle(1000)],
    ledger({ outcomes: [[990, 'succeeded']] }),
    5000,
  );
  assert.deepEqual(result.emitted, ['working@0', 'Gap@500', 'idle@1000']);
  assert.deepEqual(result.turns, ['ambiguous@0-500']);
});

test('synthetic: Blocked observations pass through inside a span', () => {
  const result = pair(
    [working(0), blocked(200), working(400), idle(1000)],
    ledger({ outcomes: [[990, 'succeeded']] }),
    1001,
  );
  assert.deepEqual(result.emitted, ['working@0', 'Blocked@200', 'working@400', 'done@1000']);
});

// A background job started in the prompted span: running before its idle, completed 3 s later, then the wake-up.
const oneJob = ledger({
  outcomes: [
    [990, 'succeeded'],
    [4990, 'succeeded'],
  ],
  jobs: [
    [900, 'job_a', 'running'],
    [4000, 'job_a', 'completed'],
  ],
});

test('synthetic: a turn continues through the wake-up while its job runs, then ends with it (W-1)', () => {
  // At the first idle only the job's `running` update exists.
  const before = pair(
    [working(0), idle(1000)],
    ledger({ outcomes: [[990, 'succeeded']], jobs: [[900, 'job_a', 'running']] }),
    1001,
  );
  assert.deepEqual(before.emitted, ['working@0']);
  assert.equal(before.recheckAt, undefined);
  assert.equal(before.activity, 'working');
  const result = pair([working(0), idle(1000), working(4030), idle(5000)], oneJob, 5001);
  assert.deepEqual(result.emitted, ['working@0', 'working@4030', 'done@5000']);
  assert.deepEqual(result.turns, ['ended@0-5000']);
});

test('synthetic: two jobs, A ends first: the turn ends only after B’s wake-up', () => {
  const base = [working(0), idle(1000), working(4030), idle(4500), working(8030), idle(8500)];
  const facts = ledger({
    outcomes: [
      [990, 'succeeded'],
      [4490, 'succeeded'],
      [8490, 'succeeded'],
    ],
    jobs: [
      [900, 'job_a', 'running'],
      [920, 'job_b', 'running'],
      [4000, 'job_a', 'completed'],
      [8000, 'job_b', 'completed'],
    ],
  });
  assert.deepEqual(pair(base.slice(0, 4), facts, 4501).turns, ['open@0']);
  assert.deepEqual(pair(base, facts, 8501).turns, ['ended@0-8500']);
});

test('synthetic: two jobs, B ends first: the same single turn', () => {
  const base = [working(0), idle(1000), working(4030), idle(4500), working(8030), idle(8500)];
  const facts = ledger({
    outcomes: [
      [990, 'succeeded'],
      [4490, 'succeeded'],
      [8490, 'succeeded'],
    ],
    jobs: [
      [900, 'job_a', 'running'],
      [920, 'job_b', 'running'],
      [4000, 'job_b', 'completed'],
      [8000, 'job_a', 'error'],
    ],
  });
  assert.deepEqual(pair(base, facts, 8501).turns, ['ended@0-8500']);
});

test('synthetic: a job started by a wake-up span also holds the turn', () => {
  const base = [working(0), idle(1000), working(4030), idle(4500), working(8030), idle(8500)];
  const facts = ledger({
    outcomes: [
      [990, 'succeeded'],
      [4490, 'succeeded'],
      [8490, 'succeeded'],
    ],
    jobs: [
      [900, 'job_a', 'running'],
      [4000, 'job_a', 'completed'],
      [4400, 'job_c', 'running'],
      [8000, 'job_c', 'completed'],
    ],
  });
  assert.deepEqual(pair(base.slice(0, 4), facts, 4501).turns, ['open@0']);
  assert.deepEqual(pair(base, facts, 8501).turns, ['ended@0-8500']);
});

test('synthetic: a job that never ends keeps the turn open through every later span, with no recheck', () => {
  const facts = ledger({
    outcomes: [
      [990, 'succeeded'],
      [2990, 'succeeded'],
    ],
    jobs: [[900, 'dev_server', 'running']],
  });
  const result = pair([working(0), idle(1000), working(2000), idle(3000)], facts, 60_000);
  assert.deepEqual(result.emitted, ['working@0', 'working@2000']);
  assert.deepEqual(result.turns, ['open@0']);
  assert.equal(result.recheckAt, undefined);
  assert.equal(result.activity, 'working');
});

test('synthetic: a job from an interrupted turn holds nothing later', () => {
  const facts = ledger({
    outcomes: [
      [990, 'interrupted'],
      [2990, 'succeeded'],
    ],
    jobs: [[900, 'dev_server', 'running']],
  });
  const result = pair([working(0), idle(1000), working(2000), idle(3000)], facts, 3001);
  assert.deepEqual(result.emitted, [
    'working@0',
    'Interrupted@1000',
    'idle@1000',
    'working@2000',
    'done@3000',
  ]);
  assert.deepEqual(result.turns, ['failed@0-2000', 'ended@2000-3000']);
});

test('synthetic: a base Gap ends a held turn; the next span is a new turn its job does not hold', () => {
  const facts = ledger({
    outcomes: [
      [990, 'succeeded'],
      [2990, 'succeeded'],
    ],
    jobs: [[900, 'dev_server', 'running']],
  });
  const result = pair([working(0), idle(1000), gap(1500), working(2000), idle(3000)], facts, 3001);
  assert.deepEqual(result.emitted, ['working@0', 'Gap@1500', 'working@2000', 'done@3000']);
  // The reducer starts no turn after a Gap until a boundary resyncs it; the point here is that `done` is not held.
  assert.deepEqual(result.turns, ['ambiguous@0-1500']);
});

test('synthetic: an interrupt is never held, even with a job running', () => {
  const facts = ledger({ outcomes: [[990, 'interrupted']], jobs: [[900, 'job_a', 'running']] });
  assert.deepEqual(pair([working(0), idle(1000)], facts, 1001).emitted, [
    'working@0',
    'Interrupted@1000',
    'idle@1000',
  ]);
});

test('synthetic: a job that ends with no wake-up releases the end a grace after it ended', () => {
  const facts = ledger({
    outcomes: [[990, 'succeeded']],
    jobs: [
      [900, 'job_a', 'running'],
      [4000, 'job_a', 'completed'],
    ],
  });
  const base = [working(0), idle(1000)];
  const pending = pair(base, facts, 4999);
  assert.deepEqual(pending.emitted, ['working@0']);
  assert.equal(pending.recheckAt, 5000);
  assert.deepEqual(pair(base, facts, 5000).emitted, ['working@0', 'done@1000']);
  assert.deepEqual(pair(base, facts, null).emitted, ['working@0']);
  assert.deepEqual(pair(base, facts, Infinity).emitted, ['working@0', 'done@1000']);
});

test('synthetic: a missing outcome in a continuation span ends the whole turn with a gap', () => {
  const facts = ledger({
    outcomes: [[990, 'succeeded']],
    jobs: [
      [900, 'job_a', 'running'],
      [4000, 'job_a', 'cancelled'],
    ],
  });
  const base = [working(0), idle(1000), working(4030), idle(4032)];
  assert.deepEqual(pair(base, facts, 4500).turns, ['open@0']);
  const result = pair(base, facts, 5032);
  assert.deepEqual(result.emitted, ['working@0', 'working@4030', 'Gap@4032', 'idle@4032']);
  assert.deepEqual(result.turns, ['ambiguous@0-4032']);
});

/** Every `now` from `from` to `to` in `step` ms: the turns each read, and any end the final read does not have. */
function retractions(
  base: readonly Observation[],
  facts: OpenCodeLedger,
  from: number,
  to: number,
  step = 10,
) {
  const final = new Set(
    pair(base, facts, Infinity).turns.filter((turn) => !turn.startsWith('open')),
  );
  const withdrawn: string[] = [];
  for (let now = from; now <= to; now += step) {
    for (const turn of pair(base, facts, now).turns) {
      if (!turn.startsWith('open') && !final.has(turn)) withdrawn.push(`now=${now}: ${turn}`);
    }
  }
  return withdrawn;
}

test('synthetic: nothing after a pending idle is emitted until it is decided, so no end is withdrawn', () => {
  // The first idle has no outcome yet; the next span is short and succeeds well within the first idle's grace.
  const facts = ledger({ outcomes: [[1490, 'succeeded']] });
  const base = [working(0), idle(1000), working(1100), idle(1500)];
  const pending = pair(base, facts, 1600);
  assert.deepEqual(pending.emitted, ['working@0']);
  assert.deepEqual(pending.turns, ['open@0']);
  assert.equal(pending.activity, 'working');
  assert.equal(pending.recheckAt, 2000);
  assert.deepEqual(pair(base, facts, 2000).turns, ['ambiguous@0-1000', 'ended@1100-1500']);
  assert.deepEqual(retractions(base, facts, 1000, 2600), []);
});

test('synthetic: the same with a job that went running in the first span and ended before the second', () => {
  const facts = ledger({
    outcomes: [[1490, 'succeeded']],
    jobs: [
      [500, 'job_a', 'running'],
      [1050, 'job_a', 'completed'],
    ],
  });
  const base = [working(0), idle(1000), working(1100), idle(1500)];
  assert.deepEqual(pair(base, facts, 1600).turns, ['open@0']);
  assert.deepEqual(pair(base, facts, Infinity).turns, ['ambiguous@0-1000', 'ended@1100-1500']);
  assert.deepEqual(retractions(base, facts, 1000, 2600), []);
});

test('synthetic: Ready still passes while an idle is pending', () => {
  const ready: Observation = { _tag: 'Ready', at: at(1200) };
  const result = pair([working(0), idle(1000), working(1100), ready], ledger({}), 1500);
  assert.deepEqual(result.emitted, ['working@0', 'Ready@1200']);
});

test('synthetic: a repeated idle inside a held turn is not read as an interrupt', () => {
  const result = pair([working(0), idle(1000), idle(1500)], oneJob, 2000);
  assert.deepEqual(result.emitted, ['working@0']);
  assert.deepEqual(result.turns, ['open@0']);
  assert.equal(result.activity, 'working');
});
