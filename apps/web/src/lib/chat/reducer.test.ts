import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { LiveSdkObservationWire } from '@isagi/shared/contracts';

import {
  chatReducer,
  foldObservation,
  initialChatState,
  mainStreamingText,
  recordedPromptIds,
  type ChatState,
} from './reducer.js';
import { prompt, snapshot, text, toolCall, toolResult } from './test-support.js';

const fold = (...observations: readonly LiveSdkObservationWire[]): ChatState =>
  observations.reduce(foldObservation, initialChatState);

describe('foldObservation', () => {
  test('ignores events before the first snapshot', () => {
    const state = fold(
      { _tag: 'Settled' },
      { _tag: 'TextDelta', parentToolUseId: null, delta: 'x' },
    );
    assert.equal(state, initialChatState);
  });

  test('a snapshot hydrates the whole session atomically', () => {
    const state = fold(snapshot({ busy: true, history: [prompt('hi', 'p1')] }));
    assert.equal(state.session?.busy, true);
    assert.equal(state.session?.history.length, 1);
    assert.equal(state.revision, 1);
  });

  test('entries mark the session busy and track thinking like the runtime', () => {
    const state = fold(snapshot(), {
      _tag: 'Entry',
      entry: { _tag: 'thinking', parentToolUseId: null, summary: '', startedAt: 5 },
    });
    assert.equal(state.session?.busy, true);
    assert.equal(state.session?.thinkingStartedAt, 5);
    const replied = foldObservation(state, { _tag: 'Entry', entry: text('done') });
    assert.equal(replied.session?.thinkingStartedAt, null);
  });

  test('a sub-agent thinking entry leaves the main thinking line alone', () => {
    const state = fold(snapshot(), {
      _tag: 'Entry',
      entry: { _tag: 'thinking', parentToolUseId: 'task-1', summary: '', startedAt: 5 },
    });
    assert.equal(state.session?.thinkingStartedAt, null);
  });

  test('streams text per parent and drops it when the finalized text lands', () => {
    const state = fold(
      snapshot(),
      { _tag: 'TextDelta', parentToolUseId: null, delta: 'Hel' },
      { _tag: 'TextDelta', parentToolUseId: null, delta: 'lo' },
      { _tag: 'TextDelta', parentToolUseId: 'task-1', delta: 'sub' },
    );
    assert.equal(mainStreamingText(state), 'Hello');
    assert.equal(state.streaming['task-1'], 'sub');
    const finalized = foldObservation(state, { _tag: 'Entry', entry: text('Hello') });
    assert.equal(mainStreamingText(finalized), null);
    // The sub-agent's stream is kept for the sidebar.
    assert.equal(finalized.streaming['task-1'], 'sub');
  });

  test('settle ends the turn and clears every stream', () => {
    const state = fold(
      snapshot({ busy: true }),
      { _tag: 'TextDelta', parentToolUseId: null, delta: 'partial' },
      { _tag: 'ToolOutputDelta', toolUseId: 't1', stream: 'stdout', delta: 'line' },
      { _tag: 'Settled' },
    );
    assert.equal(state.session?.busy, false);
    assert.deepEqual(state.streaming, {});
    assert.deepEqual(state.toolOutput, {});
  });

  test('live tool output is dropped once the result arrives', () => {
    const state = fold(
      snapshot(),
      { _tag: 'Entry', entry: toolCall('t1') },
      { _tag: 'ToolOutputDelta', toolUseId: 't1', stream: 'stdout', delta: 'a' },
      { _tag: 'ToolOutputDelta', toolUseId: 't1', stream: 'stdout', delta: 'b' },
    );
    assert.equal(state.toolOutput.t1, 'ab');
    assert.equal(
      foldObservation(state, { _tag: 'Entry', entry: toolResult('t1') }).toolOutput.t1,
      undefined,
    );
  });

  test('a top-level turn end records the outcome and the reset time', () => {
    const state = fold(snapshot(), {
      _tag: 'Entry',
      entry: { _tag: 'turnEnd', parentToolUseId: null, outcome: 'usage_limit', resetsAt: 99 },
    });
    assert.equal(state.session?.lastOutcome, 'usage_limit');
    assert.equal(state.session?.usageLimitResetsAt, 99);
  });

  test('settings and capabilities change together, and capabilities are optional', () => {
    const base = fold(snapshot());
    const settings = { ...base.session!.settings, model: 'sonnet' };
    const state = foldObservation(base, { _tag: 'SettingsChanged', settings });
    assert.equal(state.session?.settings.model, 'sonnet');
    assert.equal(state.session?.capabilities, base.session?.capabilities);
  });

  test('interaction requests and resolutions match on request id, with a note', () => {
    const interaction = {
      kind: 'approval',
      requestId: 'r1',
      title: 'Run it?',
    } as never;
    const requested = fold(snapshot(), { _tag: 'InteractionRequested', interaction });
    assert.equal(requested.session?.activeInteraction, interaction);
    const other = foldObservation(requested, {
      _tag: 'InteractionResolved',
      requestId: 'r2',
      kind: 'approval',
      outcome: 'approved',
    });
    assert.equal(other.session?.activeInteraction, interaction);
    const resolved = foldObservation(other, {
      _tag: 'InteractionResolved',
      requestId: 'r1',
      kind: 'approval',
      outcome: 'approved',
    });
    assert.equal(resolved.session?.activeInteraction, null);
    assert.equal(resolved.extras.filter((item) => item.extra.kind === 'resolved').length, 2);
  });

  test('a new native session drops the plan approved for the old one', () => {
    const plan = {
      title: 'P',
      markdown: '# P',
      version: 1,
      nativeSessionId: 'native-1',
      buildMode: 'default',
      approvedAt: 1,
    } as never;
    const state = fold(snapshot({ approvedPlan: plan }), {
      _tag: 'SessionStarted',
      sessionId: 'native-1',
    });
    assert.equal(state.session?.approvedPlan, plan);
    assert.equal(
      foldObservation(state, { _tag: 'SessionStarted', sessionId: 'native-2' }).session
        ?.approvedPlan,
      null,
    );
  });

  test('notices anchor where they arrived and survive a reconnect snapshot', () => {
    const state = fold(
      snapshot({ history: [prompt('a')] }),
      { _tag: 'Notice', tone: 'warn', code: 'approval_mode_refused', text: 'Refused', at: 1 },
      { _tag: 'Entry', entry: text('b') },
    );
    assert.equal(state.extras[0]?.anchor, 1);
    // A fresh snapshot with a shorter history clamps the anchor instead of dropping the notice.
    const rehydrated = foldObservation(state, snapshot({ history: [] }));
    assert.equal(rehydrated.extras.length, 1);
    assert.equal(rehydrated.extras[0]?.anchor, 0);
  });

  test('a fault ends the turn but keeps the transcript', () => {
    const state = fold(snapshot({ busy: true, history: [prompt('a')] }), {
      _tag: 'SessionFaulted',
      code: 'sdk_worker_exited',
      diagnostic: 'exit 1',
    });
    assert.equal(state.session?.busy, false);
    assert.equal(state.session?.history.length, 1);
  });
});

describe('chatReducer', () => {
  test('local cards get distinct ids and never reach the session', () => {
    const base = fold(snapshot());
    const state = chatReducer(chatReducer(base, { type: 'localCard', card: 'usage', at: 1 }), {
      type: 'localCard',
      card: 'context',
      at: 2,
    });
    assert.deepEqual(
      state.extras.map((item) => [item.extra.kind, item.extra.id]),
      [
        ['usage', 'local-1'],
        ['context', 'local-2'],
      ],
    );
    assert.equal(state.session, base.session);
  });
});

test('recordedPromptIds lists the client ids the runtime recorded', () => {
  const state = fold(snapshot({ history: [prompt('a', 'gui-1'), prompt('b'), text('c')] }));
  assert.deepEqual([...recordedPromptIds(state.session)], ['gui-1']);
});

test('SessionFaulted settles the session as the runtime does: idle, no background tasks', () => {
  const state = foldObservation(
    foldObservation(initialChatState, snapshot({ busy: true, backgroundTasks: 2 })),
    { _tag: 'SessionFaulted', code: 'sdk_crashed', diagnostic: '' },
  );
  assert.equal(state.session?.busy, false);
  assert.equal(state.session?.backgroundTasks, 0);
});
