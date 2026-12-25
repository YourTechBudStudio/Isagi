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
import { contextSnapshot } from './snapshots.js';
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

    // Status and steer/queue prompt entries preserve thinking; stretch-ending entries and interactions clear it.
    const statusAfter = foldObservation(state, {
      _tag: 'Entry',
      entry: { _tag: 'status', parentToolUseId: null, text: 'Background task running' },
    });
    assert.equal(statusAfter.session?.thinkingStartedAt, 5);

    const steerAfter = foldObservation(state, {
      _tag: 'Entry',
      entry: { _tag: 'prompt', parentToolUseId: null, text: 'Focus on tests', isMeta: false },
    });
    assert.equal(steerAfter.session?.thinkingStartedAt, 5);

    const checklistAfter = foldObservation(state, {
      _tag: 'Entry',
      entry: {
        _tag: 'checklist',
        parentToolUseId: null,
        steps: [{ state: 'in_progress', title: 'Working' }],
      },
    });
    assert.equal(checklistAfter.session?.thinkingStartedAt, null);

    const interactionAfter = foldObservation(state, {
      _tag: 'InteractionRequested',
      interaction: {
        kind: 'approval',
        requestId: 'req-1',
        toolName: 'Bash',
        title: 'Run command',
        command: null,
        cwd: null,
        detail: null,
        options: [],
        requestedAt: 10,
      },
    });
    assert.equal(interactionAfter.session?.thinkingStartedAt, null);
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
      {
        _tag: 'ToolCallDelta',
        parentToolUseId: null,
        toolUseId: 'ts1',
        name: 'Bash',
        category: 'cmd',
        summary: 'pnpm test',
      },
      { _tag: 'ToolOutputDelta', toolUseId: 't1', stream: 'stdout', delta: 'line' },
      { _tag: 'Settled' },
    );
    assert.equal(state.session?.busy, false);
    assert.deepEqual(state.streaming, {});
    assert.deepEqual(state.streamingTools, {});
    assert.deepEqual(state.toolOutput, {});
  });

  test('streams tool calls per parent and clears each when its finalized toolCall lands', () => {
    const state = fold(
      snapshot({ busy: true, thinkingStartedAt: 100 }),
      {
        _tag: 'ToolCallDelta',
        parentToolUseId: null,
        toolUseId: 't1',
        name: 'Bash',
        category: 'cmd',
        summary: 'Bash',
        inputDelta: '{"command":"pnpm ',
        startedAt: 120,
      },
      {
        _tag: 'ToolCallDelta',
        parentToolUseId: null,
        toolUseId: 't1',
        name: 'Bash',
        category: 'cmd',
        summary: 'pnpm test',
        inputDelta: 'test"}',
      },
      {
        _tag: 'ToolCallDelta',
        parentToolUseId: 'sub-1',
        toolUseId: 't-sub',
        name: 'Read',
        category: 'explore',
        summary: 'a.ts',
      },
    );
    assert.equal(state.session?.thinkingStartedAt, null);
    assert.equal(state.streamingTools['']?.[0]?.summary, 'pnpm test');
    assert.equal(state.streamingTools['']?.[0]?.input, '{"command":"pnpm test"}');
    assert.equal(state.streamingTools['sub-1']?.[0]?.toolUseId, 't-sub');

    const promoted = foldObservation(state, { _tag: 'Entry', entry: toolCall('t1') });
    assert.equal(promoted.streamingTools[''], undefined);
    assert.equal(promoted.streamingTools['sub-1']?.[0]?.toolUseId, 't-sub');

    // turnEnd clears only that parent's streaming tools.
    const afterSubTurnEnd = foldObservation(promoted, {
      _tag: 'Entry',
      entry: { _tag: 'turnEnd', parentToolUseId: 'sub-1', outcome: 'success' },
    });
    assert.equal(afterSubTurnEnd.streamingTools['sub-1'], undefined);

    // SessionFaulted and Snapshot clear all streamingTools.
    const faulted = foldObservation(state, {
      _tag: 'SessionFaulted',
      code: 'fault',
      diagnostic: 'boom',
    });
    assert.deepEqual(faulted.streamingTools, {});

    const resnapped = foldObservation(state, snapshot());
    assert.deepEqual(resnapped.streamingTools, {});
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

  test('a reload snapshot brings back the markers the runtime kept, replacing the live ones', () => {
    const plan = {
      title: 'Plan',
      markdown: '# Plan',
      version: 1,
      nativeSessionId: 'native-1',
      buildMode: 'auto-edit' as const,
      approvedAt: 1,
    };
    const live = fold(snapshot({ history: [prompt('hi'), toolCall('t1')] }), {
      _tag: 'InteractionResolved',
      requestId: 'r1',
      kind: 'question',
      outcome: 'answered',
      summary: 'Bash, Howdy',
    });
    const markers = [
      {
        kind: 'interactionResolved' as const,
        id: 'm0',
        anchor: 2,
        interaction: 'question' as const,
        outcome: 'answered' as const,
        summary: 'Bash, Howdy',
      },
      { kind: 'planApproved' as const, id: 'm1', anchor: 2, plan },
    ];
    const history = [prompt('hi'), toolCall('t1')];
    for (const state of [live, initialChatState]) {
      const reloaded = foldObservation(state, snapshot({ history, markers }));
      assert.deepEqual(
        reloaded.extras.map((item) => [item.anchor, item.extra.kind, item.extra.id]),
        [
          [2, 'resolved', 'marker-m0'],
          [2, 'planApproved', 'marker-m1'],
        ],
      );
    }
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
  test('snapshots get distinct ids, keep their numbers and never reach the session', () => {
    const context = {
      usedTokens: 184_000,
      estimated: false,
      maxTokens: 200_000,
      percentage: 92,
      groups: null,
      autoCompactAtTokens: null,
      mayCompactSooner: false,
      inputTokens: null,
      cachedTokens: null,
      outputTokens: null,
    };
    const base = fold(snapshot({ context }));
    const first = contextSnapshot(base.session?.context ?? null, 1)!;
    const second = contextSnapshot(base.session?.context ?? null, 2)!;
    let state = chatReducer(chatReducer(base, { type: 'keepSnapshot', snapshot: first }), {
      type: 'keepSnapshot',
      snapshot: second,
    });
    assert.equal(state.session, base.session);
    state = foldObservation(state, {
      _tag: 'ContextUpdated',
      context: { ...context, usedTokens: 47_000, percentage: 23.5 },
      sessionCostUsd: null,
      cacheHitRate: null,
    });
    assert.equal(state.session?.context?.usedTokens, 47_000);
    assert.deepEqual(
      state.extras.map(({ extra }) => extra),
      [
        { kind: 'snapshot', id: 'local-1', snapshot: first },
        { kind: 'snapshot', id: 'local-2', snapshot: second },
      ],
    );
    assert.equal(first.headline, '184k (92%) used');
    assert.equal(first.detail, '/context · 200k window');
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

test('a late running workflow frame does not flip a finished spawn back to running', () => {
  const workflow = {
    runId: 'wf-1',
    taskId: null,
    workflowName: 'Count lines',
    tabs: ['script' as const],
    script: 'print(1)',
    scriptLanguage: 'python' as const,
    phases: [],
    agents: [],
    totalTokens: null,
    totalToolCalls: null,
    summary: null,
  };
  const spawn = {
    id: 'wf-1',
    kind: 'workflow' as const,
    title: 'Count lines',
    subtitle: null,
    status: 'completed' as const,
    parentToolUseId: null,
    stretches: [{ state: 'ended' as const, startedAt: 1, endedAt: 9 }],
    canReply: false,
    canStop: false,
    workflow,
  };
  const state = fold(
    snapshot(),
    { _tag: 'SpawnUpserted', spawn },
    {
      _tag: 'WorkflowUpdated',
      spawnId: 'wf-1',
      status: 'running',
      stretches: [{ state: 'running', startedAt: 1 }],
      workflow,
    },
  );
  const after = state.session?.spawns.find((s) => s.id === 'wf-1');
  assert.equal(after?.status, 'completed');
  assert.deepEqual(after?.stretches, spawn.stretches);
  const failed = foldObservation(state, {
    _tag: 'WorkflowUpdated',
    spawnId: 'wf-1',
    status: 'failed',
    stretches: spawn.stretches,
    workflow,
  });
  assert.equal(failed.session?.spawns.find((s) => s.id === 'wf-1')?.status, 'failed');
});

test('tracks threadThinkingStartedAt per sub-agent from snapshot, entries, deltas, and spawn end', () => {
  const hydrated = fold(snapshot({ threadThinkingStartedAt: { 'sub-1': 100 } }));
  assert.deepEqual(hydrated.session?.threadThinkingStartedAt, { 'sub-1': 100 });

  const thinking = foldObservation(hydrated, {
    _tag: 'Entry',
    entry: { _tag: 'thinking', parentToolUseId: 'sub-2', summary: 'plan', startedAt: 250 },
  });
  assert.equal(thinking.session?.thinkingStartedAt, null);
  assert.deepEqual(thinking.session?.threadThinkingStartedAt, { 'sub-1': 100, 'sub-2': 250 });

  const afterDelta = foldObservation(thinking, {
    _tag: 'TextDelta',
    parentToolUseId: 'sub-1',
    delta: 'hi',
  });
  assert.deepEqual(afterDelta.session?.threadThinkingStartedAt, { 'sub-2': 250 });

  const afterSpawnDone = foldObservation(afterDelta, {
    _tag: 'SpawnUpserted',
    spawn: {
      id: 'sub-2',
      kind: 'subagent',
      title: 'Researcher',
      subtitle: 'research',
      status: 'completed',
      parentToolUseId: null,
      stretches: [{ state: 'ended', startedAt: 1, endedAt: 500 }],
      canReply: false,
      canStop: false,
    },
  });
  assert.deepEqual(afterSpawnDone.session?.threadThinkingStartedAt, {});
});

test('SpawnUpserted clears threadThinkingStartedAt by linked toolCall.toolUseId when spawn.id differs (Codex)', () => {
  const s0 = foldObservation(initialChatState, snapshot());
  const withCall = foldObservation(s0, {
    _tag: 'Entry',
    entry: {
      _tag: 'toolCall',
      parentToolUseId: null,
      toolUseId: 'call-codex-1',
      name: 'collabAgentToolCall',
      input: '{}',
      truncated: false,
      spawnId: 'codex:thread-1:turn-1:0',
    },
  });
  const withThinking = foldObservation(withCall, {
    _tag: 'Entry',
    entry: {
      _tag: 'thinking',
      parentToolUseId: 'call-codex-1',
      summary: 'Inspecting code',
      startedAt: 420,
    },
  });
  assert.deepEqual(withThinking.session?.threadThinkingStartedAt, { 'call-codex-1': 420 });

  const afterFailed = foldObservation(withThinking, {
    _tag: 'SpawnUpserted',
    spawn: {
      id: 'codex:thread-1:turn-1:0',
      kind: 'subagent',
      title: 'Sub-agent',
      subtitle: 'gpt-6.2-sol',
      status: 'failed',
      parentToolUseId: null,
      stretches: [{ state: 'ended', startedAt: 100, endedAt: 500 }],
      canReply: false,
      canStop: false,
    },
  });
  assert.deepEqual(afterFailed.session?.threadThinkingStartedAt, {});
});

test('BackgroundTasks fold trusts the runtime startedAt across 0 -> 1 -> 2 -> 1 -> 0', () => {
  const s0 = foldObservation(initialChatState, snapshot());
  const s1 = foldObservation(s0, { _tag: 'BackgroundTasks', count: 1, startedAt: 1000 });
  assert.equal(s1.session?.backgroundTasksStartedAt, 1000);
  const s2 = foldObservation(s1, { _tag: 'BackgroundTasks', count: 2 });
  assert.equal(s2.session?.backgroundTasksStartedAt, null);
  const s3 = foldObservation(s2, { _tag: 'BackgroundTasks', count: 1 });
  assert.equal(s3.session?.backgroundTasksStartedAt, null);
  const s4 = foldObservation(s3, { _tag: 'BackgroundTasks', count: 0 });
  assert.equal(s4.session?.backgroundTasksStartedAt, null);
});

test('CompactionState updates busy and compactingStartedAt, and Settled clears both', () => {
  const s0 = foldObservation(initialChatState, snapshot());
  const s1 = foldObservation(s0, { _tag: 'CompactionState', compacting: true, startedAt: 5000 });
  assert.equal(s1.session?.busy, true);
  assert.equal(s1.session?.compactingStartedAt, 5000);
  const s2 = foldObservation(s1, { _tag: 'CompactionState', compacting: false });
  assert.equal(s2.session?.compactingStartedAt, null);
  const s3 = foldObservation(s2, { _tag: 'Settled' });
  assert.equal(s3.session?.busy, false);
  assert.equal(s3.session?.compactingStartedAt, null);
});

test('SwarmUpdated, SwarmMessages deduplication, InteractionQueueChanged, and non-busy swarm member entries match Snapshot', () => {
  const memberConv = '00000000-0000-4000-8000-000000000002';
  const summary = {
    title: 'Swarm',
    anchorToolUseId: 'call-swarm-1',
    status: 'live' as const,
    working: true,
    span: { state: 'running' as const, startedAt: 1000 },
    members: [
      {
        name: 'worker-1',
        conversationId: memberConv,
        role: 'agent' as const,
        job: 'Check tests',
        model: 'gemini-pro',
        state: 'working' as const,
        startedAt: 1000,
        briefSeq: 1,
        workingSince: 1000,
      },
    ],
  };
  const msg1 = { seq: 1, author: 'coordinator', text: '@worker-1 go', at: 1000 };
  const msg2 = { seq: 2, author: 'worker-1', text: 'done', at: 2000 };

  const folded = fold(
    snapshot(),
    { _tag: 'SwarmUpdated', swarm: summary },
    { _tag: 'SwarmMessages', messages: [msg1] },
    { _tag: 'SwarmMessages', messages: [msg1, msg2] },
    { _tag: 'InteractionQueueChanged', waiting: 2 },
    {
      _tag: 'Entry',
      entry: { _tag: 'text', parentToolUseId: memberConv, text: 'Worker step' },
    },
  );
  assert.equal(folded.session?.busy, false);
  assert.equal(folded.session?.waitingInteractions, 2);
  assert.deepEqual(folded.session?.swarm, { ...summary, messages: [msg1, msg2] });

  const fromSnap = fold(
    snapshot({
      waitingInteractions: 2,
      swarm: { ...summary, messages: [msg1, msg2] },
      history: [{ _tag: 'text', parentToolUseId: memberConv, text: 'Worker step' }],
    }),
  );
  assert.deepEqual(folded.session?.swarm, fromSnap.session?.swarm);
  assert.equal(folded.session?.waitingInteractions, fromSnap.session?.waitingInteractions);
});
