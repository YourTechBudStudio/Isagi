import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  fluidcastFailedScreen,
  initialLifecycle,
  paneScreenAttention,
  paneScreenFor,
  retryDelayMs,
  stepLifecycle,
  type GuiLifecycle,
  type GuiLifecycleEvent,
  type GuiProjection,
} from './lifecycle.js';

const projection = (
  executionState: GuiProjection['executionState'],
  executionId: string | null = 'exec-1',
  fault: GuiProjection['fault'] = null,
): GuiProjection => ({ executionState, executionId, fault });

const run = (start: GuiLifecycle, ...events: readonly GuiLifecycleEvent[]) => {
  let state = start;
  const effects: string[] = [];
  for (const event of events) {
    const step = stepLifecycle(state, event, 0);
    state = step.state;
    effects.push(...step.effects.map((effect) => effect.type));
  }
  return { state, effects };
};

describe('initialLifecycle', () => {
  test('a live session is read straight away', () => {
    const step = initialLifecycle(projection('live'));
    assert.equal(step.state.phase, 'connecting');
    assert.deepEqual(step.effects, [{ type: 'connect' }]);
  });

  test('an inactive session is opened without relaunching a fault', () => {
    const step = initialLifecycle(projection('inactive', null));
    assert.equal(step.state.phase, 'starting');
    assert.deepEqual(step.effects, [{ type: 'open', relaunchFaulted: false }]);
  });

  test('a faulted session waits for Reconnect', () => {
    const step = initialLifecycle(
      projection('faulted', 'exec-1', { code: 'sdk_worker_exited', detail: 'exit 1' }),
    );
    assert.deepEqual(step.state, {
      phase: 'faulted',
      code: 'sdk_worker_exited',
      diagnostic: 'exit 1',
      executionId: 'exec-1',
    });
    assert.deepEqual(step.effects, []);
  });
});

describe('stepLifecycle', () => {
  test('starting → live on the first snapshot after open', () => {
    const { state, effects } = run(
      initialLifecycle(projection('inactive', null)).state,
      { type: 'openSucceeded', executionId: 'exec-2' },
      { type: 'snapshot' },
    );
    assert.deepEqual(state, { phase: 'live', executionId: 'exec-2' });
    assert.deepEqual(effects, ['connect', 'cancelRetry']);
  });

  test('live → drop → live retries the pure read with backoff', () => {
    const live: GuiLifecycle = { phase: 'live', executionId: 'exec-1' };
    const dropped = stepLifecycle(live, { type: 'streamEnded', end: { kind: 'transport' } }, 1_000);
    assert.deepEqual(dropped.state, {
      phase: 'reconnecting',
      attempt: 1,
      retryAt: 3_000,
      executionId: 'exec-1',
    });
    assert.deepEqual(dropped.effects, [{ type: 'scheduleRetry', delayMs: 2_000 }]);
    const { state, effects } = run(
      dropped.state,
      { type: 'retryDue' },
      { type: 'streamEnded', end: { kind: 'transport' } },
      { type: 'retryNow' },
      { type: 'snapshot' },
    );
    assert.deepEqual(state, { phase: 'live', executionId: 'exec-1' });
    // No open on the way: the agent kept running, only the stream dropped.
    assert.ok(!effects.includes('open'));
    assert.ok(!effects.includes('restartMarker'));
  });

  test('backoff doubles to 8s and stays there', () => {
    assert.deepEqual([1, 2, 3, 4, 9].map(retryDelayMs), [2_000, 4_000, 8_000, 8_000, 8_000]);
  });

  test('SessionFaulted → Reconnect relaunches the fault explicitly', () => {
    const live: GuiLifecycle = { phase: 'live', executionId: 'exec-1' };
    const faulted = run(live, {
      type: 'streamEnded',
      end: { kind: 'faulted', code: 'sdk_worker_exited', diagnostic: 'exit 1' },
    });
    assert.equal(faulted.state.phase, 'faulted');
    // A later transport end or retry tick never leaves the faulted screen on its own.
    const still = run(
      faulted.state,
      { type: 'streamEnded', end: { kind: 'transport' } },
      { type: 'retryDue' },
    );
    assert.equal(still.state.phase, 'faulted');
    const reconnect = stepLifecycle(still.state, { type: 'reconnect' }, 0);
    assert.equal(reconnect.state.phase, 'starting');
    assert.deepEqual(reconnect.effects, [{ type: 'open', relaunchFaulted: true }]);
  });

  test('the projection faulting while live shows the faulted screen', () => {
    const { state, effects } = run(
      { phase: 'live', executionId: 'exec-1' },
      {
        type: 'projection',
        projection: projection('faulted', 'exec-1', { code: 'c', detail: 'd' }),
      },
    );
    assert.equal(state.phase, 'faulted');
    assert.deepEqual(effects, ['disconnect', 'cancelRetry']);
  });

  test('a retry that finds the session gone relaunches and leaves the restart divider', () => {
    const { state, effects } = run(
      { phase: 'reconnecting', attempt: 2, retryAt: null, executionId: 'exec-1' },
      { type: 'streamEnded', end: { kind: 'not_live' } },
    );
    assert.deepEqual(state, { phase: 'starting', relaunching: true, executionId: 'exec-1' });
    assert.equal(paneScreenFor(state), 'relaunching');
    assert.deepEqual(effects, ['cancelRetry', 'disconnect', 'open']);
    const back = run(state, { type: 'openSucceeded', executionId: 'exec-2' }, { type: 'snapshot' });
    assert.equal(back.state.phase, 'live');
    assert.deepEqual(back.effects, ['connect', 'cancelRetry', 'restartMarker']);
  });

  test('a first open that never landed starts again without claiming a restart', () => {
    const { state, effects } = run(
      { phase: 'starting', relaunching: false, executionId: null },
      { type: 'openFailed', end: { kind: 'transport' } },
      { type: 'retryDue' },
      { type: 'streamEnded', end: { kind: 'not_live' } },
      { type: 'openSucceeded', executionId: 'exec-1' },
      { type: 'snapshot' },
    );
    assert.equal(state.phase, 'live');
    assert.ok(!effects.includes('restartMarker'));
  });

  test('a new execution seen while reconnecting is a relaunch by the runtime', () => {
    const { state, effects } = run(
      { phase: 'reconnecting', attempt: 1, retryAt: 10, executionId: 'exec-1' },
      { type: 'projection', projection: projection('live', 'exec-2') },
    );
    assert.deepEqual(state, { phase: 'starting', relaunching: true, executionId: 'exec-2' });
    assert.deepEqual(effects, ['cancelRetry', 'connect']);
  });

  test('a faulted pane picks up a session reconnected elsewhere', () => {
    const { state } = run(
      { phase: 'faulted', code: 'c', diagnostic: '', executionId: 'exec-1' },
      { type: 'projection', projection: projection('live', 'exec-2') },
    );
    assert.equal(state.phase, 'connecting');
  });

  test('an open the runtime refuses shows the start failure', () => {
    const { state } = run(
      { phase: 'starting', relaunching: false, executionId: null },
      { type: 'openFailed', end: { kind: 'not_live' } },
    );
    assert.equal(state.phase === 'faulted' && state.code, 'gui_session_start_failed');
  });

  test('an unreachable runtime during open retries behind the reconnecting screen', () => {
    const { state } = run(
      { phase: 'starting', relaunching: false, executionId: null },
      { type: 'openFailed', end: { kind: 'transport' } },
    );
    assert.equal(state.phase, 'reconnecting');
  });

  test('reset stays in resetting until confirmed, then clears and connects without a restart marker', () => {
    const { state, effects } = run(
      { phase: 'live', executionId: 'exec-1' },
      { type: 'reset' },
      { type: 'streamEnded', end: { kind: 'transport' } },
      { type: 'projection', projection: projection('inactive', null) },
      { type: 'resetSucceeded', executionId: 'exec-2' },
      { type: 'snapshot' },
    );
    assert.deepEqual(state, { phase: 'live', executionId: 'exec-2' });
    assert.deepEqual(effects, [
      'cancelRetry',
      'reset',
      'clearForReset',
      'disconnect',
      'connect',
      'cancelRetry',
    ]);
    assert.ok(!effects.includes('restartMarker'));
  });

  test('a refused reset returns to live without clearing; a post-reset start failure clears and faults', () => {
    const refused = run(
      { phase: 'live', executionId: 'exec-1' },
      { type: 'reset' },
      { type: 'resetFailed', failure: { kind: 'refused' } },
    );
    assert.deepEqual(refused.state, { phase: 'live', executionId: 'exec-1' });
    assert.ok(!refused.effects.includes('clearForReset'));

    const startFailed = run(
      { phase: 'live', executionId: 'exec-1' },
      { type: 'reset' },
      {
        type: 'resetFailed',
        failure: { kind: 'start_failed', code: 'gui_session_start_failed', diagnostic: 'boom' },
      },
    );
    assert.deepEqual(startFailed.state, {
      phase: 'faulted',
      code: 'gui_session_start_failed',
      diagnostic: 'boom',
      executionId: null,
    });
    assert.ok(startFailed.effects.includes('clearForReset'));
  });
});

describe('pane screens', () => {
  test('each phase maps to its screen and header attention', () => {
    assert.equal(paneScreenFor({ phase: 'live', executionId: null }), null);
    assert.equal(
      paneScreenFor({ phase: 'resetting', intent: 'reset', executionId: 'exec-1' }),
      null,
    );
    assert.equal(paneScreenFor({ phase: 'connecting', executionId: null }), 'blank');
    assert.equal(paneScreenAttention('starting'), 'working');
    assert.equal(paneScreenAttention('relaunching'), 'working');
    assert.equal(paneScreenAttention('reconnecting'), 'waiting');
    assert.equal(paneScreenAttention('faulted'), 'error');
    assert.equal(paneScreenAttention('voice'), 'error');
  });

  test('fluidcast_failed shows the voice screen only when returning to the Chat UI', () => {
    assert.equal(fluidcastFailedScreen('gui'), 'voice');
    assert.equal(fluidcastFailedScreen('terminal'), 'terminal');
  });

  test('routes resume through resetting, suppresses streamEnded mid-switch, and transitions cleanly on success or failure', () => {
    const from = { generation: 1, fluidcastSessionId: null, processIncarnation: null };
    const started = stepLifecycle(
      { phase: 'live', executionId: 'exec-1' },
      { type: 'resume', token: 'tok-1', from },
      100,
    );
    assert.deepEqual(started.state, {
      phase: 'resetting',
      intent: 'resume',
      executionId: 'exec-1',
    });
    assert.deepEqual(started.effects, [
      { type: 'cancelRetry' },
      { type: 'resume', token: 'tok-1', from, executionId: 'exec-1' },
    ]);

    // Stream ending mid-resume stays in resetting without flashing reconnecting
    const midEnd = stepLifecycle(
      started.state,
      { type: 'streamEnded', end: { kind: 'transport' } },
      200,
    );
    assert.deepEqual(midEnd.state, {
      phase: 'resetting',
      intent: 'resume',
      executionId: 'exec-1',
    });
    assert.deepEqual(midEnd.effects, []);

    // Success clears outbox/draft, disconnects old stream, and connects to new execution
    const ok = stepLifecycle(started.state, { type: 'resetSucceeded', executionId: 'exec-2' }, 300);
    assert.deepEqual(ok.state, { phase: 'starting', relaunching: false, executionId: 'exec-2' });
    assert.deepEqual(ok.effects, [
      { type: 'clearForReset' },
      { type: 'disconnect' },
      { type: 'connect' },
    ]);

    // Refusal returns to live cleanly
    const refused = stepLifecycle(
      started.state,
      { type: 'resetFailed', failure: { kind: 'refused' } },
      300,
    );
    assert.deepEqual(refused.state, { phase: 'live', executionId: 'exec-1' });

    // Start failure after teardown transitions honestly to faulted
    const faulted = stepLifecycle(
      started.state,
      {
        type: 'resetFailed',
        failure: { kind: 'start_failed', code: 'gui_session_start_failed', diagnostic: 'boom' },
      },
      300,
    );
    assert.deepEqual(faulted.state, {
      phase: 'faulted',
      code: 'gui_session_start_failed',
      diagnostic: 'boom',
      executionId: null,
    });
  });

  test('gui_stream_malformed does not bounce on the same live execution, auto-connects on a new one, and retries non-destructively', () => {
    const malformed: GuiLifecycle = {
      phase: 'faulted',
      code: 'gui_stream_malformed',
      diagnostic: 'Expected "subagent" | "workflow" | "shell"',
      executionId: 'exec-1',
    };
    const sameExec = stepLifecycle(
      malformed,
      { type: 'projection', projection: projection('live', 'exec-1') },
      100,
    );
    assert.deepEqual(sameExec.state, malformed);
    assert.deepEqual(sameExec.effects, []);

    const newExec = stepLifecycle(
      malformed,
      { type: 'projection', projection: projection('live', 'exec-2') },
      200,
    );
    assert.deepEqual(newExec.state, { phase: 'connecting', executionId: 'exec-2' });
    assert.deepEqual(newExec.effects, [{ type: 'connect' }]);

    const retry = stepLifecycle(malformed, { type: 'reconnect' }, 300);
    assert.deepEqual(retry.state, {
      phase: 'starting',
      relaunching: false,
      executionId: 'exec-1',
    });
    assert.deepEqual(retry.effects, [{ type: 'open', relaunchFaulted: true }]);
  });
});
