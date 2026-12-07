import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Effect } from 'effect';

import {
  appendHookRecord,
  fixtureReports,
  fixturesDirectory,
  replayTerminal,
  temporarySessionFolder,
} from '../capture-fixtures.js';
import type { RecordedReport } from '../contract.js';
import { sessionFolder } from '../ledger.js';
import { nativeValue } from '../native-ref.js';
import { reduceIncarnation } from '../observation/reduce.js';
import { codexIdentityTracker } from './identity.js';
import { codexPreReadyInterrupt } from './interrupts.js';
import { codexTerminalDriver } from './terminal/terminal.js';

const session = { id: 1, harness: 'codex' as const, cwd: '/capture' };
const replay = (scenario: string) =>
  replayTerminal(codexTerminalDriver, fixtureReports('codex', scenario), { session });

test('cold start: the startup blip opens no turn before Ready', () => {
  for (const scenario of ['cold1', 'cold2', 'cold3', 'cold4', 'cold5', 'cold_nomcp']) {
    const cold = replay(scenario);
    assert.deepEqual(cold.state.turns, [], scenario);
    assert.notEqual(cold.state.readyAt, null, scenario);
    assert.equal(cold.state.attention, 'idle', scenario);
  }
});

test('turn1: a normal turn after readiness ends on done; done holds until the next keypress idle', () => {
  const normal = replay('turn1');
  assert.deepEqual(normal.state.turns, [
    {
      startedAt: '2026-11-29T21:03:12.287Z',
      end: { at: '2026-11-29T21:03:14.544Z', outcome: 'ended' },
      interrupted: false,
    },
  ]);
  assert.equal(normal.state.readyAt, '2026-11-29T21:03:06.250Z');
});

test('approve1: blocked, then working continues the same turn to done', () => {
  const approved = replay('approve1');
  assert.equal(approved.state.turns.length, 1);
  assert.equal(approved.state.turns[0]?.end?.outcome, 'ended');
});

for (const scenario of ['esc1', 'deny_esc', 'deny_nav', 'explore_dialog']) {
  test(`${scenario}: Esc or a dismissed dialog interrupts the turn, which stays open`, () => {
    const interrupted = replay(scenario);
    assert.equal(interrupted.state.turns.length, 1, scenario);
    assert.equal(interrupted.state.turns[0]?.interrupted, true);
    assert.equal(interrupted.state.turns[0]?.end, null);
    assert.equal(interrupted.state.attention, 'waiting');
    assert.deepEqual(interrupted.result.degraded, []);
  });
}

const at = (ms: number) => new Date(Date.UTC(2026, 10, 29, 21, 0, 0) + ms).toISOString();
const report = (ms: number, state: string): RecordedReport => ({
  receivedAt: at(ms),
  line: { _tag: 'Report', payload: `state=${state}:app=codex` },
});

test('pre-readiness interrupt: an attributed turn_aborted with no tracked turn is a sticky Interrupted', () => {
  // A manual prompt before readiness: working is ineligible, then the abort and its idle.
  const lines = [report(0, 'idle'), report(300, 'working'), report(600, 'idle')];
  const rollout = [
    {
      seq: 1,
      recordedAt: at(590),
      entry: {
        type: 'event_msg',
        timestamp: at(590),
        payload: { type: 'turn_aborted', turn_id: 't1' },
      },
    },
  ];
  const sessionStarts = [{ incarnation: 'pty:1' as const, recordedAt: at(-100) }];
  const observations = codexPreReadyInterrupt({
    rollout,
    sessionStarts,
    incarnation: 'pty:1',
    lines,
    trackedTurn: false,
  });
  assert.deepEqual(observations, [
    { _tag: 'Interrupted', at: at(300) },
    { _tag: 'Interrupted', at: at(600) },
  ]);
  // Another incarnation's abort, or a tracked turn, gives nothing.
  assert.deepEqual(
    codexPreReadyInterrupt({
      rollout,
      sessionStarts,
      incarnation: 'pty:2',
      lines,
      trackedTurn: false,
    }),
    [],
  );
  assert.deepEqual(
    codexPreReadyInterrupt({
      rollout,
      sessionStarts,
      incarnation: 'pty:1',
      lines,
      trackedTurn: true,
    }),
    [],
  );
  // No program-status line, nothing to place it at.
  assert.deepEqual(
    codexPreReadyInterrupt({
      rollout,
      sessionStarts,
      incarnation: 'pty:1',
      lines: [],
      trackedTurn: false,
    }),
    [],
  );
});

test('observe reads the SessionStart ledger and the rollout and emits the pre-readiness interrupt', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'isagi-codex-observe-'));
  try {
    const folder = sessionFolder(directory);
    const rolloutPath = join(directory, 'rollout-thread-1.jsonl');
    appendFileSync(
      rolloutPath,
      `${JSON.stringify({ timestamp: at(590), type: 'event_msg', payload: { type: 'turn_aborted', turn_id: 't1', reason: 'interrupted' } })}\n`,
    );
    // Synthetic: the captured profile ran without Isagi's hooks, so no SessionStart record exists.
    appendFileSync(
      join(directory, `${Buffer.from('thread-1').toString('hex')}.harness.jsonl`),
      `${JSON.stringify({
        schemaVersion: 1,
        recordedAt: at(-100),
        agentSessionId: 1,
        harnessSessionId: 'thread-1',
        ptyProcessId: 1,
        sdkExecutionId: null,
        harness: 'codex',
        nativeEvent: 'SessionStart',
        event: { source: 'startup', transcript_path: rolloutPath },
      })}\n`,
    );
    const lines = [report(0, 'idle'), report(300, 'working'), report(600, 'idle')];
    const replayed = replayTerminal(codexTerminalDriver, lines, { session, folder });
    assert.equal(replayed.state.turns.length, 0);
    assert.equal(replayed.state.activity, 'interrupted');
    assert.equal(replayed.state.attention, 'waiting');
    // Without the rollout record the same lines end idle.
    assert.equal(
      reduceIncarnation(
        replayed.result.observations.filter((observation) => observation._tag !== 'Interrupted'),
        true,
      ).activity,
      'idle',
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('hooked_first_turn: the SessionStart Codex runs inside the first turn confirms the thread for that turn', async () => {
  // Observed live through Isagi's runtime (Codex 0.172.0): the rollout is created at the first prompt and the hook
  // runs inside that turn, after its `task_started`.
  const { folder, cleanup } = temporarySessionFolder();
  try {
    const fixtures = fixturesDirectory('codex');
    const rolloutPath = join(folder.directory, 'rollout-hooked_first_turn.jsonl');
    writeFileSync(rolloutPath, readFileSync(join(fixtures, 'hooked_first_turn.rollout.jsonl')));
    const hook = JSON.parse(
      readFileSync(join(fixtures, 'hooked_first_turn.hooks.jsonl'), 'utf8').replace(
        '<ROLLOUT>',
        rolloutPath.replaceAll('\\', '\\\\'),
      ),
    ) as { recordedAt: string; harnessSessionId: string; event: unknown };
    appendHookRecord(folder, { ...hook, harness: 'codex', nativeEvent: 'SessionStart' });
    const tracker = codexIdentityTracker(session, folder);
    await Effect.runPromise(tracker.poll);
    const identity = tracker.read({ legacySeed: null, sdk: [] });
    assert.equal(identity.latest && nativeValue(identity.latest.native), hook.harnessSessionId);
    assert.equal(identity.latest?.at, hook.recordedAt);
    assert.equal(identity.current, true);
    // The turn belongs to that conversation, so its reply is read from this thread and a restart resumes it.
    const done = fixtureReports('codex', 'hooked_first_turn').at(-1)!;
    assert.deepEqual(done.line, { _tag: 'Report', payload: 'state=done:app=codex' });
    assert.ok(identity.conversationSince !== null && done.receivedAt >= identity.conversationSince);
    assert.equal(
      identity.conversationAt(done.receivedAt) &&
        nativeValue(identity.conversationAt(done.receivedAt)!),
      hook.harnessSessionId,
    );
  } finally {
    cleanup();
  }
});
