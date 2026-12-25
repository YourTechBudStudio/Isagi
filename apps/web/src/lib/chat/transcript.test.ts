import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { LiveSdkObservationWire } from '@isagi/shared/contracts';

import { foldObservation, initialChatState, type ChatState } from './reducer.js';
import { prompt, snapshot, text, toolCall, toolResult } from './test-support.js';
import {
  activeChecklist,
  activeTurnStartedAt,
  composerStatus,
  conveyorWindow,
  dockedChecklist,
  entryItems,
  formatDuration,
  isChatEmpty,
  presentCategories,
  threadActivity,
  threadItems,
  transcriptItems,
  type ToolRunGroupItem,
} from './transcript.js';

const fold = (...observations: readonly LiveSdkObservationWire[]): ChatState =>
  observations.reduce(foldObservation, initialChatState);

const groups = (state: ChatState) =>
  transcriptItems(state).filter((item): item is ToolRunGroupItem => item.kind === 'tools');

describe('transcriptItems', () => {
  test('groups consecutive tool calls between a prompt and a reply', () => {
    const state = fold(
      snapshot({
        history: [
          prompt('go', 'p1'),
          toolCall('a', 'write'),
          toolResult('a'),
          toolCall('b', 'explore'),
          toolResult('b', true),
          text('Done.'),
        ],
      }),
    );
    const items = transcriptItems(state);
    assert.deepEqual(
      items.map((item) => item.kind),
      ['user', 'tools', 'reply'],
    );
    const [group] = groups(state);
    assert.equal(group?.settled, true);
    assert.equal(group?.errorCount, 1);
    // Odometer categories follow workflow order, not arrival order.
    assert.deepEqual(presentCategories(group!), ['explore', 'write']);
  });

  test("Codex's plan item folds into a plan card; checklists dock and other statuses stay notes", () => {
    const plan =
      '# Tiny Bash Greeting Script\n\n## Summary\nCreate a small `greet.sh`.\n\n## Implementation Changes\n- Add `greet.sh`.';
    const state = fold(
      snapshot({
        history: [
          prompt('plan it', 'p1'),
          { _tag: 'status', parentToolUseId: null, text: plan },
          {
            _tag: 'checklist',
            parentToolUseId: null,
            steps: [
              { state: 'pending', title: 'Add greet.sh' },
              { state: 'pending', title: 'Test' },
            ],
          },
          { _tag: 'status', parentToolUseId: null, text: 'Retrying request.' },
        ],
      }),
    );
    const [, card, note] = transcriptItems(state);
    assert.deepEqual(card, {
      kind: 'plan',
      key: 'h1',
      title: 'Tiny Bash Greeting Script',
      markdown:
        '## Summary\nCreate a small `greet.sh`.\n\n## Implementation Changes\n- Add `greet.sh`.',
      createdAt: null,
    });
    assert.equal(note?.kind, 'status');
    assert.deepEqual(activeChecklist(state)?.steps, [
      { state: 'pending', title: 'Add greet.sh' },
      { state: 'pending', title: 'Test' },
    ]);
  });

  test('the last group runs while the turn is busy, until a reply streams', () => {
    const running = fold(snapshot({ busy: true, history: [prompt('go'), toolCall('a', 'cmd')] }));
    const [group] = groups(running);
    assert.equal(group?.settled, false);
    assert.equal(group?.activeCategory, 'cmd');
    assert.equal(group?.rows[0]?.status, 'running');
    const streaming = foldObservation(running, {
      _tag: 'TextDelta',
      parentToolUseId: null,
      delta: 'Here',
    });
    assert.equal(groups(streaming)[0]?.settled, true);
    assert.deepEqual(transcriptItems(streaming).at(-1), {
      kind: 'reply',
      key: 'reply-0',
      text: 'Here',
      streaming: true,
      createdAt: null,
      turnDurationMs: null,
    });
    const finalized = foldObservation(streaming, {
      _tag: 'Entry',
      entry: text('Here is the answer'),
    });
    assert.deepEqual(transcriptItems(finalized).at(-1), {
      kind: 'reply',
      key: 'reply-0',
      text: 'Here is the answer',
      streaming: false,
      createdAt: null,
      turnDurationMs: null,
    });
  });

  test('a sub-agent entry stays off the main transcript', () => {
    const state = fold(snapshot({ history: [prompt('go'), text('inner', 'task-1')] }));
    assert.deepEqual(
      transcriptItems(state).map((item) => item.kind),
      ['user'],
    );
  });

  test('a tool call that spawned a sub-agent renders as a spawn row', () => {
    const state = fold(
      snapshot({ history: [{ ...toolCall('task'), spawnId: 'spawn-1' } as never] }),
    );
    assert.deepEqual(transcriptItems(state)[0], {
      kind: 'spawn',
      key: 'h0',
      spawnId: 'spawn-1',
      toolUseId: 'task',
    });
  });

  test("a sub-agent's thread is its own entries and streaming text", () => {
    const state = fold(
      snapshot({ history: [prompt('go'), text('inner', 'task-1'), text('other', 'task-2')] }),
      { _tag: 'TextDelta', parentToolUseId: 'task-1', delta: 'more' },
    );
    assert.deepEqual(
      threadItems(state, 'task-1', true).map((item) => (item.kind === 'reply' ? item.text : '')),
      ['inner', 'more'],
    );
  });

  test('a read transcript draws every entry whatever its parent', () => {
    assert.deepEqual(
      entryItems([text('a', 'agent-1'), text('b')], false).map((item) => item.kind),
      ['reply', 'reply'],
    );
  });

  test('only unsuccessful turn ends leave a note', () => {
    const state = fold(
      snapshot({
        history: [
          { _tag: 'turnEnd', parentToolUseId: null, outcome: 'success' },
          { _tag: 'turnEnd', parentToolUseId: null, outcome: 'interrupted' },
        ],
      }),
    );
    assert.deepEqual(
      transcriptItems(state).map((item) => item.kind),
      ['turnEnd'],
    );
  });

  test('extras render after the entries they were anchored to and split a group', () => {
    const state = fold(
      snapshot({ busy: true, history: [toolCall('a')] }),
      { _tag: 'Notice', tone: 'info', code: 'x', text: 'Note', at: 1 },
      { _tag: 'Entry', entry: toolCall('b') },
    );
    assert.deepEqual(
      transcriptItems(state).map((item) => item.kind),
      ['tools', 'extra', 'tools'],
    );
  });

  test('a toolCall promoted later by SpawnUpserted renders as a clickable spawn row', () => {
    const before = fold(
      snapshot({ busy: true, history: [prompt('run'), toolCall('cmd-1', 'cmd')] }),
    );
    assert.deepEqual(
      transcriptItems(before).map((item) => item.kind),
      ['user', 'tools'],
    );
    const after = foldObservation(before, {
      _tag: 'SpawnUpserted',
      spawn: {
        id: 'cmd-1',
        kind: 'shell',
        title: 'Full workspace check',
        subtitle: 'pnpm check',
        status: 'running',
        parentToolUseId: null,
        toolUseId: 'cmd-1',
        stretches: [{ state: 'running', startedAt: 1 }],
        canReply: false,
        canStop: false,
        outputTail: '',
      },
    });
    assert.deepEqual(
      transcriptItems(after).map((item) => item.kind),
      ['user', 'spawn'],
    );
  });

  test('a subagent toolCall promoted later by SpawnUpserted renders as a spawn row in threadItems', () => {
    const before = fold(
      snapshot({
        busy: true,
        history: [
          {
            _tag: 'toolCall',
            parentToolUseId: 'sub-1',
            toolUseId: 'sub-cmd-1',
            name: 'Shell',
            input: '{"command":"pnpm test"}',
            truncated: false,
            category: 'cmd',
            summary: 'pnpm test',
          },
        ],
      }),
    );
    assert.deepEqual(
      threadItems(before, 'sub-1', true).map((item) => item.kind),
      ['tools'],
    );
    const after = foldObservation(before, {
      _tag: 'SpawnUpserted',
      spawn: {
        id: 'sub-cmd-1',
        kind: 'shell',
        title: 'pnpm test',
        subtitle: 'pnpm test',
        status: 'running',
        parentToolUseId: 'sub-1',
        toolUseId: 'sub-cmd-1',
        stretches: [{ state: 'running', startedAt: 1 }],
        canReply: false,
        canStop: false,
        outputTail: '',
      },
    });
    assert.deepEqual(
      threadItems(after, 'sub-1', true).map((item) => item.kind),
      ['spawn'],
    );
  });

  test('dropped tool calls from an earlier turn never stay running or hijack composerStatus', () => {
    const state = fold(
      snapshot({
        busy: true,
        history: [
          prompt('First turn'),
          toolCall('stale-cmd', 'cmd'),
          { _tag: 'turnEnd', parentToolUseId: null, outcome: 'interrupted' },
          prompt('Second turn'),
        ],
      }),
    );
    const items = transcriptItems(state);
    const staleGroup = items.find((item): item is ToolRunGroupItem => item.kind === 'tools');
    assert.ok(staleGroup);
    assert.equal(staleGroup.settled, true);
    assert.equal(staleGroup.runningRow, null);
    assert.equal(staleGroup.rows[0]?.status, 'unfinished');
    // Stale tool from an earlier turn never hijacks activity as `kind: 'tool'`; busy turn shows thinking.
    assert.deepEqual(composerStatus(state.session!, items), {
      kind: 'thinking',
      since: null,
    });
  });

  test('composerStatus reports explicit thinking, active tools, and streaming tools, and hides when idle', () => {
    const thinking = fold(
      snapshot({ busy: true, thinkingStartedAt: 42, history: [prompt('Think')] }),
    );
    assert.deepEqual(composerStatus(thinking.session!, transcriptItems(thinking)), {
      kind: 'thinking',
      since: 42,
    });

    const idleWithStaleThinking = fold(
      snapshot({ busy: false, thinkingStartedAt: 42, history: [prompt('Done')] }),
    );
    assert.equal(
      composerStatus(idleWithStaleThinking.session!, transcriptItems(idleWithStaleThinking)),
      null,
    );

    const busyWithoutThinking = fold(
      snapshot({ busy: true, thinkingStartedAt: null, history: [prompt('Work')] }),
    );
    assert.deepEqual(
      composerStatus(busyWithoutThinking.session!, transcriptItems(busyWithoutThinking)),
      { kind: 'thinking', since: null },
    );

    // When a tool at the bottom of the transcript is actively running or streaming, composerStatus reports it.
    const busyRunningTool = fold(
      snapshot({
        busy: true,
        thinkingStartedAt: null,
        history: [prompt('Work'), toolCall('t1', 'cmd')],
      }),
    );
    assert.deepEqual(composerStatus(busyRunningTool.session!, transcriptItems(busyRunningTool)), {
      kind: 'tool',
      toolUseId: 't1',
      summary: 'Read t1',
      category: 'cmd',
      since: 1000,
      toolStartedAt: 1000,
    });

    const busyStreamingTool = fold(
      snapshot({ busy: true, thinkingStartedAt: null, history: [prompt('Work')] }),
      {
        _tag: 'ToolCallDelta',
        parentToolUseId: null,
        toolUseId: 'ts1',
        name: 'Bash',
        category: 'cmd',
        summary: 'pnpm test',
      },
    );
    const streamingItems = transcriptItems(busyStreamingTool);
    assert.deepEqual(composerStatus(busyStreamingTool.session!, streamingItems), {
      kind: 'tool',
      toolUseId: 'ts1',
      summary: 'pnpm test',
      category: 'cmd',
      since: null,
      toolStartedAt: null,
    });
    const streamingGroup = streamingItems.find(
      (item): item is ToolRunGroupItem => item.kind === 'tools',
    );
    assert.equal(streamingGroup?.key, 'tool-ts1');
    assert.equal(streamingGroup?.rows[0]?.status, 'streaming');
    assert.equal(streamingGroup?.activeCategory, null);
    assert.equal(streamingGroup?.runningRow, null);
    assert.equal(streamingGroup?.streamingRow?.toolUseId, 'ts1');

    // Promoting the streaming call to a finalized toolCall keeps the exact same group key (no remount).
    const finalized = foldObservation(busyStreamingTool, {
      _tag: 'Entry',
      entry: toolCall('ts1', 'cmd'),
    });
    const finalizedGroup = transcriptItems(finalized).find(
      (item): item is ToolRunGroupItem => item.kind === 'tools',
    );
    assert.equal(finalizedGroup?.key, streamingGroup?.key);
    assert.equal(finalizedGroup?.rows[0]?.status, 'running');
    assert.equal(finalizedGroup?.activeCategory, 'cmd');

    // Streaming tool rows are omitted once a reply starts streaming.
    const withStreamingReply = foldObservation(busyStreamingTool, {
      _tag: 'TextDelta',
      parentToolUseId: null,
      delta: 'Answering...',
    });
    const replyItems = transcriptItems(withStreamingReply);
    assert.equal(
      replyItems.some((item) => item.kind === 'tools'),
      false,
    );
  });

  test('dockedChecklist and isChatEmpty encode composer strip and empty-stage policy', () => {
    const completed = fold(
      snapshot({
        busy: false,
        history: [
          prompt('Do it'),
          {
            _tag: 'checklist',
            parentToolUseId: null,
            steps: [{ state: 'done', title: 'Done step' }],
          },
        ],
      }),
    );
    assert.notEqual(activeChecklist(completed), null);
    assert.equal(dockedChecklist(completed), null);

    // Completed checklist does not resurrect once a new turn starts with a new user prompt.
    const nextTurnAfterCompleted = fold(
      snapshot({
        busy: true,
        history: [
          prompt('Do it', 'p1'),
          {
            _tag: 'checklist',
            parentToolUseId: null,
            steps: [{ state: 'done', title: 'Done step' }],
          },
          prompt('Next task', 'p2'),
        ],
      }),
    );
    assert.equal(activeChecklist(nextTurnAfterCompleted), null);
    assert.equal(dockedChecklist(nextTurnAfterCompleted), null);

    // Incomplete checklist stays visible when idle, carries forward across new prompts, and
    // hides only when its version key is dismissed (reappearing on a newer checklist update).
    const activeIdle = fold(
      snapshot({
        busy: false,
        history: [
          prompt('Do it', 'p1'),
          {
            _tag: 'checklist',
            parentToolUseId: null,
            steps: [{ state: 'in_progress', title: 'Halfway' }],
          },
        ],
      }),
    );
    const entry = dockedChecklist(activeIdle);
    assert.notEqual(entry, null);
    assert.equal(entry?.steps.length, 1);
    assert.equal(dockedChecklist(activeIdle, entry?.key ?? null), null);

    const carriedForward = fold(
      snapshot({
        busy: true,
        history: [
          prompt('Do it', 'p1'),
          {
            _tag: 'checklist',
            parentToolUseId: null,
            steps: [{ state: 'in_progress', title: 'Halfway' }],
          },
          prompt('Keep going', 'p2'),
        ],
      }),
    );
    assert.deepEqual(dockedChecklist(carriedForward)?.steps, [
      { state: 'in_progress', title: 'Halfway' },
    ]);

    const updatedInNewTurn = fold(
      snapshot({
        busy: true,
        history: [
          prompt('Do it', 'p1'),
          {
            _tag: 'checklist',
            parentToolUseId: null,
            steps: [{ state: 'in_progress', title: 'Halfway' }],
          },
          prompt('Keep going', 'p2'),
          {
            _tag: 'checklist',
            parentToolUseId: null,
            steps: [{ state: 'in_progress', title: 'Updated task' }],
          },
        ],
      }),
    );
    const updatedEntry = dockedChecklist(updatedInNewTurn, entry?.key ?? null);
    assert.notEqual(updatedEntry, null);
    assert.equal(updatedEntry?.steps[0]?.title, 'Updated task');

    const empty = fold(snapshot({ busy: false, history: [] }));
    assert.equal(
      isChatEmpty({
        session: empty.session,
        transcriptLength: 0,
        checklist: null,
        outboxLength: 0,
      }),
      true,
    );
    assert.equal(
      isChatEmpty({
        session: empty.session,
        transcriptLength: 0,
        checklist: null,
        outboxLength: 1,
      }),
      false,
    );
  });

  test('meta prompts are hidden and skills read as slash commands', () => {
    const state = fold(
      snapshot({
        history: [
          { ...prompt('internal'), isMeta: true } as never,
          { ...prompt('go'), modifiers: [{ name: 'review' }] } as never,
        ],
      }),
    );
    const [user] = transcriptItems(state);
    assert.equal(user?.kind === 'user' && user.skills[0], '/review');
  });
});

test('the conveyor shows the newest three rows', () => {
  const state = fold(
    snapshot({ busy: true, history: ['a', 'b', 'c', 'd'].map((id) => toolCall(id)) }),
  );
  assert.deepEqual(
    conveyorWindow(groups(state)[0]!).map((row) => row.toolUseId),
    ['b', 'c', 'd'],
  );
});

test('formatDuration', () => {
  assert.equal(formatDuration(3_140), '3.1s');
  assert.equal(formatDuration(42_000), '42s');
  assert.equal(formatDuration(125_000), '2m 05s');
});

test('skill tool category orders between explore and write', () => {
  const state = fold(
    snapshot({
      history: [
        prompt('go', 'p1'),
        toolCall('c', 'cmd'),
        toolResult('c'),
        toolCall('w', 'write'),
        toolResult('w'),
        toolCall('s', 'skill'),
        toolResult('s'),
        toolCall('e', 'explore'),
        toolResult('e'),
      ],
    }),
  );
  const [group] = groups(state);
  assert.ok(group);
  assert.deepEqual(group.counts, { explore: 1, skill: 1, write: 1, cmd: 1 });
  assert.deepEqual(presentCategories(group), ['explore', 'skill', 'write', 'cmd']);
});

test('threadActivity derives sub-agent thinking and running tools identically to main thread', () => {
  const state = fold(snapshot({ busy: true }), {
    _tag: 'Entry',
    entry: { _tag: 'thinking', parentToolUseId: 'sub-1', summary: 'working', startedAt: 420 },
  });
  assert.ok(state.session);
  const items = threadItems(state, 'sub-1', true);
  assert.deepEqual(threadActivity(state.session, 'sub-1', items, true), {
    kind: 'thinking',
    since: 420,
    inferred: false,
  });
  assert.equal(threadActivity(state.session, 'sub-1', items, false), null);
  assert.deepEqual(composerStatus(state.session, transcriptItems(state)), {
    kind: 'thinking',
    since: null,
  });

  // Sub-thread running tool followed by a reply (non-last tool group) surfaces tool activity,
  // and sub-threads never surface the main-thread backgroundTasks banner.
  const withToolAndBg = fold(
    snapshot({
      busy: true,
      backgroundTasks: 2,
      history: [
        {
          _tag: 'toolCall',
          parentToolUseId: 'sub-1',
          toolUseId: 't-sub',
          name: 'Bash',
          input: '{"command":"pnpm test"}',
          truncated: false,
          category: 'cmd',
          summary: 'pnpm test',
          startedAt: 777,
        },
        { _tag: 'text', parentToolUseId: 'sub-1', text: 'Working on it.' },
      ],
    }),
  );
  assert.ok(withToolAndBg.session);
  const subItems = threadItems(withToolAndBg, 'sub-1', true);
  assert.deepEqual(threadActivity(withToolAndBg.session, 'sub-1', subItems, true), {
    kind: 'tool',
    summary: 'pnpm test',
    since: 777,
  });
  const idleSub = fold(snapshot({ busy: true, backgroundTasks: 2 }));
  assert.ok(idleSub.session);
  assert.deepEqual(threadActivity(idleSub.session, 'sub-1', [], true, 555), {
    kind: 'thinking',
    since: 555,
    inferred: true,
  });
  assert.deepEqual(threadActivity(idleSub.session, 'sub-1', [], true), {
    kind: 'thinking',
    since: null,
    inferred: true,
  });
  assert.equal(threadActivity(idleSub.session, 'sub-1', [], false), null);
});

test('composerStatus anchors background and inferred thinking to runtime timestamps, ignoring queued/steered follow-ups', () => {
  const singleSpawn = fold(
    snapshot({
      busy: true,
      spawns: [
        {
          id: 'bg-1',
          kind: 'subagent',
          title: 'Worker',
          subtitle: null,
          status: 'running',
          parentToolUseId: null,
          stretches: [{ state: 'running', startedAt: 2500 }],
          canReply: false,
          canStop: false,
        },
      ],
    }),
  );
  assert.equal(composerStatus(singleSpawn.session!, transcriptItems(singleSpawn))?.since, 2500);

  const countOnlySingle = fold(
    snapshot({
      busy: true,
      backgroundTasks: 1,
      backgroundTasksStartedAt: 4100,
    }),
  );
  assert.equal(
    composerStatus(countOnlySingle.session!, transcriptItems(countOnlySingle))?.since,
    4100,
  );

  const afterToolResult = fold(
    snapshot({
      busy: true,
      history: [
        prompt('Check', 'p1'),
        toolCall('t1', 'explore'),
        {
          _tag: 'toolResult',
          parentToolUseId: null,
          toolUseId: 't1',
          content: 'ok',
          truncated: false,
          isError: false,
          finishedAt: 9100,
        },
      ],
    }),
  );
  assert.deepEqual(composerStatus(afterToolResult.session!, transcriptItems(afterToolResult)), {
    kind: 'thinking',
    since: 1000,
  });

  // Steered or queued follow-up prompts do not hijack the active turn's start timestamp.
  const withQueuedFollowUp = fold(
    snapshot({
      busy: true,
      history: [
        prompt('Check', 'p1'),
        toolCall('t1', 'explore'),
        {
          _tag: 'toolResult',
          parentToolUseId: null,
          toolUseId: 't1',
          content: 'ok',
          truncated: false,
          isError: false,
          finishedAt: 9100,
        },
        {
          _tag: 'prompt',
          parentToolUseId: null,
          text: 'Also check tests',
          isMeta: false,
          delivery: 'queue',
          createdAt: 15_000,
        },
        {
          _tag: 'prompt',
          parentToolUseId: null,
          text: 'Focus on web first',
          isMeta: false,
          delivery: 'steer',
          createdAt: 16_000,
        },
      ],
    }),
  );
  assert.deepEqual(
    composerStatus(withQueuedFollowUp.session!, transcriptItems(withQueuedFollowUp)),
    { kind: 'thinking', since: 1000 },
  );
});

describe('composerStatus, activeTurnStartedAt, and settled turnDurationMs', () => {
  test('activeTurnStartedAt anchors to the current turn prompt timestamp and survives refresh', () => {
    const state = fold(
      snapshot({
        busy: true,
        history: [
          {
            _tag: 'prompt',
            parentToolUseId: null,
            text: 'Earlier turn',
            isMeta: false,
            createdAt: 1000,
          },
          { _tag: 'turnEnd', parentToolUseId: null, outcome: 'success', createdAt: 2000 },
          {
            _tag: 'prompt',
            parentToolUseId: null,
            text: 'Current turn',
            isMeta: false,
            createdAt: 5000,
          },
          {
            _tag: 'toolCall',
            parentToolUseId: null,
            toolUseId: 't1',
            name: 'Read',
            input: '{}',
            truncated: false,
            category: 'explore',
            summary: 'Read a.ts',
            startedAt: 5500,
          },
        ],
      }),
    );
    assert.equal(activeTurnStartedAt(state.session!), 5000);
    const items = transcriptItems(state);
    assert.deepEqual(composerStatus(state.session!, items), {
      kind: 'tool',
      toolUseId: 't1',
      summary: 'Read a.ts',
      category: 'explore',
      since: 5000,
      toolStartedAt: 5500,
    });
  });

  test('composerStatus reports background waiting, streaming reply, and hides when idle', () => {
    const waitingBg = fold(
      snapshot({
        busy: true,
        backgroundTasks: 1,
        backgroundTasksByKind: { shell: 1 },
        backgroundTasksStartedAt: 3000,
        history: [
          {
            _tag: 'prompt',
            parentToolUseId: null,
            text: 'Watch build',
            isMeta: false,
            createdAt: 2800,
          },
        ],
      }),
    );
    assert.deepEqual(composerStatus(waitingBg.session!, transcriptItems(waitingBg)), {
      kind: 'background',
      title: null,
      count: 1,
      byKind: { shell: 1, subagent: 0, workflow: 0, other: 0 },
      since: 2800,
    });

    const streaming = foldObservation(waitingBg, {
      _tag: 'TextDelta',
      parentToolUseId: null,
      delta: 'Done',
    });
    assert.deepEqual(composerStatus(streaming.session!, transcriptItems(streaming)), {
      kind: 'reply',
      since: 2800,
    });

    const idle = fold(snapshot({ busy: false }));
    assert.equal(composerStatus(idle.session!, transcriptItems(idle)), null);
  });

  test('attaches settled turnDurationMs only to the final reply of each settled turn', () => {
    const state = fold(
      snapshot({
        busy: false,
        history: [
          {
            _tag: 'prompt',
            parentToolUseId: null,
            text: 'Fix bug',
            isMeta: false,
            createdAt: 10_000,
          },
          {
            _tag: 'text',
            parentToolUseId: null,
            text: 'Checking files first.',
            createdAt: 12_000,
          },
          {
            _tag: 'text',
            parentToolUseId: null,
            text: 'Fixed.',
            createdAt: 18_500,
          },
          {
            _tag: 'turnEnd',
            parentToolUseId: null,
            outcome: 'success',
            createdAt: 19_200,
          },
        ],
      }),
    );
    const replies = transcriptItems(state).filter((item) => item.kind === 'reply');
    assert.equal(replies.length, 2);
    assert.equal(replies[0]?.turnDurationMs, null);
    assert.equal(replies[1]?.turnDurationMs, 9_200);
  });
});

describe('the swarm row', () => {
  const at = (anchorToolUseId: string | null) =>
    transcriptItems(
      foldObservation(
        initialChatState,
        snapshot({
          history: [
            toolCall('read', 'explore', 1_000),
            toolResult('read', false, 1_100),
            toolCall('swarm-1', 'cmd', 2_000),
            toolResult('swarm-1', false, 2_100),
            toolCall('swarm-2', 'cmd', 3_000),
            toolResult('swarm-2', false, 3_100),
          ],
          swarm: {
            title: null,
            anchorToolUseId,
            status: 'idle',
            working: false,
            span: { state: 'endUnknown', startedAt: null, lastSeenAt: null },
            members: [],
            messages: [],
          },
        }),
      ),
    ).map((item) =>
      item.kind === 'tools' ? item.rows.map((row) => row.toolUseId).join('+') : item.kind,
    );

  test('replaces the anchor call alone; later swarm calls stay tool rows', () => {
    assert.deepEqual(at('swarm-1'), ['read', 'swarm', 'swarm-2']);
  });

  test('without an anchor, or with one trimmed from the history, every call stays a tool row', () => {
    assert.deepEqual(at(null), ['read+swarm-1+swarm-2']);
    assert.deepEqual(at('gone'), ['read+swarm-1+swarm-2']);
  });
});
