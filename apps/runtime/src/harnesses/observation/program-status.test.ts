import assert from 'node:assert/strict';
import test from 'node:test';

import type { Observation, RecordedReport } from '../contract.js';
import {
  firstReportReadiness,
  liveStateFromObservations,
  parseProgramStatusReport,
  quietReportReadiness,
  reportObservations,
} from './program-status.js';

const at = (second: number) => new Date(Date.UTC(2026, 10, 29, 21, 0, second)).toISOString();
const report = (second: number, payload: string): RecordedReport => ({
  receivedAt: at(second),
  line: { _tag: 'Report', payload },
});
const gapLine = (second: number): RecordedReport => ({
  receivedAt: at(second),
  line: { _tag: 'Gap', lost: 2 },
});
const base64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');
const rules = {
  readiness: { readyAt: null },
  classifyWorking: () => 'eligible' as const,
};

test('parser: fields and base64 title and msg', () => {
  assert.deepEqual(
    parseProgramStatusReport(
      `state=working:app=claude-code:id=bw8897pk1:title=${base64('Run sleep')}:msg=${base64('1 shell still running')}`,
    ),
    {
      state: 'working',
      app: 'claude-code',
      id: 'bw8897pk1',
      title: 'Run sleep',
      msg: '1 shell still running',
    },
  );
  assert.deepEqual(parseProgramStatusReport('state=blocked:kind=permission:app=codex'), {
    state: 'blocked',
    kind: 'permission',
    app: 'codex',
  });
  assert.deepEqual(parseProgramStatusReport('state=clear'), { state: 'clear' });
  assert.equal(parseProgramStatusReport('state=dancing'), null);
  assert.equal(parseProgramStatusReport('garbage'), null);
});

test('reportObservations maps each state and the readiness', () => {
  const result = reportObservations(
    [
      report(1, 'state=idle'),
      report(2, 'state=working'),
      report(3, 'state=done'),
      report(4, 'state=error'),
      gapLine(5),
    ],
    { ...rules, readiness: { readyAt: at(1) } },
  );
  assert.deepEqual(result.observations, [
    { _tag: 'Activity', at: at(1), state: 'idle' },
    { _tag: 'Activity', at: at(2), state: 'working', turnStart: 'eligible' },
    { _tag: 'Activity', at: at(3), state: 'done' },
    { _tag: 'Activity', at: at(4), state: 'error' },
    { _tag: 'Gap', at: at(5), lost: 2 },
    { _tag: 'Ready', at: at(1) },
  ]);
  assert.deepEqual(result.degraded, []);
});

test('ignore drops a report with no degradation; clear gives nothing and no degradation', () => {
  const result = reportObservations(
    [
      report(1, 'state=working:id=child'),
      report(2, 'state=clear'),
      report(3, 'state=clear:id=child'),
    ],
    { ...rules, ignore: (parsed) => parsed.id !== undefined },
  );
  assert.deepEqual(result, { observations: [], degraded: [] });
});

test('blocked with no kind is question with no degradation; an unknown kind degrades', () => {
  const kindless = reportObservations(
    [report(1, `state=blocked:msg=${base64('dialog open')}`)],
    rules,
  );
  assert.deepEqual(kindless.observations, [{ _tag: 'Blocked', at: at(1), kind: 'question' }]);
  assert.deepEqual(kindless.degraded, []);
  const unknown = reportObservations([report(1, 'state=blocked:kind=telepathy')], rules);
  assert.deepEqual(unknown.observations, [{ _tag: 'Blocked', at: at(1), kind: 'question' }]);
  assert.equal(unknown.degraded[0]?.code, 'unrecognised_record');
});

test('an unparseable payload gives nothing and degrades', () => {
  const result = reportObservations([report(1, 'nonsense')], rules);
  assert.deepEqual(result.observations, []);
  assert.equal(result.degraded[0]?.code, 'unrecognised_record');
});

const working = (second: number): Observation => ({
  _tag: 'Activity',
  at: at(second),
  state: 'working',
  turnStart: 'eligible',
});
const settled = (second: number, state: 'idle' | 'done' | 'error'): Observation => ({
  _tag: 'Activity',
  at: at(second),
  state,
});

test('liveStateFromObservations: the latest activity, blocked or gap observation gives the activity', () => {
  const capture = { pendingLoss: 0, capturedAt: null };
  const live = (observations: Observation[]) =>
    liveStateFromObservations(observations, capture, { readyAt: at(0) });
  assert.deepEqual(live([working(1)]), { ready: true, activity: 'working' });
  assert.equal(
    live([working(1), { _tag: 'Blocked', at: at(2), kind: 'permission' }]).activity,
    'blocked',
  );
  for (const state of ['idle', 'done', 'error'] as const) {
    assert.equal(live([working(1), settled(2, state)]).activity, 'idle');
  }
  assert.equal(live([]).activity, 'unknown');
  // A later gap makes the activity unknown; a later activity restores it.
  assert.equal(live([settled(1, 'done'), { _tag: 'Gap', at: at(2), lost: 1 }]).activity, 'unknown');
  assert.equal(live([{ _tag: 'Gap', at: at(1), lost: 1 }, settled(2, 'done')]).activity, 'idle');
});

test('liveStateFromObservations: Interrupted and Ready do not change the activity', () => {
  const capture = { pendingLoss: 0, capturedAt: null };
  const live = (observations: Observation[]) =>
    liveStateFromObservations(observations, capture, { readyAt: at(0) }).activity;
  assert.equal(live([working(1), { _tag: 'Interrupted', at: at(2) }]), 'working');
  assert.equal(live([settled(1, 'idle'), { _tag: 'Ready', at: at(2) }]), 'idle');
  assert.equal(
    live([
      { _tag: 'Interrupted', at: at(1) },
      { _tag: 'Ready', at: at(1) },
    ]),
    'unknown',
  );
});

test('liveStateFromObservations: order is by `at`, and the later of equal `at` wins', () => {
  const capture = { pendingLoss: 0, capturedAt: null };
  const live = (observations: Observation[]) =>
    liveStateFromObservations(observations, capture, { readyAt: at(0) }).activity;
  // An observation listed later but earlier in time does not win.
  assert.equal(live([settled(2, 'idle'), working(1)]), 'idle');
  // Same `at`: the one listed later wins (Interrupted + idle, Gap + idle read idle).
  assert.equal(live([working(1), { _tag: 'Interrupted', at: at(2) }, settled(2, 'idle')]), 'idle');
  assert.equal(live([{ _tag: 'Gap', at: at(1), lost: 1 }, settled(1, 'idle')]), 'idle');
  assert.equal(live([settled(1, 'idle'), working(1)]), 'working');
});

test('liveStateFromObservations: a pending loss makes the activity unknown; readiness comes from the driver', () => {
  assert.deepEqual(
    liveStateFromObservations(
      [settled(1, 'idle')],
      { pendingLoss: 1, capturedAt: at(2) },
      { readyAt: null },
    ),
    { ready: false, activity: 'unknown' },
  );
  assert.deepEqual(
    liveStateFromObservations([], { pendingLoss: 0, capturedAt: null }, { readyAt: at(3) }),
    { ready: true, activity: 'unknown' },
  );
});

test('quietReportReadiness: a non-Codex window and candidate rule', () => {
  const quiet = { quietMs: 3000, isCandidate: (r: { state: string }) => r.state === 'idle' };
  const capture = { pendingLoss: 0, capturedAt: null };
  // `done` is not a candidate under this rule; the idle at 2 is broken by the line at 4, the idle at 4 settles at 8.
  assert.deepEqual(
    quietReportReadiness(
      [
        report(1, 'state=done'),
        report(2, 'state=idle'),
        report(4, 'state=idle'),
        report(8, 'state=working'),
      ],
      capture,
      quiet,
    ),
    { readyAt: at(7) },
  );
  // A gap line breaks a candidate like any other line.
  assert.deepEqual(quietReportReadiness([report(1, 'state=idle'), gapLine(2)], capture, quiet), {
    readyAt: null,
  });
  // The latest candidate is undecided until a capture read reaches its deadline with no pending loss.
  assert.deepEqual(quietReportReadiness([report(1, 'state=idle')], capture, quiet), {
    readyAt: null,
    recheckAt: at(4),
  });
  assert.deepEqual(
    quietReportReadiness([report(1, 'state=idle')], { pendingLoss: 0, capturedAt: at(4) }, quiet),
    { readyAt: at(4) },
  );
  assert.deepEqual(
    quietReportReadiness([report(1, 'state=idle')], { pendingLoss: 1, capturedAt: at(5) }, quiet),
    { readyAt: null, recheckAt: at(4) },
  );
});

test('firstReportReadiness: ready at the first report', () => {
  assert.deepEqual(firstReportReadiness([]), { readyAt: null });
  assert.deepEqual(
    firstReportReadiness([gapLine(1), report(2, 'state=idle'), report(3, 'state=working')]),
    {
      readyAt: at(2),
    },
  );
});
