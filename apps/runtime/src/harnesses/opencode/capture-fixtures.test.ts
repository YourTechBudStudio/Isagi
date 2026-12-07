/**
 * Replays the captured OpenCode scenarios (fixtures/README.md) through the production driver, the shared reducer and
 * admission's `liveStateFromObservations`: every row of program design §4.7's behavior table. `two-jobs` is a
 * synthetic ledger over a captured run and says so.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Effect } from 'effect';

import {
  fixtureReports,
  fixturesDirectory,
  installFixtureLedger,
  installLedgerFile,
  linesThrough,
  replayTerminal,
  temporarySessionFolder,
} from '../capture-fixtures.js';
import type { SessionFolder } from '../ledger.js';
import { makeOpenCodeTerminalDriver } from './terminal/terminal.js';

const driver = makeOpenCodeTerminalDriver({
  checkAgent: () => Effect.succeed({ _tag: 'Usable' }),
  sessionModel: () => Effect.succeed(null),
});
const session = { id: 1, harness: 'opencode' as const, cwd: '/capture' };
const settled = '2100-01-01T00:00:00.000Z';

/** Installs the scenario's ledger records recorded at or before `cut` (all of them without a cut). */
function installLedgerThrough(folder: SessionFolder, scenario: string, cut: number) {
  const records = readFileSync(
    join(fixturesDirectory('opencode'), `${scenario}.harness.jsonl`),
    'utf8',
  )
    .split('\n')
    .filter(
      (line) =>
        line.trim() &&
        Date.parse((JSON.parse(line) as { readonly recordedAt: string }).recordedAt) <= cut,
    );
  const directory = mkdtempSync(join(tmpdir(), 'isagi-opencode-ledger-'));
  try {
    const path = join(directory, `${scenario}.harness.jsonl`);
    writeFileSync(path, records.map((line) => `${line}\n`).join(''));
    installLedgerFile(folder, path);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/**
 * The scenario as observed at `cut`: the lines and ledger records up to it, read by a live capture at `cut`. With no
 * cut, the whole capture read long after it ended (`live` selects whether the process is still running).
 */
function replay(
  scenario: string,
  options: { readonly cut?: string; readonly live?: boolean } = {},
) {
  const { folder, cleanup } = temporarySessionFolder();
  try {
    installLedgerThrough(
      folder,
      scenario,
      options.cut === undefined ? Number.POSITIVE_INFINITY : Date.parse(options.cut),
    );
    const all = fixtureReports('opencode', scenario);
    const lines = options.cut === undefined ? all : linesThrough(all, options.cut);
    return replayTerminal(driver, lines, {
      session,
      folder,
      live: options.live ?? true,
      capture: { pendingLoss: 0, capturedAt: options.cut ?? settled },
    });
  } finally {
    cleanup();
  }
}

const turnsOf = (scenario: string, live = true) =>
  replay(scenario, { live }).state.turns.map((turn) => ({
    startedAt: turn.startedAt,
    end: turn.end,
    interrupted: turn.interrupted,
  }));
const d = (clock: string) => `2026-12-03T${clock}Z`;
const n = (clock: string) => `2026-11-30T${clock}Z`;

test('plain turn: done at the idle, ended, then idle', () => {
  const result = replay('plain');
  assert.deepEqual(turnsOf('plain'), [
    {
      startedAt: n('23:06:33.153'),
      end: { at: n('23:06:33.752'), outcome: 'ended' },
      interrupted: false,
    },
  ]);
  assert.equal(result.state.attention, 'idle');
  assert.deepEqual(result.live, { ready: true, activity: 'idle' });
  assert.deepEqual(result.result.degraded, []);
});

test('permission approved: waiting while blocked, then ended', () => {
  const whileBlocked = replay('permission-approve', { cut: d('19:53:11.000') });
  assert.equal(whileBlocked.state.attention, 'waiting');
  assert.deepEqual(whileBlocked.live, { ready: true, activity: 'blocked' });
  assert.deepEqual(
    turnsOf('permission-approve').map((turn) => turn.end?.outcome),
    ['ended'],
  );
  assert.equal(replay('permission-approve').state.attention, 'idle');
});

test('permission rejected, question dismissed and Esc: interrupted, needs you, and free to prompt', () => {
  for (const scenario of ['permission-reject', 'question-cancel', 'esc']) {
    const result = replay(scenario);
    assert.equal(result.state.turns.length, 1, scenario);
    assert.equal(result.state.turns[0]?.end, null, scenario);
    assert.equal(result.state.turns[0]?.interrupted, true, scenario);
    assert.equal(result.state.attention, 'waiting', scenario);
    assert.deepEqual(result.live, { ready: true, activity: 'idle' }, scenario);
  }
});

test('question answered: ended, idle', () => {
  assert.deepEqual(
    turnsOf('question-answer').map((turn) => turn.end?.outcome),
    ['ended'],
  );
  assert.equal(replay('question-answer').state.attention, 'idle');
});

test('provider error: every turn failed with harness_error, attention error', () => {
  const result = replay('provider-error');
  assert.equal(result.state.turns.length, 7);
  for (const turn of result.state.turns) {
    assert.deepEqual(
      turn.end && {
        outcome: turn.end.outcome,
        reason: 'reason' in turn.end ? turn.end.reason : null,
      },
      {
        outcome: 'failed',
        reason: 'harness_error',
      },
    );
  }
  assert.equal(result.state.attention, 'error');
});

test('subagent: the child is excluded; one ended turn while the root stays working', () => {
  const result = replay('subagent');
  assert.deepEqual(turnsOf('subagent'), [
    {
      startedAt: d('19:53:48.531'),
      end: { at: d('19:53:48.726'), outcome: 'ended' },
      interrupted: false,
    },
  ]);
  assert.deepEqual(result.result.degraded, []);
});

test('/undo committed by the next prompt: an 18 ms ambiguous turn with a degradation (R-9)', () => {
  const result = replay('undo-commit');
  assert.deepEqual(
    result.state.turns.map((turn) => turn.end?.outcome),
    ['ended', 'ended', 'ambiguous', 'ended', 'ended'],
  );
  assert.deepEqual(result.state.turns[2]?.end, { at: n('22:59:32.323'), outcome: 'ambiguous' });
  assert.deepEqual(
    result.result.degraded.map((entry) => [entry.code, entry.source]),
    [['native_source_unreadable', 'opencode plugin ledger']],
  );
});

test('background shell: one turn from the prompt through the wake-up; busy while the job runs', () => {
  assert.deepEqual(turnsOf('background-shell'), [
    {
      startedAt: d('19:54:40.827'),
      end: { at: d('19:54:44.139'), outcome: 'ended' },
      interrupted: false,
    },
  ]);
  for (const cut of ['19:54:41.100', '19:54:42.500', '19:54:44.100', '19:54:44.130']) {
    const held = replay('background-shell', { cut: d(cut) });
    assert.deepEqual(held.live, { ready: true, activity: 'working' }, cut);
    assert.equal(held.state.attention, 'working', cut);
    assert.equal(held.state.turns[0]?.end, null, cut);
  }
  assert.deepEqual(replay('background-shell', { cut: d('19:54:44.200') }).live, {
    ready: true,
    activity: 'idle',
  });
});

test('prompt during a job: the typed prompt continues the held turn, busy until the final wake-up', () => {
  assert.deepEqual(turnsOf('prompt-during-job'), [
    {
      startedAt: d('17:17:40.918'),
      end: { at: d('17:17:51.197'), outcome: 'ended' },
      interrupted: false,
    },
  ]);
  // Before the typed prompt's working (41.935) and after its idle: admission refuses as busy throughout.
  for (const cut of ['17:17:41.200', '17:17:41.900', '17:17:45.000', '17:17:51.180']) {
    assert.deepEqual(
      replay('prompt-during-job', { cut: d(cut) }).live,
      { ready: true, activity: 'working' },
      cut,
    );
  }
  assert.deepEqual(replay('prompt-during-job', { cut: d('17:17:51.300') }).live, {
    ready: true,
    activity: 'idle',
  });
});

test('job cancelled: one turn ending at the wake-up (whole ledger installed by installFixtureLedger)', () => {
  const { folder, cleanup } = temporarySessionFolder();
  try {
    installFixtureLedger(folder, 'opencode', 'job-cancelled');
    const whole = replayTerminal(driver, fixtureReports('opencode', 'job-cancelled'), {
      session,
      folder,
      capture: { pendingLoss: 0, capturedAt: settled },
    });
    assert.deepEqual(whole.state.turns, replay('job-cancelled').state.turns);
  } finally {
    cleanup();
  }
  assert.deepEqual(turnsOf('job-cancelled'), [
    {
      startedAt: d('17:20:14.541'),
      end: { at: d('17:20:16.464'), outcome: 'ended' },
      interrupted: false,
    },
  ]);
});

test('session deleted during a job: the broken wake-up has no outcome, so the turn ends ambiguous after the grace', () => {
  const pending = replay('session-deleted', { cut: d('17:24:13.700') });
  assert.equal(pending.state.turns[0]?.end, null);
  assert.equal(pending.result.recheckAt, d('17:24:13.786'));
  assert.deepEqual(pending.live, { ready: true, activity: 'working' });
  const decided = replay('session-deleted', { cut: d('17:24:13.800') });
  assert.deepEqual(
    decided.state.turns.map((turn) => turn.end),
    [{ at: d('17:24:12.786'), outcome: 'ambiguous' }],
  );
  assert.deepEqual(
    decided.result.degraded.map((entry) => entry.code),
    ['native_source_unreadable'],
  );
  assert.deepEqual(decided.live, { ready: true, activity: 'idle' });
});

test('two jobs (SYNTHETIC second job, no wake-up of its own): withheld until it ends, released a grace later', () => {
  for (const cut of ['17:17:51.300', '17:17:52.400', '17:17:53.400']) {
    const held = replay('two-jobs', { cut: d(cut) });
    assert.equal(held.state.turns[0]?.end, null, cut);
    assert.deepEqual(held.live, { ready: true, activity: 'working' }, cut);
  }
  assert.equal(replay('two-jobs', { cut: d('17:17:53.400') }).result.recheckAt, d('17:17:53.500'));
  const released = replay('two-jobs', { cut: d('17:17:53.500') });
  assert.deepEqual(
    released.state.turns.map((turn) => turn.end),
    [{ at: d('17:17:51.197'), outcome: 'ended' }],
  );
  assert.deepEqual(released.live, { ready: true, activity: 'idle' });
});

test('Ctrl+C mid-turn: the turn stays open while live and ends session_died when the process is gone', () => {
  assert.deepEqual(
    turnsOf('ctrlc-midturn').map((turn) => turn.end),
    [null],
  );
  assert.deepEqual(
    turnsOf('ctrlc-midturn', false).map((turn) => turn.end),
    [{ at: n('23:16:31.615'), outcome: 'failed', reason: 'session_died' }],
  );
});

test('a held turn whose process dies ends session_died', () => {
  const { folder, cleanup } = temporarySessionFolder();
  try {
    installLedgerThrough(folder, 'background-shell', Date.parse(d('19:54:42.000')));
    const lines = linesThrough(fixtureReports('opencode', 'background-shell'), d('19:54:42.000'));
    const dead = replayTerminal(driver, lines, { session, folder, live: false });
    assert.deepEqual(
      dead.state.turns.map((turn) => turn.end),
      [{ at: d('19:54:40.827'), outcome: 'failed', reason: 'session_died' }],
    );
  } finally {
    cleanup();
  }
});

test('startup: no turn, ready a quiet 3 s after the first idle', () => {
  for (const scenario of ['cold-start', 'resume-start']) {
    const result = replayTerminal(driver, fixtureReports('opencode', scenario), {
      session,
      capture: { pendingLoss: 0, capturedAt: settled },
    });
    assert.deepEqual(result.state.turns, [], scenario);
    assert.equal(result.live.ready, true, scenario);
  }
});
