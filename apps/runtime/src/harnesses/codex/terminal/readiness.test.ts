import assert from 'node:assert/strict';
import test from 'node:test';

import { fixtureReports, replayTerminal } from '../../capture-fixtures.js';
import { noCapture, type RecordedReport } from '../../contract.js';
import {
  liveStateFromObservations,
  parseProgramStatusReport,
} from '../../observation/program-status.js';
import { codexQuietIdleMs, codexReadiness, codexTerminalDriver } from './terminal.js';

const at = (ms: number) => new Date(Date.UTC(2026, 10, 29, 21, 0, 0) + ms).toISOString();
const report = (ms: number, state: string): RecordedReport => ({
  receivedAt: at(ms),
  line: { _tag: 'Report', payload: `state=${state}:app=codex` },
});
const gap = (ms: number): RecordedReport => ({
  receivedAt: at(ms),
  line: { _tag: 'Gap', lost: 1 },
});

const launches = [
  'cold1',
  'cold2',
  'cold3',
  'cold4',
  'cold5',
  'cold_nomcp',
  'turn1',
  'esc1',
  'approve1',
  'deny_esc',
  'deny_nav',
  'explore_dialog',
];

test('W is one second', () => {
  assert.equal(codexQuietIdleMs, 1000);
});

test('a candidate is settled by a later line after i + W', () => {
  assert.deepEqual(codexReadiness([report(0, 'idle'), report(1500, 'clear')], noCapture), {
    readyAt: at(1000),
  });
});

test('a candidate is settled by a live capture read at or after i + W with no pending loss', () => {
  assert.deepEqual(codexReadiness([report(0, 'idle')], { pendingLoss: 0, capturedAt: at(1000) }), {
    readyAt: at(1000),
  });
  assert.deepEqual(codexReadiness([report(0, 'idle')], { pendingLoss: 1, capturedAt: at(5000) }), {
    readyAt: null,
    recheckAt: at(1000),
  });
});

test('a candidate is broken by a report or a gap at or before i + W', () => {
  assert.deepEqual(
    codexReadiness([report(0, 'idle'), report(1000, 'working'), report(1100, 'idle')], {
      pendingLoss: 0,
      capturedAt: at(1500),
    }),
    { readyAt: null, recheckAt: at(2100) },
  );
  assert.deepEqual(codexReadiness([report(0, 'done'), gap(500)], noCapture), { readyAt: null });
});

test('done and error are candidates; working and blocked are not', () => {
  assert.deepEqual(codexReadiness([report(0, 'done'), report(2000, 'working')], noCapture), {
    readyAt: at(1000),
  });
  assert.deepEqual(codexReadiness([report(0, 'error'), report(2000, 'working')], noCapture), {
    readyAt: at(1000),
  });
  assert.deepEqual(
    codexReadiness([report(0, 'working'), report(2000, 'blocked:kind=question')], noCapture),
    {
      readyAt: null,
    },
  );
});

test('recheckAt is carried while the latest candidate is undecided; no candidate, no recheck', () => {
  assert.deepEqual(codexReadiness([report(0, 'idle')], { pendingLoss: 0, capturedAt: at(400) }), {
    readyAt: null,
    recheckAt: at(1000),
  });
  assert.deepEqual(codexReadiness([], noCapture), { readyAt: null });
  assert.deepEqual(codexReadiness([report(0, 'working')], noCapture), { readyAt: null });
});

test('readiness is latched: later turns never move or clear it', () => {
  const startup = [report(0, 'idle'), report(2000, 'working')];
  const later = [...startup, report(2100, 'done'), report(2150, 'working'), report(2200, 'idle')];
  assert.deepEqual(codexReadiness(startup, noCapture), { readyAt: at(1000) });
  assert.deepEqual(codexReadiness(later, noCapture), { readyAt: at(1000) });
});

test('recheckAt flips readiness with no new bytes once the capture read passes it', () => {
  const lines = [report(0, 'idle')];
  const before = codexReadiness(lines, { pendingLoss: 0, capturedAt: at(999) });
  assert.equal(before.readyAt, null);
  const after = codexReadiness(lines, { pendingLoss: 0, capturedAt: before.recheckAt ?? null });
  assert.equal(after.readyAt, at(1000));
});

test('observe and admission agree on the same lines and capture', () => {
  for (const capturedAt of [null, at(400), at(1000), at(3000)]) {
    const lines = [report(0, 'idle'), report(120, 'working'), report(500, 'idle')];
    const capture = { pendingLoss: 0, capturedAt };
    const replay = replayTerminal(codexTerminalDriver, lines, {
      capture,
      session: { id: 1, harness: 'codex', cwd: '/x' },
    });
    const admission = liveStateFromObservations(
      replay.result.observations,
      capture,
      codexTerminalDriver.readiness(lines, capture),
    );
    assert.equal(replay.state.readyAt !== null, admission.ready, `capturedAt ${capturedAt}`);
    assert.equal(replay.live.ready, admission.ready);
  }
});

for (const scenario of launches) {
  test(`${scenario}: the startup blip is broken and readiness lands W after the final startup idle`, () => {
    const lines = fixtureReports('codex', scenario);
    const states = lines.map((line) =>
      line.line._tag === 'Report' ? parseProgramStatusReport(line.line.payload)?.state : 'gap',
    );
    // Every launch reports idle, the working blip, then idle again.
    assert.deepEqual(states.slice(0, 3), ['idle', 'working', 'idle']);
    const [first, blip, final] = lines.map((line) => Date.parse(line.receivedAt));
    assert.ok(blip !== undefined && first !== undefined && final !== undefined);
    assert.ok(blip - first >= 100 && blip - first <= 131, `blip after ${blip - first} ms`);
    assert.deepEqual(codexReadiness(lines, noCapture), {
      readyAt: new Date(final + codexQuietIdleMs).toISOString(),
    });
  });
}
