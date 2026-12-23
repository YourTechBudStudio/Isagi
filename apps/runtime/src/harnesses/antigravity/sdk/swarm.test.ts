import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { Effect, Stream } from 'effect';

import { agyBrainPaths } from '../paths.js';
import type { AgyTranscriptStep } from '../transcript.js';
import { message, spawned, steps as writeSteps, withHome, writeJson } from './brain-testing.js';
import {
  hasPendingHighPriorityWake,
  readAntigravitySubagentStates,
  readAntigravitySwarm,
  watchAntigravityBrain,
  type AgyBrainEvent,
} from './brain-watch.js';
import {
  formatAntigravitySwarmToolCall,
  replayToHistory,
  replayToSpawns,
} from './fluidcast-transcript.js';
import { initialTurnState, step, type TurnInput, type TurnState } from './fluidcast-turn.js';
import {
  buildSwarmObservation,
  deriveSwarmMemberRawState,
  isDonePost,
  isSwarmTurnEnded,
  parseSwarmBoard,
  parseSwarmBoardTime,
  parseSwarmMembers,
  parseSwarmPlan,
  runningSwarmBackgroundCommands,
  stripDoneMarker,
  SwarmWaitingHold,
} from './swarm.js';

const ROOT = '00000000-0000-4000-8000-000000000001';
const W1 = '00000000-0000-4000-8000-000000000002';
const MON = '00000000-0000-4000-8000-000000000004';
const SUB1 = '00000000-0000-4000-8000-000000000005';
const SUB_UNDER_W1 = '00000000-0000-4000-8000-000000000006';

const mkStep = (overrides: Partial<AgyTranscriptStep> & { type: string }): AgyTranscriptStep => ({
  stepIndex: 0,
  status: 'DONE',
  source: 'MODEL',
  createdAt: 100_000,
  content: null,
  thinking: null,
  model: null,
  toolCalls: [],
  error: null,
  truncatedFields: [],
  ...overrides,
});

test('swarm parsing: members, control posts, torn board lines, local time conversion, missing plan, and [done] stripping', () => {
  const roster = parseSwarmMembers(
    JSON.stringify({
      title: 'Fix auth',
      members: {
        coordinator: { conversation_id: ROOT, model: 'gemini-pro' },
        alpha: { conversation_id: W1, killed: false, desired_model: 'gemini-flash' },
        bad: { conversation_id: '../escape', killed: false },
      },
    }),
  );
  assert.ok(roster);
  assert.equal(roster.title, 'Fix auth');
  assert.deepEqual(
    roster.members.map((m) => m.name),
    ['coordinator', 'alpha'],
  );

  // Board: control entry skipped, torn last line ignored, local time converted, [done] stripped outside code spans
  const boardRaw = [
    JSON.stringify({
      seq: 1,
      agent: 'coordinator',
      text: '@alpha please check auth',
      time: '2026-12-22 14:08:12',
      kind: 'brief',
    }),
    JSON.stringify({
      seq: 2,
      agent: 'coordinator',
      text: 'switched channel',
      time: '2026-12-22 14:08:13',
      control: { channel: 'dev' },
    }),
    JSON.stringify({
      seq: 3,
      agent: 'coordinator',
      text: '[done] Finished. Mentioned `[done]` in code.\n```\n[done] inside fence\n```',
      time: '2026-12-22 14:09:00',
    }),
    '{"seq":4,"agent":"alpha","text":"torn line',
  ].join('\n');

  const posts = parseSwarmBoard(boardRaw);
  assert.equal(posts.length, 2);
  assert.equal(posts[0]!.seq, 1);
  assert.equal(posts[0]!.at, parseSwarmBoardTime('2026-12-22 14:08:12'));
  assert.equal(posts[0]!.at, Date.parse('2026-12-22T14:08:12'));
  assert.equal(posts[1]!.seq, 3);
  assert.equal(isDonePost(posts[1]!.rawText), true);
  assert.equal(
    posts[1]!.text,
    'Finished. Mentioned `[done]` in code.\n```\n[done] inside fence\n```',
  );
  assert.equal(stripDoneMarker('@alpha **[done]** All set'), '@alpha All set');

  const plan = parseSwarmPlan(JSON.stringify({ tasks: { alpha: 'Check auth routes', beta: '' } }));
  assert.deepEqual(plan?.tasks, { alpha: 'Check auth routes' });
  assert.equal(parseSwarmPlan('not json'), null);

  // Unrecognized members.json shapes must return null rather than publishing a stuck-live swarm
  assert.equal(parseSwarmMembers('{}'), null);
  assert.equal(parseSwarmMembers(JSON.stringify({ version: 2, agents: [] })), null);
  assert.equal(parseSwarmMembers(JSON.stringify({ members: { coordinator: { id: 'x' } } })), null);
});

test('swarm working/waiting rules and precedence, background commands, and 1.5s hold hysteresis', () => {
  // 1. killed -> removed (immediate)
  assert.deepEqual(
    deriveSwarmMemberRawState({
      killed: true,
      steps: null,
      undelivered: [],
      forceCancelMs: null,
      processStartedAtMs: null,
      alive: true,
      nowMs: 200_000,
    }),
    { state: 'removed', immediate: true },
  );

  // 2. No transcript yet: working when alive, waiting when not alive
  assert.equal(
    deriveSwarmMemberRawState({
      killed: false,
      steps: null,
      undelivered: [],
      forceCancelMs: null,
      processStartedAtMs: null,
      alive: true,
      nowMs: 200_000,
    }).state,
    'working',
  );
  assert.deepEqual(
    deriveSwarmMemberRawState({
      killed: false,
      steps: null,
      undelivered: [],
      forceCancelMs: null,
      processStartedAtMs: null,
      alive: false,
      nowMs: 200_000,
    }),
    { state: 'waiting', immediate: true },
  );

  // 4. turnEnded: plain reply or swarm_wait DONE -> waiting; with running bg command -> working
  const endedSteps = [mkStep({ stepIndex: 1, type: 'PLANNER_RESPONSE', content: 'done' })];
  assert.equal(isSwarmTurnEnded(endedSteps), true);
  const waitSteps = [
    mkStep({
      stepIndex: 1,
      type: 'PLANNER_RESPONSE',
      toolCalls: [{ name: 'swarm_wait', args: {} }],
    }),
    mkStep({ stepIndex: 2, type: 'GENERIC', status: 'DONE' }),
  ];
  assert.equal(isSwarmTurnEnded(waitSteps), true);

  const bgSteps = [
    mkStep({
      stepIndex: 1,
      type: 'PLANNER_RESPONSE',
      toolCalls: [{ name: 'run_command', args: { CommandLine: 'pnpm test' } }],
    }),
    mkStep({
      stepIndex: 2,
      type: 'GENERIC',
      status: 'RUNNING',
      content: 'Tool is running as a background task with task id: task-1',
    }),
    mkStep({ stepIndex: 3, type: 'PLANNER_RESPONSE', content: 'waiting for tests' }),
  ];
  assert.deepEqual(runningSwarmBackgroundCommands(bgSteps, []), ['pnpm test']);
  assert.equal(
    deriveSwarmMemberRawState({
      killed: false,
      steps: bgSteps,
      undelivered: [],
      forceCancelMs: null,
      processStartedAtMs: null,
      alive: true,
      nowMs: 200_000,
    }).state,
    'working',
  );
  // Undelivered completion notice clears background command -> waiting
  assert.equal(
    deriveSwarmMemberRawState({
      killed: false,
      steps: bgSteps,
      undelivered: [
        {
          id: 'm1',
          sender: 'task-1',
          recipient: W1,
          priority: null,
          timestamp: 150_000,
          content: 'Task id "task-1" finished with result: ok',
          toolCall: null,
          isSystemStopNotice: false,
          isForceCancelNotice: false,
        },
      ],
      forceCancelMs: null,
      processStartedAtMs: null,
      alive: true,
      nowMs: 200_000,
    }).state,
    'waiting',
  );

  // 5. Unended turn: stale ERROR_MESSAGE > 15s -> waiting; force cancel <= stopMs -> immediate waiting
  const errSteps = [
    mkStep({ stepIndex: 1, type: 'ERROR_MESSAGE', createdAt: 100_000, error: 'boom' }),
  ];
  assert.equal(
    deriveSwarmMemberRawState({
      killed: false,
      steps: errSteps,
      undelivered: [],
      forceCancelMs: null,
      processStartedAtMs: null,
      alive: true,
      nowMs: 110_000,
    }).state,
    'working',
  );
  assert.equal(
    deriveSwarmMemberRawState({
      killed: false,
      steps: errSteps,
      undelivered: [],
      forceCancelMs: null,
      processStartedAtMs: null,
      alive: true,
      nowMs: 116_000,
    }).state,
    'waiting',
  );

  const openSteps = [
    mkStep({
      stepIndex: 1,
      type: 'PLANNER_RESPONSE',
      createdAt: 100_000,
      toolCalls: [{ name: 'read_file', args: {} }],
    }),
  ];
  assert.deepEqual(
    deriveSwarmMemberRawState({
      killed: false,
      steps: openSteps,
      undelivered: [],
      forceCancelMs: 100_000,
      processStartedAtMs: null,
      alive: true,
      nowMs: 100_500,
    }),
    { state: 'waiting', immediate: true },
  );

  // Hold hysteresis: working -> waiting held for 1500ms, bounce cancels hold, immediate skips hold
  const hold = new SwarmWaitingHold(1500);
  assert.equal(hold.resolve(W1, { state: 'working', immediate: false }, 1000), 'working');
  assert.equal(hold.resolve(W1, { state: 'waiting', immediate: false }, 2000), 'working');
  assert.equal(hold.resolve(W1, { state: 'waiting', immediate: false }, 3499), 'working');
  assert.equal(hold.resolve(W1, { state: 'working', immediate: false }, 3499), 'working');
  assert.equal(hold.resolve(W1, { state: 'waiting', immediate: false }, 4000), 'working');
  assert.equal(hold.resolve(W1, { state: 'waiting', immediate: false }, 5500), 'waiting');
  assert.equal(hold.resolve(W1, { state: 'working', immediate: false }, 6000), 'working');
  assert.equal(hold.resolve(W1, { state: 'waiting', immediate: true }, 6100), 'waiting');
});

test('swarm statuses: live, stopped (ignoring monitor step in same second), finished, and idle', () => {
  const roster = parseSwarmMembers(
    JSON.stringify({
      title: 'T',
      members: {
        coordinator: { conversation_id: ROOT },
        worker: { conversation_id: W1 },
        monitor: { conversation_id: MON },
      },
    }),
  )!;
  const endedAt = (ts: number) => [
    mkStep({ stepIndex: 1, type: 'PLANNER_RESPONSE', createdAt: ts, content: 'ok' }),
  ];
  const workingAt = (ts: number) => [
    mkStep({
      stepIndex: 1,
      type: 'PLANNER_RESPONSE',
      createdAt: ts,
      toolCalls: [{ name: 'read_file', args: {} }],
    }),
  ];

  // 1. live when worker is working
  const liveObs = buildSwarmObservation({
    roster,
    posts: [],
    plan: null,
    transcripts: new Map([
      [ROOT, endedAt(1000)],
      [W1, workingAt(2000)],
      [MON, endedAt(2000)],
    ]),
    rootInbox: [],
    memberInboxes: new Map(),
    undeliveredByConversation: new Map(),
    anchorToolUseId: 'call-1',
    alive: true,
    processStartedAtMs: null,
    nowMs: 3000,
    hold: new SwarmWaitingHold(0),
    skipHold: true,
  });
  assert.equal(liveObs.summary.status, 'live');
  assert.equal(liveObs.summary.working, true);
  assert.equal(liveObs.summary.members[0]!.startedAt, 2000);

  // 2. stopped when force cancel >= newest counted activity (even if monitor logged a step later/same second)
  const stoppedObs = buildSwarmObservation({
    roster,
    posts: [
      {
        seq: 1,
        author: 'coordinator',
        rawText: '@worker go',
        text: '@worker go',
        at: 1500,
        kind: 'brief',
        channel: 'main',
      },
      {
        seq: 2,
        author: 'monitor',
        rawText: 'ping',
        text: 'ping',
        at: 5000,
        kind: null,
        channel: 'main',
      },
    ],
    plan: null,
    transcripts: new Map([
      [ROOT, endedAt(2000)],
      [W1, endedAt(2000)],
      [MON, workingAt(5000)],
    ]),
    rootInbox: [
      {
        id: 'cancel-1',
        sender: 'system',
        recipient: ROOT,
        priority: 'MESSAGE_PRIORITY_LOW',
        timestamp: 2000,
        content:
          '[Notice] All your subagents and background tasks have been stopped due to user force cancellation.',
        toolCall: null,
        isSystemStopNotice: true,
        isForceCancelNotice: true,
      },
    ],
    memberInboxes: new Map(),
    undeliveredByConversation: new Map(),
    anchorToolUseId: 'call-1',
    alive: true,
    processStartedAtMs: null,
    nowMs: 6000,
    hold: new SwarmWaitingHold(0),
    skipHold: true,
  });
  assert.equal(stoppedObs.summary.status, 'stopped');
  assert.equal(stoppedObs.summary.working, false);

  // 3. finished when newest non-monitor post is coordinator's [done]
  const finishedObs = buildSwarmObservation({
    roster,
    posts: [
      {
        seq: 1,
        author: 'coordinator',
        rawText: '[done] All done',
        text: 'All done',
        at: 3000,
        kind: null,
        channel: 'main',
      },
      {
        seq: 2,
        author: 'monitor',
        rawText: 'still watching',
        text: 'still watching',
        at: 4000,
        kind: null,
        channel: 'main',
      },
    ],
    plan: null,
    transcripts: new Map([
      [ROOT, endedAt(2000)],
      [W1, endedAt(2000)],
      [MON, endedAt(4000)],
    ]),
    rootInbox: [],
    memberInboxes: new Map(),
    undeliveredByConversation: new Map(),
    anchorToolUseId: 'call-1',
    alive: true,
    processStartedAtMs: null,
    nowMs: 5000,
    hold: new SwarmWaitingHold(0),
    skipHold: true,
  });
  assert.equal(finishedObs.summary.status, 'finished');

  // 4. idle otherwise
  const idleObs = buildSwarmObservation({
    roster,
    posts: [
      {
        seq: 1,
        author: 'worker',
        rawText: 'waiting',
        text: 'waiting',
        at: 3000,
        kind: null,
        channel: 'main',
      },
    ],
    plan: null,
    transcripts: new Map([
      [ROOT, endedAt(2000)],
      [W1, endedAt(2000)],
      [MON, endedAt(2000)],
    ]),
    rootInbox: [],
    memberInboxes: new Map(),
    undeliveredByConversation: new Map(),
    anchorToolUseId: 'call-1',
    alive: true,
    processStartedAtMs: null,
    nowMs: 5000,
    hold: new SwarmWaitingHold(0),
    skipHold: true,
  });
  assert.equal(idleObs.summary.status, 'idle');
});

test('brain-watch excludes swarm members and their subagents, keeps ordinary subagents, fixes finished ordinary subagent grace read, and ignores board notices in wake check', async () => {
  await withHome(async (home) => {
    const paths = agyBrainPaths(ROOT, home);
    writeJson(paths.swarmMembers, {
      title: 'Hybrid',
      members: {
        coordinator: { conversation_id: ROOT },
        worker: { conversation_id: W1 },
      },
    });
    // Swarm worker W1 also has a subagent record under ROOT and spawns SUB_UNDER_W1
    spawned(home, ROOT, W1, 'call-swarm-1');
    spawned(home, W1, SUB_UNDER_W1, 'call-worker-sub');
    // Ordinary subagent SUB1 under ROOT: replied once, got a follow-up dispatch, and finished with a terminal step
    spawned(home, ROOT, SUB1, 'call-ord-1');
    const subReplyId = message(home, {
      inbox: ROOT,
      sender: SUB1,
      timestamp: '2026-12-22T10:00:01Z',
    });
    writeJson(paths.readMarkers, { [subReplyId]: true });
    message(home, { inbox: SUB1, sender: ROOT, timestamp: '2026-12-22T10:00:02Z' });
    writeSteps(home, SUB1, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-22T10:00:03Z',
        content: 'Ack',
        tool_calls: [],
      },
    ]);

    // Unread swarm board notice in root inbox must NOT trigger hasPendingHighPriorityWake
    const boardNoticeId = '00000000-0000-4000-8000-000000000999';
    writeJson(join(paths.messages, `${boardNoticeId}.json`), {
      id: boardNoticeId,
      recipient: ROOT,
      sender: 'system',
      priority: 'MESSAGE_PRIORITY_HIGH',
      timestamp: '2026-12-22T10:00:05Z',
      content: '[swarm] new board message #1',
    });

    const states = await Effect.runPromise(readAntigravitySubagentStates(ROOT, { home }));
    assert.deepEqual(
      states.map((s) => [s.conversationId, s.status]),
      [[SUB1, 'completed']],
    );

    const wakePending = await Effect.runPromise(hasPendingHighPriorityWake(ROOT, { home }));
    assert.equal(wakePending, false);

    // Watch emits SwarmSnapshot before SwarmMemberSteps, and never publishes W1 or SUB_UNDER_W1 as subagents
    writeSteps(home, W1, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-22T10:00:04Z',
        content: 'Worker output',
        tool_calls: [],
      },
    ]);
    mkdirSync(dirname(paths.swarmBoard), { recursive: true });
    appendFileSync(
      paths.swarmBoard,
      `${JSON.stringify({ seq: 1, agent: 'worker', text: 'hello', time: '2026-12-22 10:00:04' })}\n`,
    );

    const events = await Effect.runPromise(
      watchAntigravityBrain(ROOT, { home, pollIntervalMs: 10, swarmWaitingHoldMs: 0 }).pipe(
        Stream.take(4),
        Stream.runCollect,
      ),
    );
    const list = [...events] as AgyBrainEvent[];
    const swarmIdx = list.findIndex((e) => e._tag === 'SwarmSnapshot');
    const memberStepsIdx = list.findIndex((e) => e._tag === 'SwarmMemberSteps');
    assert.ok(
      swarmIdx >= 0 && memberStepsIdx > swarmIdx,
      'SwarmSnapshot must precede SwarmMemberSteps',
    );
    const subEv = list.find((e) => e._tag === 'Subagents');
    assert.ok(subEv && subEv._tag === 'Subagents');
    assert.deepEqual(
      subEv.subagents.map((s) => s.conversationId),
      [SUB1],
    );

    // Restart read rebuilds swarm with alive=false (waiting)
    const attached = await Effect.runPromise(
      readAntigravitySwarm(ROOT, { home, anchorToolUseId: 'call-swarm-1', alive: false }),
    );
    assert.ok(attached);
    assert.equal(attached.observation.summary.anchorToolUseId, 'call-swarm-1');
    assert.equal(attached.observation.summary.members[0]!.state, 'waiting');
    assert.equal(attached.membersWithSteps.length, 1);
  });
});

test('turn reducer: worker calls after settling ignored, coordinator wake ends on transcript wait or force cancel, and swarm tools stay plain rows', () => {
  assert.deepEqual(formatAntigravitySwarmToolCall('swarm', { action: 'add', name: 'worker-1' }), {
    category: 'cmd',
    summary: 'Add @worker-1',
  });
  assert.deepEqual(formatAntigravitySwarmToolCall('swarm', { action: 'title', title: 'Audit' }), {
    category: 'cmd',
    summary: 'Set swarm title: Audit',
  });
  assert.deepEqual(formatAntigravitySwarmToolCall('post_message', { text: '@worker-1 hi' }), {
    category: 'cmd',
    summary: 'Post to @worker-1',
  });
  assert.deepEqual(formatAntigravitySwarmToolCall('read_board', {}), {
    category: 'explore',
    summary: 'Read swarm board',
  });
  assert.deepEqual(formatAntigravitySwarmToolCall('swarm_wait', {}), {
    category: 'explore',
    summary: 'Wait for swarm',
  });

  // No spawn created for `swarm` calls on replay
  const updates = [
    {
      kind: 'tool_call' as const,
      toolCall: {
        toolCallId: 'swarm-call-1',
        name: 'swarm',
        rawInput: { action: 'title', title: 'My Swarm' },
        status: 'completed',
      },
    },
  ];
  assert.equal(replayToSpawns(updates).length, 0);
  const replayed = replayToHistory({
    rootSessionId: ROOT,
    updates,
    subagents: [],
    swarmMembers: [
      {
        conversationId: W1,
        steps: [mkStep({ stepIndex: 1, type: 'PLANNER_RESPONSE', content: 'Worker log' })],
      },
    ],
  });
  assert.equal(
    replayed.some((e) => e._tag === 'status' && e.text.includes('could not be placed')),
    false,
  );
  assert.equal(
    replayed.some((e) => e._tag === 'text' && e.parentToolUseId === W1 && e.text === 'Worker log'),
    true,
  );

  // Live turn: settled session with swarm ignores worker `<W1>:call-1` and `SwarmMemberSteps`
  const roster = parseSwarmMembers(
    JSON.stringify({
      title: 'Live',
      members: { coordinator: { conversation_id: ROOT }, worker: { conversation_id: W1 } },
    }),
  )!;
  const makeObs = (
    coordState: 'working' | 'waiting',
    coordStep: number,
    cancelMs: number | null = null,
  ) =>
    buildSwarmObservation({
      roster,
      posts: [],
      plan: null,
      transcripts: new Map([
        [
          ROOT,
          [
            mkStep({
              stepIndex: coordStep,
              type: 'PLANNER_RESPONSE',
              createdAt: 1000,
              ...(coordState === 'working'
                ? { toolCalls: [{ name: 'read_file', args: {} }] }
                : { content: 'done' }),
            }),
          ],
        ],
        [
          W1,
          [mkStep({ stepIndex: 1, type: 'PLANNER_RESPONSE', createdAt: 1000, content: 'sleep' })],
        ],
      ]),
      rootInbox:
        cancelMs === null
          ? []
          : [
              {
                id: 'c1',
                sender: 'system',
                recipient: ROOT,
                priority: 'MESSAGE_PRIORITY_LOW',
                timestamp: cancelMs,
                content:
                  '[Notice] All your subagents and background tasks have been stopped due to user force cancellation.',
                toolCall: null,
                isSystemStopNotice: true,
                isForceCancelNotice: true,
              },
            ],
      memberInboxes: new Map(),
      undeliveredByConversation: new Map(),
      anchorToolUseId: null,
      alive: true,
      processStartedAtMs: null,
      nowMs: 2000,
      hold: new SwarmWaitingHold(0),
      skipHold: true,
    });

  let state: TurnState = initialTurnState({ rootSessionId: ROOT, settled: true });
  const run = (input: TurnInput, nowMs = 5000) => {
    const [next, outs] = step(state, input, nowMs);
    state = next;
    return outs;
  };

  // Seed swarm observation with coordinator ended at step 5
  run({ _tag: 'Brain', event: { _tag: 'SwarmSnapshot', observation: makeObs('waiting', 5) } });
  assert.equal(state.settled, true);
  assert.equal(state.lastCoordinatorEndStep, 5);

  // Worker tool call on root ACP stream must NOT wake the chat or emit any entry
  const workerCallOuts = run({
    _tag: 'Update',
    update: {
      kind: 'tool_call',
      toolCall: { toolCallId: `${W1}:call-99`, name: 'read_file', status: 'in_progress' },
    },
  });
  assert.equal(workerCallOuts.length, 0);
  assert.equal(state.wakeReply, false);
  assert.equal(state.settled, true);

  // Worker transcript steps emit under parentToolUseId = W1 without flipping settled to false
  const memberStepOuts = run({
    _tag: 'Brain',
    event: {
      _tag: 'SwarmMemberSteps',
      conversationId: W1,
      steps: [mkStep({ stepIndex: 2, type: 'PLANNER_RESPONSE', content: 'woke up' })],
      rebased: false,
    },
  });
  assert.equal(
    memberStepOuts.some((o) => o._tag === 'Entry' && o.entry.parentToolUseId === W1),
    true,
  );
  assert.equal(state.settled, true);

  // Coordinator wakes up -> usage_update must NOT end wakeReply while swarm exists
  run(
    { _tag: 'Update', update: { kind: 'agent_message_chunk', text: 'Checking in', content: null } },
    10_000,
  );
  assert.equal(state.wakeReply, true);
  assert.equal(state.settled, false);
  const usageOuts = run(
    { _tag: 'Update', update: { kind: 'usage_update', used: 100, size: 1000 } },
    10_100,
  );
  assert.equal(state.wakeReply, true);
  assert.equal(
    usageOuts.some((o) => o._tag === 'CheckUpstream'),
    false,
  );

  // Stale transcript (step 5) does not end wakeReply immediately (wake grace already armed); new step 6 waiting DOES end wakeReply
  run(
    { _tag: 'Brain', event: { _tag: 'SwarmSnapshot', observation: makeObs('waiting', 5) } },
    10_200,
  );
  assert.equal(state.wakeReply, true);
  assert.ok(state.activeWakeGrace > 0);
  const wakeEndOuts = run(
    { _tag: 'Brain', event: { _tag: 'SwarmSnapshot', observation: makeObs('waiting', 6) } },
    10_500,
  );
  assert.equal(state.wakeReply, false);
  assert.equal(
    wakeEndOuts.some((o) => o._tag === 'CheckUpstream'),
    true,
  );

  // Force cancellation during a wake closes wakeReply immediately even at the same step index
  run({ _tag: 'UpstreamChecked', check: state.lastCheck, attempt: 0, error: null }, 10_600);
  run(
    { _tag: 'GraceElapsed', grace: state.activeGrace, wakePending: false, unfinishedSubagents: [] },
    11_600,
  );
  assert.equal(state.settled, true);
  run(
    {
      _tag: 'Update',
      update: { kind: 'agent_message_chunk', text: 'Waking again', content: null },
    },
    20_000,
  );
  assert.equal(state.wakeReply, true);
  const cancelWakeOuts = run(
    { _tag: 'Brain', event: { _tag: 'SwarmSnapshot', observation: makeObs('waiting', 6, 20_500) } },
    20_600,
  );
  assert.equal(state.wakeReply, false);
  assert.equal(
    cancelWakeOuts.some((o) => o._tag === 'CheckUpstream'),
    true,
  );

  // Late coordinator updates after transcript end was already seen all close via bounded WakeGraceElapsed
  const lateCases: ReadonlyArray<{
    readonly label: string;
    readonly updates: ReadonlyArray<Extract<TurnInput, { _tag: 'Update' }>['update']>;
  }> = [
    {
      label: 'text, then usage',
      updates: [
        { kind: 'agent_message_chunk', text: 'Late chunk', content: null },
        { kind: 'usage_update', used: 120, size: 1000 },
      ],
    },
    {
      label: 'text only',
      updates: [{ kind: 'agent_message_chunk', text: 'Lone late text', content: null }],
    },
    {
      label: 'thought only',
      updates: [{ kind: 'agent_thought_chunk', text: 'Lone thought', content: null }],
    },
    {
      label: 'tool call only',
      updates: [
        {
          kind: 'tool_call',
          toolCall: { toolCallId: 'late-tool-1', name: 'read_file', status: 'in_progress' },
        },
      ],
    },
    {
      label: 'text, usage, text',
      updates: [
        { kind: 'agent_message_chunk', text: 'Part 1', content: null },
        { kind: 'usage_update', used: 130, size: 1000 },
        { kind: 'agent_message_chunk', text: 'Part 2', content: null },
      ],
    },
  ];

  let clock = 30_000;
  for (const tc of lateCases) {
    // Ensure settled before each case
    if (!state.settled) {
      run({ _tag: 'UpstreamChecked', check: state.lastCheck, attempt: 0, error: null }, clock);
      run(
        {
          _tag: 'GraceElapsed',
          grace: state.activeGrace,
          wakePending: false,
          unfinishedSubagents: [],
        },
        clock + 1000,
      );
      clock += 2000;
    }
    assert.equal(state.settled, true, `${tc.label}: should start settled`);
    let lastWakeGrace = 0;
    for (const u of tc.updates) {
      const outs = run({ _tag: 'Update', update: u }, (clock += 100));
      for (const o of outs) {
        if (o._tag === 'StartWakeGrace') lastWakeGrace = o.wakeGrace;
      }
    }
    assert.equal(state.wakeReply, true, `${tc.label}: wake should open`);
    assert.ok(lastWakeGrace > 0, `${tc.label}: should arm StartWakeGrace`);
    const wakeElapsedOuts = run(
      { _tag: 'WakeGraceElapsed', wakeGrace: lastWakeGrace },
      (clock += 2000),
    );
    assert.equal(state.wakeReply, false, `${tc.label}: wake should close on WakeGraceElapsed`);
    assert.equal(
      wakeElapsedOuts.some((o) => o._tag === 'CheckUpstream'),
      true,
      `${tc.label}: should check upstream`,
    );
    run(
      { _tag: 'UpstreamChecked', check: state.lastCheck, attempt: 0, error: null },
      (clock += 100),
    );
    run(
      {
        _tag: 'GraceElapsed',
        grace: state.activeGrace,
        wakePending: false,
        unfinishedSubagents: [],
      },
      (clock += 1000),
    );
    assert.equal(state.settled, true, `${tc.label}: should settle`);
  }
});

test('watchAntigravityBrain: rejects unrecognized members.json and uses dynamic processStartedAtMs across relaunches', async () => {
  await withHome(async (home) => {
    const paths = agyBrainPaths(ROOT, home);
    writeJson(paths.swarmMembers, { version: 2, agents: [] });

    const invalidEvents = await Effect.runPromise(
      watchAntigravityBrain(ROOT, { home, pollIntervalMs: 10 }).pipe(
        Stream.take(1),
        Stream.runCollect,
      ),
    );
    assert.equal(
      [...invalidEvents].some((e) => e._tag === 'SwarmSnapshot'),
      false,
      'unrecognized members.json must not publish a swarm',
    );

    // Dynamic processStartedAtMs: agent cut off before relaunch becomes waiting once relaunch time advances
    let processStart = 1000;
    writeJson(paths.swarmMembers, {
      title: 'Relaunch test',
      members: {
        coordinator: { conversation_id: ROOT },
        worker: { conversation_id: W1 },
      },
    });
    writeSteps(home, ROOT, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(5000).toISOString(),
        content: 'done',
        tool_calls: [],
      },
    ]);
    writeSteps(home, W1, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(5000).toISOString(),
        content: 'running tool',
        tool_calls: [{ name: 'read_file', args: {} }],
      },
    ]);

    const seen: AgyBrainEvent[] = [];
    await Effect.runPromise(
      watchAntigravityBrain(ROOT, {
        home,
        pollIntervalMs: 10,
        swarmWaitingHoldMs: 0,
        getProcessStartedAtMs: () => processStart,
        now: () => 10_000,
      }).pipe(
        Stream.tap((ev) =>
          Effect.sync(() => {
            seen.push(ev);
            if (ev._tag === 'SwarmSnapshot' && ev.observation?.summary.working) {
              processStart = 6000;
            }
          }),
        ),
        Stream.takeUntil(
          (ev) => ev._tag === 'SwarmSnapshot' && ev.observation?.summary.working === false,
        ),
        Stream.runDrain,
      ),
    );
    const snapshots = seen.filter((e) => e._tag === 'SwarmSnapshot');
    assert.equal(snapshots[0]?.observation?.summary.working, true);
    assert.equal(snapshots.at(-1)?.observation?.summary.working, false);
  });
});
