/** agy 1.5.20 and 1.5.23 capture replays through the terminal driver, the shared reducer and admission (program design §4.2). */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  fixtureInputs,
  fixtureReports,
  linesThrough,
  replayTerminal,
} from '../capture-fixtures.js';
import type { ProgramStatusCaptureView, RecordedReport } from '../contract.js';
import { antigravityHarness } from './harness.js';
import {
  antigravityAuthGraceMs,
  antigravityReadiness,
  antigravityTerminalDriver,
  withoutStartupAuthBlip,
} from './terminal/terminal.js';

const session = { id: 1, harness: 'antigravity' as const, cwd: '/capture' };
const lines = (scenario: string) => fixtureReports('antigravity', scenario);
const replay = (
  reports: readonly RecordedReport[],
  options: { readonly capture?: ProgramStatusCaptureView; readonly live?: boolean } = {},
) => replayTerminal(antigravityTerminalDriver, reports, { session, ...options });
const captureAt = (at: number): ProgramStatusCaptureView => ({
  pendingLoss: 0,
  capturedAt: new Date(at).toISOString(),
});
const inputAt = (scenario: string, action: RegExp) => {
  const input = fixtureInputs('antigravity', scenario).find((entry) =>
    action.test(entry.action ?? ''),
  );
  assert.ok(input, `${scenario}: no input matching ${action}`);
  return input.sentAt;
};
const blockedKinds = (reports: readonly RecordedReport[], capture?: ProgramStatusCaptureView) =>
  replay(reports, capture === undefined ? {} : { capture }).result.observations.flatMap(
    (observation) => (observation._tag === 'Blocked' ? [observation.kind] : []),
  );

test('cold start: the sign-in blip is dropped and readiness is the first idle', () => {
  for (const scenario of ['cold_1', 'cold_2', 'cold_3']) {
    const reports = lines(scenario);
    const cold = replay(reports);
    assert.equal(cold.state.readyAt, reports[1]?.receivedAt, scenario);
    assert.deepEqual(blockedKinds(reports), [], scenario);
    assert.equal(cold.state.attention, 'idle', scenario);
    assert.deepEqual(cold.state.turns, [], scenario);
    assert.deepEqual(cold.result.degraded, [], scenario);
    assert.equal(cold.result.recheckAt, undefined, scenario);
    assert.deepEqual(cold.live, { ready: true, activity: 'idle' }, scenario);
  }
});

test('a trailing pre-ready auth report is held for the grace on the live capture clock', () => {
  const blip = linesThrough(lines('cold_1'), '2026-11-30T22:11:34.158Z');
  assert.equal(blip.length, 1);
  const at = Date.parse(blip[0]?.receivedAt ?? '');
  const held = replay(blip, { capture: captureAt(at + antigravityAuthGraceMs - 1) });
  assert.equal(held.result.recheckAt, new Date(at + antigravityAuthGraceMs).toISOString());
  assert.equal(held.state.attention, 'idle');
  assert.equal(held.state.readyAt, null);
  // Admission reads the observations: while the report is held there is none yet, so the activity is unknown.
  assert.deepEqual(held.live, { ready: false, activity: 'unknown' });
});

test('past the grace, a lone auth report is kept and reads as needs you (signed out)', () => {
  const reports = lines('signed_out');
  const beforeQuit = linesThrough(reports, inputAt('signed_out', /^key ctrl\+c/));
  assert.equal(beforeQuit.length, 1);
  const kept = replay(beforeQuit, {
    capture: captureAt(Date.parse(inputAt('signed_out', /^key ctrl\+c/))),
  });
  assert.equal(kept.result.recheckAt, undefined);
  assert.equal(kept.state.attention, 'waiting');
  assert.deepEqual(
    blockedKinds(beforeQuit, captureAt(Date.parse(inputAt('signed_out', /^key ctrl\+c/)))),
    ['auth'],
  );
  // Never ready, so admission keeps waiting and finally refuses the prompt as not ready.
  assert.deepEqual(kept.live, { ready: false, activity: 'blocked' });
  const atGrace = replay(beforeQuit, {
    capture: captureAt(Date.parse(beforeQuit[0]?.receivedAt ?? '') + antigravityAuthGraceMs),
  });
  assert.equal(atGrace.state.attention, 'waiting');
});

test('past the grace, a lone auth report stays held while the capture has lost reports', () => {
  const blip = linesThrough(lines('cold_1'), '2026-11-30T22:11:34.158Z');
  const deadline = Date.parse(blip[0]?.receivedAt ?? '') + antigravityAuthGraceMs;
  const lossy = replay(blip, {
    capture: { pendingLoss: 1, capturedAt: new Date(deadline + 5000).toISOString() },
  });
  assert.equal(lossy.result.recheckAt, new Date(deadline).toISOString());
  assert.equal(lossy.state.attention, 'idle');
});

test('a non-live incarnation drops a trailing pre-ready auth report with no recheck', () => {
  const blip = linesThrough(lines('signed_out'), inputAt('signed_out', /^key ctrl\+c/));
  const dead = replay(blip, { live: false });
  assert.equal(dead.result.recheckAt, undefined);
  assert.deepEqual(blockedKinds(blip), []);
  assert.equal(dead.state.attention, 'idle');
});

test('the filter never touches lines from the first idle on: a later auth report reads as needs you', () => {
  const reports = lines('cold_1');
  const expiry: RecordedReport = {
    receivedAt: '2026-11-30T22:11:36.000Z',
    line: { _tag: 'Report', payload: 'state=blocked:kind=auth:app=antigravity' },
  };
  const later = [...reports.slice(0, 2), expiry];
  assert.deepEqual(
    withoutStartupAuthBlip(later, captureAt(Date.parse(expiry.receivedAt))).lines,
    later.slice(1),
  );
  const expired = replay(later, { capture: captureAt(Date.parse(expiry.receivedAt)) });
  assert.equal(expired.result.recheckAt, undefined);
  assert.equal(expired.state.attention, 'waiting');
  assert.deepEqual(expired.live, { ready: true, activity: 'blocked' });
});

test('readiness is latched at the first idle and ignores everything before it', () => {
  const reports = lines('turn_two_line');
  const readyAt = reports[1]?.receivedAt ?? null;
  for (let count = 2; count <= reports.length; count += 1) {
    assert.equal(antigravityReadiness(reports.slice(0, count)).readyAt, readyAt);
  }
  assert.equal(antigravityReadiness(reports.slice(0, 1)).readyAt, null);
});

test('input sent before the first idle finds the agent not ready; at or after it, ready', () => {
  // agy dropped the paste sent 32 ms after its first report (before `idle`) and kept the one sent after `idle`.
  const early = linesThrough(lines('drop_first_25'), inputAt('drop_first_25', /^paste/));
  assert.equal(
    replay(early, { capture: captureAt(Date.parse(inputAt('drop_first_25', /^paste/))) }).live
      .ready,
    false,
  );
  for (const scenario of ['drop_first_300', 'submit_at_idle_1']) {
    const sent = inputAt(scenario, /^paste/);
    const atSend = replay(linesThrough(lines(scenario), sent), {
      capture: captureAt(Date.parse(sent)),
    });
    assert.deepEqual(atSend.live, { ready: true, activity: 'idle' }, scenario);
  }
});

test('turns: working then done ends the turn; idle needs a key afterwards and opens no turn', () => {
  const submitted = replay(lines('submit_at_idle_1'));
  assert.deepEqual(submitted.state.turns, [
    {
      startedAt: '2026-11-30T22:27:12.771Z',
      end: { at: '2026-11-30T22:27:16.938Z', outcome: 'ended' },
      interrupted: false,
    },
  ]);
  const two = replay(lines('turn_two_line'));
  assert.deepEqual(
    two.state.turns.map((turn) => turn.end?.outcome),
    ['ended', 'ended'],
  );
  const doneThenKey = lines('done_then_key');
  const afterDone = replay(linesThrough(doneThenKey, '2026-11-30T22:18:33.000Z'));
  assert.equal(afterDone.state.attention, 'idle');
  assert.deepEqual(afterDone.live, { ready: true, activity: 'idle' });
  assert.equal(replay(doneThenKey).state.turns.length, 2);
});

for (const scenario of ['esc_generating', 'esc_streaming', 'perm_esc', 'perm_deny_option4']) {
  test(`${scenario}: idle during a turn interrupts it, which stays open and waits`, () => {
    const reports = lines(scenario);
    const firstTurnIdle = reports.findIndex(
      (line, index) =>
        index > 2 && line.line._tag === 'Report' && line.line.payload.startsWith('state=idle'),
    );
    const interrupted = replay(reports.slice(0, firstTurnIdle + 1));
    assert.deepEqual(interrupted.state.turns.at(-1)?.end, null);
    assert.equal(interrupted.state.turns.at(-1)?.interrupted, true);
    assert.equal(interrupted.state.attention, 'waiting');
    assert.deepEqual(interrupted.live, { ready: true, activity: 'idle' });
  });
}

for (const [scenario, kind] of [
  ['perm_approve', 'permission'],
  ['question_answer', 'question'],
] as const) {
  test(`${scenario}: blocked:${kind} waits on the person, then the turn continues to done`, () => {
    const reports = lines(scenario);
    const blockedIndex = reports.findIndex(
      (line) =>
        line.line._tag === 'Report' && line.line.payload.startsWith(`state=blocked:kind=${kind}`),
    );
    const blocked = replay(reports.slice(0, blockedIndex + 1));
    assert.equal(blocked.state.attention, 'waiting');
    assert.deepEqual(blocked.live, { ready: true, activity: 'blocked' });
    const full = replay(reports);
    assert.equal(full.state.turns.length, 1);
    assert.equal(full.state.turns[0]?.end?.outcome, 'ended');
  });
}

test('error_offline: an error report fails the turn', () => {
  const reports = lines('error_offline');
  const failed = replay(linesThrough(reports, '2026-11-30T22:24:50.000Z'));
  assert.deepEqual(failed.state.turns[0]?.end, {
    at: '2026-11-30T22:24:49.901Z',
    outcome: 'failed',
    reason: 'harness_error',
  });
  assert.equal(failed.state.attention, 'error');
});

test('quit_ctrl_d: one idle at quit and no clear; nothing opens a turn or degrades', () => {
  const quit = replay(lines('quit_ctrl_d'), { live: false });
  assert.deepEqual(quit.state.turns, []);
  assert.deepEqual(quit.result.degraded, []);
  assert.equal(quit.state.attention, 'idle');
});

for (const scenario of ['split_paste_skill', 'split_paste_long']) {
  test(`${scenario}: the prepared input (invocation paste, 100 ms, text paste, 250 ms, Enter) starts and ends exactly one turn`, () => {
    const reports = lines(scenario);
    const firstPaste = inputAt(scenario, /^paste "\/probe-review "$/);
    const atSend = replay(linesThrough(reports, firstPaste), {
      capture: captureAt(Date.parse(firstPaste)),
    });
    assert.deepEqual(atSend.live, { ready: true, activity: 'idle' }, scenario);
    const payloadAt = (state: string) =>
      reports.find((line) => line.line._tag === 'Report' && line.line.payload.startsWith(state))
        ?.receivedAt;
    const full = replay(reports, { live: false });
    assert.deepEqual(
      full.state.turns,
      [
        {
          startedAt: payloadAt('state=working'),
          end: { at: payloadAt('state=done'), outcome: 'ended' },
          interrupted: false,
        },
      ],
      scenario,
    );
    assert.deepEqual(blockedKinds(reports), [], scenario);
    assert.deepEqual(full.result.degraded, [], scenario);
  });
}

test('split_paste_skill: an expired-token sign-in held the auth report 1064 ms, still inside the grace', () => {
  const reports = lines('split_paste_skill');
  const [blip, idle] = reports;
  assert.ok(blip && idle);
  const gap = Date.parse(idle.receivedAt) - Date.parse(blip.receivedAt);
  assert.ok(gap > 1000 && gap < antigravityAuthGraceMs, `gap ${gap} ms`);
  // A live pass just before the `idle` arrived: the blip is still held, so the badge never flashes needs you.
  const justBefore = replay([blip], { capture: captureAt(Date.parse(idle.receivedAt) - 1) });
  assert.equal(
    justBefore.result.recheckAt,
    new Date(Date.parse(blip.receivedAt) + antigravityAuthGraceMs).toISOString(),
  );
  assert.equal(justBefore.state.attention, 'idle');
  assert.deepEqual(blockedKinds([blip], captureAt(Date.parse(idle.receivedAt) - 1)), []);
});

test('split_paste_skill: the recorded writes are the shipped prepareInput encoding', () => {
  const steps = antigravityHarness.input.prepareInput({
    modifiers: [{ kind: 'skill', name: 'probe-review' }],
    text: 'say hi in one short sentence',
  });
  // The fixture records each paste decoded (without the bracketed-paste markers) and Enter as `key enter`.
  const expected = steps.flatMap((step) =>
    'write' in step
      ? [step.write === '\r' ? 'key enter' : `paste ${JSON.stringify(step.write.slice(6, -6))}`]
      : [],
  );
  const recorded = fixtureInputs('antigravity', 'split_paste_skill').filter((entry) =>
    /^(paste |key enter$)/.test(entry.action ?? ''),
  );
  assert.deepEqual(
    recorded.map((entry) => entry.action),
    expected,
  );
  const pauses = steps.flatMap((step) => ('pauseMs' in step ? [step.pauseMs] : []));
  recorded.slice(1).forEach((entry, index) => {
    const gap = Date.parse(entry.sentAt) - Date.parse(recorded[index]?.sentAt ?? '');
    assert.ok(
      gap >= (pauses[index] ?? 0),
      `write ${index + 1} came ${gap} ms after the previous one`,
    );
  });
});
