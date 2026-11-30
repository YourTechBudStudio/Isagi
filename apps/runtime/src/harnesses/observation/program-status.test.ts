import assert from 'node:assert/strict';
import test from 'node:test';

import type { RecordedReport } from '../contract.js';
import {
  firstReportReadiness,
  liveStateFromReports,
  parseProgramStatusReport,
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

test('liveStateFromReports: the latest counted report gives the activity', () => {
  const capture = { pendingLoss: 0, capturedAt: null };
  const ready = { readyAt: at(0) };
  const live = (lines: RecordedReport[], ignore?: (r: { id?: string }) => boolean) =>
    liveStateFromReports(lines, capture, ready, ignore);
  assert.deepEqual(live([report(1, 'state=working')]), { ready: true, activity: 'working' });
  assert.equal(live([report(1, 'state=blocked:kind=question')]).activity, 'blocked');
  for (const state of ['idle', 'done', 'error']) {
    assert.equal(live([report(1, 'state=working'), report(2, `state=${state}`)]).activity, 'idle');
  }
  assert.equal(live([]).activity, 'unknown');
  // A trailing gap line makes the activity unknown; a later report restores it.
  assert.equal(live([report(1, 'state=done'), gapLine(2)]).activity, 'unknown');
  assert.equal(live([gapLine(1), report(2, 'state=done')]).activity, 'idle');
  // Ignored and clear reports do not count as the latest report.
  assert.equal(
    live(
      [report(1, 'state=done'), report(2, 'state=working:id=child'), report(3, 'state=clear')],
      (parsed) => parsed.id !== undefined,
    ).activity,
    'idle',
  );
});

test('liveStateFromReports: a pending loss makes the activity unknown; readiness comes from the driver', () => {
  assert.deepEqual(
    liveStateFromReports(
      [report(1, 'state=idle')],
      { pendingLoss: 1, capturedAt: at(2) },
      { readyAt: null },
    ),
    { ready: false, activity: 'unknown' },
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
