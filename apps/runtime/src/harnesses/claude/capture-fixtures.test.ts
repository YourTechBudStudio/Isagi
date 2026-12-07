import assert from 'node:assert/strict';
import test from 'node:test';

import { fixtureReports, linesThrough, replayTerminal } from '../capture-fixtures.js';
import { noCapture } from '../contract.js';
import type { IncarnationTurn } from '../observation/reduce.js';
import { claudeTerminalDriver } from './terminal/terminal.js';

const t = (clock: string) => `2026-11-29T21:${clock}Z`;
const replay = (scenario: string, options: { readonly live?: boolean } = {}) =>
  replayTerminal(claudeTerminalDriver, fixtureReports('claude', scenario), options);
const ended = (startedAt: string, endedAt: string): IncarnationTurn => ({
  startedAt: t(startedAt),
  end: { at: t(endedAt), outcome: 'ended' },
  interrupted: false,
});
const superseded = (startedAt: string, endedAt: string): IncarnationTurn => ({
  startedAt: t(startedAt),
  end: { at: t(endedAt), outcome: 'failed', reason: 'new_start_supersedes' },
  interrupted: true,
});
/** Admission's live state over the lines received up to a moment of the capture. */
const liveAt = (scenario: string, clock: string) => {
  const lines = linesThrough(fixtureReports('claude', scenario), t(clock));
  return replayTerminal(claudeTerminalDriver, lines).live;
};

test('ready at the first report; exit clear reports give nothing and no degradation', () => {
  const cold = replay('s1_cold');
  assert.equal(cold.state.readyAt, t('00:00.339'));
  assert.deepEqual(cold.state.turns, []);
  assert.deepEqual(cold.result.degraded, []);
  assert.equal(cold.state.attention, 'idle');
});

test('a normal turn ends on done, and done holds', () => {
  const normal = replay('s2_turn');
  assert.deepEqual(normal.state.turns, [ended('00:06.318', '00:07.087')]);
  assert.equal(normal.live.activity, 'idle');
  assert.deepEqual(normal.result.degraded, []);
});

for (const scenario of ['s3_esc', 's3_esc_stream']) {
  test(`${scenario}: Esc interrupts the turn ("Needs you"); the next prompt supersedes it`, () => {
    const turns = replay(scenario).state.turns;
    assert.equal(turns.length, 2);
    assert.equal(turns[0]?.interrupted, true);
    assert.equal(turns[0]?.end?.outcome, 'failed');
    assert.equal(turns[1]?.end?.outcome, 'ended');
    const atInterrupt = replayTerminal(
      claudeTerminalDriver,
      linesThrough(fixtureReports('claude', scenario), turns[1]?.startedAt ?? '').slice(0, -1),
    );
    assert.equal(atInterrupt.state.activity, 'interrupted');
    assert.equal(atInterrupt.state.attention, 'waiting');
  });
}

test('s3_esc_tool: Esc during a Bash tool interrupts; a stray working at /exit opens a turn the exit closes', () => {
  const live = replay('s3_esc_tool');
  assert.deepEqual(live.state.turns.slice(0, 2), [
    superseded('00:06.325', '00:20.629'),
    ended('00:20.629', '00:21.177'),
  ]);
  assert.equal(live.state.turns[2]?.end, null);
  const exited = replay('s3_esc_tool', { live: false });
  assert.deepEqual(exited.state.turns[2]?.end, {
    at: t('00:26.742'),
    outcome: 'failed',
    reason: 'session_died',
  });
});

test('s4_approve: permission blocks (busy for admission), approval continues the same turn to done', () => {
  assert.deepEqual(replay('s4_approve').state.turns, [ended('00:06.363', '00:09.763')]);
  assert.deepEqual(liveAt('s4_approve', '00:08.000'), { ready: true, activity: 'blocked' });
  const blocked = replayTerminal(
    claudeTerminalDriver,
    linesThrough(fixtureReports('claude', 's4_approve'), t('00:08.000')),
  );
  assert.equal(blocked.state.attention, 'waiting');
});

for (const scenario of ['s4_deny', 's4_deny_no']) {
  test(`${scenario}: a denied permission interrupts the open turn`, () => {
    const denied = replay(scenario);
    assert.equal(denied.state.turns.length, 1);
    assert.equal(denied.state.turns[0]?.interrupted, true);
    assert.equal(denied.state.turns[0]?.end, null);
    assert.equal(denied.state.attention, 'waiting');
  });
}

test('s4_amend: deny with feedback continues the same turn to done', () => {
  assert.deepEqual(replay('s4_amend').state.turns, [ended('00:06.357', '00:11.794')]);
});

test('s5_question: AskUserQuestion blocks as a question, then the turn ends', () => {
  const question = replay('s5_question');
  assert.deepEqual(question.state.turns, [ended('00:06.349', '00:09.662')]);
  assert.ok(
    question.result.observations.some(
      (observation) => observation._tag === 'Blocked' && observation.kind === 'question',
    ),
  );
});

test('s6_bg: a background shell keeps the main turn open until the follow-up done; children are ignored', () => {
  const background = replay('s6_bg');
  assert.deepEqual(background.state.turns, [
    ended('00:06.355', '00:29.530'),
    ended('00:56.584', '01:00.656'),
  ]);
  // While the shell runs the main agent reports working, so admission refuses agent_busy.
  assert.deepEqual(liveAt('s6_bg', '00:20.000'), { ready: true, activity: 'working' });
  // A child's own reports never become the latest report.
  assert.deepEqual(liveAt('s6_bg', '00:07.900'), { ready: true, activity: 'working' });
  assert.deepEqual(background.result.degraded, []);
});

test('s7_clear: /clear after done reports idle, which opens no turn', () => {
  const cleared = replay('s7_clear');
  assert.deepEqual(cleared.state.turns, [ended('00:06.341', '00:07.232')]);
  assert.equal(cleared.state.activity, 'idle');
  assert.equal(cleared.state.synced, true);
});

test('s7_ctrlc: Ctrl+C twice sends two clear reports, which give nothing', () => {
  const interrupted = replay('s7_ctrlc');
  assert.deepEqual(interrupted.state.turns, [ended('00:06.356', '00:07.553')]);
  assert.deepEqual(interrupted.result.degraded, []);
});

test('s8_monitor: a monitor keeps the turn open; the /exit confirmation is a kindless blocked', () => {
  const monitor = replay('s8_monitor');
  assert.equal(monitor.state.turns.length, 1);
  assert.equal(monitor.state.turns[0]?.end, null);
  assert.deepEqual(liveAt('s8_monitor', '00:30.000'), { ready: true, activity: 'working' });
  assert.deepEqual(liveAt('s8_monitor', '01:25.000'), { ready: true, activity: 'blocked' });
  const dialog = monitor.result.observations.find((observation) => observation._tag === 'Blocked');
  assert.deepEqual(dialog, { _tag: 'Blocked', at: t('01:24.384'), kind: 'question' });
  assert.deepEqual(monitor.result.degraded, []);
});

test('s9_monitor_quiet: a monitor that ends by itself ends the turn with the follow-up done', () => {
  assert.deepEqual(replay('s9_monitor_quiet').state.turns, [ended('00:06.399', '00:45.462')]);
});

test('every Claude fixture replays with no degradation and no capture', () => {
  for (const scenario of [
    's1_cold',
    's2_turn',
    's3_esc',
    's3_esc_stream',
    's3_esc_tool',
    's4_amend',
    's4_approve',
    's4_deny',
    's4_deny_no',
    's5_question',
    's6_bg',
    's7_clear',
    's7_ctrlc',
    's8_monitor',
    's9_monitor_quiet',
  ]) {
    const result = replayTerminal(claudeTerminalDriver, fixtureReports('claude', scenario), {
      capture: noCapture,
    });
    assert.deepEqual(result.result.degraded, [], scenario);
  }
});
