import assert from 'node:assert/strict';
import test from 'node:test';

import { Deferred, Effect } from 'effect';

import {
  PI_SUBAGENT_ASYNC_PREFIX,
  PI_SUBAGENT_ASYNC_WIDGET_KEY,
  PI_SUBAGENTS_SETTLE_GRACE_MS,
} from './subagents.js';
import { createInitialPiTurnState, stepPiTurn, type PiInterruptDecision } from './turn.js';

test('Fresh SessionStarted is emitted on started/queued or agent_start, never on disposition handled', () => {
  let state = createInitialPiTurnState({ sessionId: 'pi-sess-1', isResume: false });

  // Inline slash command (`handled`) on Fresh must NOT emit SessionStarted, and settles immediately
  const handled = stepPiTurn(state, {
    _tag: 'PromptAccepted',
    cmdId: 'c1',
    disposition: 'handled',
    nowMs: 100,
  });
  state = handled.state;
  assert.equal(
    handled.events.some((e) => e._tag === 'SessionStarted'),
    false,
  );
  assert.deepEqual(
    handled.events.map((e) => e._tag),
    ['Consumed', 'Settled'],
  );

  // Real prompt (`started`) emits SessionStarted once
  const started = stepPiTurn(state, {
    _tag: 'PromptAccepted',
    cmdId: 'c2',
    disposition: 'started',
    nowMs: 200,
  });
  state = started.state;
  assert.deepEqual(
    started.events.map((e) => e._tag),
    ['SessionStarted', 'Consumed'],
  );
  assert.equal(state.sessionStartedEmitted, true);

  // Subsequent agent_start does NOT duplicate SessionStarted
  const agentStart = stepPiTurn(state, {
    _tag: 'RpcEvent',
    event: { type: 'agent_start' },
    nowMs: 210,
  });
  assert.equal(
    agentStart.events.some((e) => e._tag === 'SessionStarted'),
    false,
  );
});

test('empty system messages, idle custom messages, compaction/retry status, and finalSettledEmitted guard', () => {
  let state = createInitialPiTurnState({
    sessionId: 's1',
    isResume: true,
    activeModelContextWindow: 100000,
  });

  state = stepPiTurn(state, {
    _tag: 'RpcEvent',
    event: { type: 'agent_start' },
    nowMs: 100,
  }).state;

  // Empty system message ignored
  const sys = stepPiTurn(state, {
    _tag: 'RpcEvent',
    event: { type: 'message_end', message: { role: 'system', content: '' } },
    nowMs: 110,
  });
  assert.equal(sys.events.length, 0);

  // Idle custom notify ignored
  const inc = stepPiTurn(sys.state, {
    _tag: 'RpcEvent',
    event: {
      type: 'message_end',
      message: { role: 'custom', customType: 'subagent-incremental-child-notify' },
    },
    nowMs: 120,
  });
  assert.equal(inc.events.length, 0);

  // Compaction start/end emit CompactionState and trigger entry-id lookup before Entry(compaction)
  const compStart = stepPiTurn(inc.state, {
    _tag: 'RpcEvent',
    event: { type: 'compaction_start' },
    nowMs: 130,
  });
  assert.deepEqual(compStart.events[0], { _tag: 'CompactionState', compacting: true });
  const compEnd = stepPiTurn(compStart.state, {
    _tag: 'RpcEvent',
    event: { type: 'compaction_end', aborted: false },
    nowMs: 140,
  });
  assert.deepEqual(compEnd.events[0], { _tag: 'CompactionState', compacting: false });
  const lookupEff = compEnd.effects.find((eff) => eff._tag === 'LookupCompactionEntryId');
  assert.ok(lookupEff);
  assert.equal(
    compEnd.effects.some((eff) => eff._tag === 'FetchStats'),
    true,
  );

  const compResolved = stepPiTurn(compEnd.state, {
    _tag: 'CompactionEntryIdResolved',
    lookupId: lookupEff.lookupId,
    entryId: 'cmp-1',
  });
  assert.equal(compResolved.events[0]?._tag, 'Entry');

  // Settle turn
  const settled = stepPiTurn(compResolved.state, {
    _tag: 'RpcEvent',
    event: { type: 'agent_settled', aborted: false },
    nowMs: 200,
  });
  assert.equal(settled.state.finalSettledEmitted, true);
  assert.deepEqual(
    settled.events.map((e) => e._tag),
    ['Settled'],
  );

  // Post-turn StatsFetched emits ContextUpdated ONLY, never a root Entry
  const stats = stepPiTurn(settled.state, {
    _tag: 'StatsFetched',
    stats: {
      sessionId: 's1',
      tokens: { input: 1000, output: 100, cacheRead: 200, cacheWrite: 0, total: 1300 },
      cost: 0.01,
      contextUsage: { tokens: 1200, contextWindow: 100000, percent: 1.2 },
    },
  });
  assert.deepEqual(
    stats.events.map((e) => e._tag),
    ['ContextUpdated'],
  );

  // Late assistant message_end after finalSettledEmitted emits NO root Entry
  const late = stepPiTurn(stats.state, {
    _tag: 'RpcEvent',
    event: {
      type: 'message_end',
      message: { role: 'assistant', content: [{ type: 'text', text: 'late' }] },
    },
    nowMs: 250,
  });
  assert.equal(
    late.events.some((e) => e._tag === 'Entry'),
    false,
  );
});

test('pi-subagents async hold arms 3_500ms grace on first all-terminal snapshot and ignores widget clear', () => {
  let state = createInitialPiTurnState({
    sessionId: 's1',
    isResume: true,
    piSubagentsDetected: true,
  });

  state = stepPiTurn(state, {
    _tag: 'RpcEvent',
    event: { type: 'agent_start' },
    nowMs: 100,
  }).state;

  // subagent tool_execution_end starts async run
  const toolEnd = stepPiTurn(state, {
    _tag: 'RpcEvent',
    event: {
      type: 'tool_execution_end',
      toolCallId: 'tc-1',
      toolName: 'subagent',
      isError: false,
      result: {
        content: [{ type: 'text', text: 'started' }],
        details: { mode: 'workflow', asyncId: 'run-1', label: 'Scout' },
      },
    },
    nowMs: 150,
  });
  state = toolEnd.state;
  assert.equal(state.trackedAsyncRuns.has('run-1'), true);

  // agent_settled { aborted: false } holds Settled while async run is active
  const held = stepPiTurn(state, {
    _tag: 'RpcEvent',
    event: { type: 'agent_settled', aborted: false },
    nowMs: 200,
  });
  state = held.state;
  assert.equal(
    held.events.some((e) => e._tag === 'Settled'),
    false,
  );
  assert.equal(state.turnOpen, true);

  // First all-terminal subagent-async snapshot arms 3_500 ms grace
  const terminalWidget = stepPiTurn(state, {
    _tag: 'RpcEvent',
    event: {
      type: 'extension_ui_request',
      id: 'w1',
      method: 'setWidget',
      widgetKey: PI_SUBAGENT_ASYNC_WIDGET_KEY,
      widgetLines: [
        `${PI_SUBAGENT_ASYNC_PREFIX}${JSON.stringify({
          kind: 'pi-subagents.async-status-snapshot',
          version: 1,
          generatedAt: 500,
          runs: [{ id: 'run-1', state: 'complete', label: 'Scout', endedAt: 500 }],
        })}`,
      ],
    },
    nowMs: 500,
  });
  state = terminalWidget.state;
  assert.equal(state.trackedAsyncRuns.size, 0);
  assert.deepEqual(terminalWidget.effects, [
    { _tag: 'StartGrace', graceId: 1, delayMs: PI_SUBAGENTS_SETTLE_GRACE_MS },
  ]);

  // Delayed widget clear (widgetLines undefined) does NOT settle early
  const cleared = stepPiTurn(state, {
    _tag: 'RpcEvent',
    event: {
      type: 'extension_ui_request',
      id: 'w2',
      method: 'setWidget',
      widgetKey: PI_SUBAGENT_ASYNC_WIDGET_KEY,
    },
    nowMs: 600,
  });
  assert.equal(
    cleared.events.some((e) => e._tag === 'Settled'),
    false,
  );

  // GraceElapsed settles the turn
  const elapsed = stepPiTurn(cleared.state, {
    _tag: 'GraceElapsed',
    graceId: 1,
  });
  assert.deepEqual(
    elapsed.events.map((e) => e._tag),
    ['Settled'],
  );
  assert.equal(elapsed.state.turnOpen, false);
});

test('subagent-notify fallback, agent_settled aborted:true, and atomic InterruptRequested release hold', async () => {
  const reply = await Effect.runPromise(Deferred.make<PiInterruptDecision>());
  let state = createInitialPiTurnState({
    sessionId: 's1',
    isResume: true,
    piSubagentsDetected: true,
  });
  state = stepPiTurn(state, {
    _tag: 'RpcEvent',
    event: { type: 'agent_start' },
    nowMs: 100,
  }).state;
  state = stepPiTurn(state, {
    _tag: 'RpcEvent',
    event: {
      type: 'tool_execution_end',
      toolCallId: 'tc-1',
      toolName: 'subagent',
      isError: false,
      result: {
        content: [{ type: 'text', text: 'started' }],
        details: { mode: 'workflow', asyncId: 'run-1', label: 'Scout' },
      },
    },
    nowMs: 150,
  }).state;
  state = stepPiTurn(state, {
    _tag: 'RpcEvent',
    event: { type: 'agent_settled', aborted: false },
    nowMs: 200,
  }).state;
  assert.equal(state.turnOpen, true);
  assert.equal(state.piStreaming, false);

  // Escape during held background-only turn releases hold locally with turnEnd('interrupted') + Settled
  const interrupted = stepPiTurn(state, { _tag: 'InterruptRequested', reply });
  assert.deepEqual(
    interrupted.events.map((e) => e._tag),
    ['Entry', 'Settled'],
  );
  assert.equal(interrupted.events[0]?._tag, 'Entry');
  if (interrupted.events[0]?._tag === 'Entry' && interrupted.events[0].entry._tag === 'turnEnd') {
    assert.equal(interrupted.events[0].entry.outcome, 'interrupted');
  }
  assert.deepEqual(interrupted.effects, [
    { _tag: 'ResolveInterrupt', reply, decision: 'released_hold' },
  ]);
  assert.equal(interrupted.state.detachedAsyncIds.has('run-1'), true);
  assert.equal(interrupted.state.turnOpen, false);

  // agent_settled { aborted: true } settles immediately even with active async runs
  let state2 = createInitialPiTurnState({
    sessionId: 's1',
    isResume: true,
    piSubagentsDetected: true,
  });
  state2 = stepPiTurn(state2, {
    _tag: 'RpcEvent',
    event: { type: 'agent_start' },
    nowMs: 100,
  }).state;
  state2 = stepPiTurn(state2, {
    _tag: 'RpcEvent',
    event: {
      type: 'tool_execution_end',
      toolCallId: 'tc-2',
      toolName: 'subagent',
      isError: false,
      result: {
        content: [],
        details: { mode: 'workflow', asyncId: 'run-2' },
      },
    },
    nowMs: 120,
  }).state;
  const aborted = stepPiTurn(state2, {
    _tag: 'RpcEvent',
    event: { type: 'agent_settled', aborted: true },
    nowMs: 130,
  });
  assert.deepEqual(
    aborted.events.map((e) => e._tag),
    ['Entry', 'Settled'],
  );
  assert.equal(aborted.state.turnOpen, false);

  // subagent-notify fallback clears trackedAsyncRuns so agent_settled settles cleanly
  let state3 = createInitialPiTurnState({
    sessionId: 's1',
    isResume: true,
    piSubagentsDetected: true,
  });
  state3 = stepPiTurn(state3, {
    _tag: 'RpcEvent',
    event: { type: 'agent_start' },
    nowMs: 100,
  }).state;
  state3 = stepPiTurn(state3, {
    _tag: 'RpcEvent',
    event: {
      type: 'tool_execution_end',
      toolCallId: 'tc-3',
      toolName: 'subagent',
      isError: false,
      result: { content: [], details: { mode: 'workflow', asyncId: 'run-3' } },
    },
    nowMs: 110,
  }).state;
  state3 = stepPiTurn(state3, {
    _tag: 'RpcEvent',
    event: {
      type: 'message_end',
      message: {
        role: 'custom',
        customType: 'subagent-notify',
        details: { runs: [{ runId: 'run-3', status: 'completed' }] },
      },
    },
    nowMs: 120,
  }).state;
  assert.equal(state3.trackedAsyncRuns.size, 0);
  const settled3 = stepPiTurn(state3, {
    _tag: 'RpcEvent',
    event: { type: 'agent_settled', aborted: false },
    nowMs: 130,
  });
  assert.equal(
    settled3.events.some((e) => e._tag === 'Settled'),
    true,
  );
});

test('PromptDispatched eliminates message_end vs PromptAccepted race and EntriesFetched links first unbound user entry after since', () => {
  let state = createInitialPiTurnState({
    sessionId: 's1',
    isResume: true,
    lastSeenEntryId: 'e-prev',
  });

  // 1. Dispatch prompt p1 (not a steer)
  state = stepPiTurn(state, { _tag: 'PromptDispatched', cmdId: 'p1', isSteer: false }).state;

  // 2. message_end arrives BEFORE PromptAccepted (simulating RPC event fiber winning the race)
  const msgEnd = stepPiTurn(state, {
    _tag: 'RpcEvent',
    event: { type: 'message_end', message: { role: 'user', content: 'first prompt' } },
    nowMs: 100,
  });
  state = msgEnd.state;
  assert.deepEqual(msgEnd.effects, [{ _tag: 'FetchEntries', since: 'e-prev', promptId: 'p1' }]);

  // 3. PromptAccepted arrives AFTER message_end
  state = stepPiTurn(state, {
    _tag: 'PromptAccepted',
    cmdId: 'p1',
    disposition: 'started',
    nowMs: 105,
  }).state;

  // 4. EntriesFetched returns BOTH p1 and a later steer user entry; must bind the FIRST after `since`
  const fetched = stepPiTurn(state, {
    _tag: 'EntriesFetched',
    entries: [
      { id: 'e-prev', type: 'message', message: { role: 'user', content: 'old' } },
      { id: 'e-p1', type: 'message', message: { role: 'user', content: 'first prompt' } },
      { id: 'e-steer', type: 'message', message: { role: 'user', content: 'steer msg' } },
    ],
    leafId: 'e-steer',
    since: 'e-prev',
    promptId: 'p1',
  });
  assert.equal(fetched.state.promptIdToEntryId.get('p1'), 'e-p1');
});

test('InterruptRequested between PromptAccepted and agent_start returns active_execution (not released_hold)', async () => {
  const reply = await Effect.runPromise(Deferred.make<PiInterruptDecision>());
  let state = createInitialPiTurnState({ sessionId: 's1', isResume: true });

  state = stepPiTurn(state, { _tag: 'PromptDispatched', cmdId: 'p1', isSteer: false }).state;
  state = stepPiTurn(state, {
    _tag: 'PromptAccepted',
    cmdId: 'p1',
    disposition: 'started',
    nowMs: 100,
  }).state;

  // turnOpen is true, piStreaming is false, NO async runs or grace active
  assert.equal(state.turnOpen, true);
  assert.equal(state.piStreaming, false);

  const res = stepPiTurn(state, { _tag: 'InterruptRequested', reply });
  assert.deepEqual(res.effects, [
    { _tag: 'ResolveInterrupt', reply, decision: 'active_execution' },
  ]);
  assert.equal(
    res.events.some((e) => e._tag === 'Settled'),
    false,
  );
});

test('subagent-notify maps cancelled to stopped (matching subagents.ts) and transitions running workflow agents to terminal', () => {
  let state = createInitialPiTurnState({
    sessionId: 's1',
    isResume: true,
    piSubagentsDetected: true,
  });
  state = stepPiTurn(state, {
    _tag: 'RpcEvent',
    event: {
      type: 'tool_execution_end',
      toolCallId: 'tc-c',
      toolName: 'subagent',
      isError: false,
      result: {
        content: [],
        details: { mode: 'workflow', asyncId: 'run-c', label: 'Cancel Me' },
      },
    },
    nowMs: 100,
  }).state;

  const notified = stepPiTurn(state, {
    _tag: 'RpcEvent',
    event: {
      type: 'message_end',
      message: {
        role: 'custom',
        customType: 'subagent-notify',
        details: { runs: [{ runId: 'run-c', status: 'cancelled' }] },
      },
    },
    nowMs: 200,
  });

  const spawn = notified.state.spawns.get('run-c');
  assert.equal(spawn?.status, 'stopped');
  assert.equal(spawn?.workflow?.status, 'stopped');
  assert.equal(
    spawn?.workflow?.agents.every((a) => a.state === 'failed' || a.state === 'completed'),
    true,
  );
});

test('stale GraceElapsed with mismatched graceId does not settle a newer turn', () => {
  let state = createInitialPiTurnState({ sessionId: 's1', isResume: true });
  state = { ...state, turnOpen: true, graceId: 2, nextGraceId: 3 };
  const stale = stepPiTurn(state, { _tag: 'GraceElapsed', graceId: 1 });
  assert.equal(stale.events.length, 0);
  assert.equal(stale.state.turnOpen, true);
});

test('manual compaction after a settled turn emits compaction entry before Settled, and can be interrupted', () => {
  const base = createInitialPiTurnState({ sessionId: 's1', isResume: true });
  const afterTurn = { ...base, finalSettledEmitted: true };

  // Start manual compaction -> clears finalSettledEmitted and marks manualCompactionActive
  const started = stepPiTurn(afterTurn, { _tag: 'ManualCompactionStarted', nowMs: 100 });
  assert.deepEqual(started.events, [{ _tag: 'CompactionState', compacting: true }]);
  assert.equal(started.state.manualCompactionActive, true);
  assert.equal(started.state.finalSettledEmitted, false);

  // Interrupt during manual compaction resolves to active_execution
  const interruptReply = Deferred.makeUnsafe<PiInterruptDecision>();
  const interrupted = stepPiTurn(started.state, {
    _tag: 'InterruptRequested',
    reply: interruptReply,
  });
  assert.equal(interrupted.effects[0]?._tag, 'ResolveInterrupt');
  if (interrupted.effects[0]?._tag === 'ResolveInterrupt') {
    assert.equal(interrupted.effects[0].decision, 'active_execution');
  }

  // Successful compaction_end after a previously settled turn triggers entry-id lookup and holds Settled.
  const ended = stepPiTurn(started.state, {
    _tag: 'RpcEvent',
    event: {
      type: 'compaction_end',
      reason: 'manual',
      aborted: false,
      result: { tokensBefore: 1200, firstKeptEntryId: 'e1', summary: 'sum' },
    },
    nowMs: 200,
  });
  assert.deepEqual(ended.events, [{ _tag: 'CompactionState', compacting: false }]);
  const lookupEff = ended.effects.find((eff) => eff._tag === 'LookupCompactionEntryId');
  assert.ok(lookupEff);

  // RPC finishing while lookup is pending holds Settled with no duplicate lookup
  const finished = stepPiTurn(ended.state, {
    _tag: 'ManualCompactionFinished',
    ok: true,
    nowMs: 210,
  });
  assert.deepEqual(finished.events, []);
  assert.equal(finished.state.manualCompactionActive, false);

  // Resolving the stored entry id emits Entry(compaction) BEFORE Settled
  const resolved = stepPiTurn(finished.state, {
    _tag: 'CompactionEntryIdResolved',
    lookupId: lookupEff.lookupId,
    entryId: 'cmp-entry-1',
  });
  assert.equal(resolved.events.length, 2);
  assert.equal(resolved.events[0]?._tag, 'Entry');
  if (resolved.events[0]?._tag === 'Entry' && resolved.events[0].entry._tag === 'compaction') {
    assert.equal(resolved.events[0].entry.id, 'cmp-entry-1');
    assert.equal(resolved.events[0].entry.trigger, 'manual');
    assert.deepEqual(resolved.events[0].entry.before, {
      tokens: 1200,
      estimated: false,
      groups: null,
    });
    assert.equal(resolved.events[0].entry.durationMs, 100);
  }
  assert.deepEqual(resolved.events[1], { _tag: 'Settled' });

  // Aborted compaction emits turnEnd('interrupted') and RPC rejection does not emit a duplicate notice
  const abortedEnd = stepPiTurn(started.state, {
    _tag: 'RpcEvent',
    event: { type: 'compaction_end', aborted: true },
    nowMs: 300,
  });
  assert.equal(abortedEnd.events[2]?._tag, 'Entry');
  if (abortedEnd.events[2]?._tag === 'Entry' && abortedEnd.events[2].entry._tag === 'turnEnd') {
    assert.equal(abortedEnd.events[2].entry.outcome, 'interrupted');
  }
  const abortedFinished = stepPiTurn(abortedEnd.state, {
    _tag: 'ManualCompactionFinished',
    ok: false,
    errorMessage: 'Compaction cancelled',
    nowMs: 310,
  });
  assert.deepEqual(abortedFinished.events, [{ _tag: 'Settled' }]);

  // RPC rejection before compaction_end with "Nothing to compact" emits single compaction_nothing_to_compact + Settled
  const skippedFinished = stepPiTurn(started.state, {
    _tag: 'ManualCompactionFinished',
    ok: false,
    errorMessage: 'PiRpcError(compact): Nothing to compact (session too small)',
    nowMs: 400,
  });
  assert.equal(skippedFinished.events[0]?._tag, 'CompactionState');
  assert.equal(skippedFinished.events[1]?._tag, 'Notice');
  if (skippedFinished.events[1]?._tag === 'Notice') {
    assert.equal(skippedFinished.events[1].code, 'compaction_nothing_to_compact');
    assert.equal(skippedFinished.events[1].text, '');
  }
  assert.deepEqual(skippedFinished.events[2], { _tag: 'Settled' });
});
