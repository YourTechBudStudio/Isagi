import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { Effect, Stream } from 'effect';

import type { LiveSdkEntry } from '../../drivers/sdk/index.js';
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
  childStepsToEntries,
  formatAntigravitySwarmToolCall,
  initialChildSteps,
  replayToHistory,
  replayToSpawns,
} from './fluidcast-transcript.js';
import { initialTurnState, step, type TurnInput, type TurnState } from './fluidcast-turn.js';
import {
  buildSwarmObservation,
  deriveSwarmMemberRawState,
  isDonePost,
  isSwarmTurnEnded,
  latestSwarmStretchStart,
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

const planner = (createdAt: number, calls: readonly string[] = []) =>
  mkStep({
    type: 'PLANNER_RESPONSE',
    createdAt,
    toolCalls: calls.map((name) => ({ name, args: {} })),
  });
/** A result agy wrote with its tool's start and end; `endedAt` null is one that never recorded an end. */
const result = (createdAt: number, status = 'DONE', endedAt: number | null = createdAt) =>
  mkStep({
    type: 'GENERIC',
    createdAt,
    status,
    content:
      endedAt === null
        ? null
        : `Created At: ${new Date(createdAt).toISOString()}\nCompleted At: ${new Date(endedAt).toISOString()}\nok`,
  });
const wake = (createdAt: number) =>
  mkStep({ type: 'SYSTEM_MESSAGE', source: 'SYSTEM', createdAt, content: 'new board message' });

test('stretch start: a wake after a long sleep, an ended turn, a Stop or restart, and agreement with isSwarmTurnEnded', () => {
  const asleep = [
    planner(1000, ['read_file']),
    result(2000),
    planner(3000, ['swarm_wait']),
    result(4000),
  ];
  // An ended turn still reports its own start: the hold and a background command both need it.
  assert.equal(latestSwarmStretchStart(asleep, 0), 1000);
  // A second result past the end stays with that turn.
  assert.equal(latestSwarmStretchStart([...asleep, result(5000)], 0), 1000);
  // Ten minutes later the board wakes it: the sleep is not work.
  const woken = [...asleep, wake(604_000), planner(605_000, ['read_file'])];
  assert.equal(latestSwarmStretchStart(woken, 0), 604_000);
  // Stopped or restarted mid-turn: that turn never ended, so the next step opens a new stretch.
  const cutOff = [planner(1000, ['read_file']), result(2000), planner(9000, ['read_file'])];
  assert.equal(latestSwarmStretchStart(cutOff, 2000), 9000);
  assert.equal(latestSwarmStretchStart(cutOff.slice(0, 2), 2000), null);
  assert.equal(latestSwarmStretchStart([], 0), null);
  assert.equal(latestSwarmStretchStart([mkStep({ type: 'USER_INPUT', createdAt: null })], 0), null);

  // Every boundary the pass finds is one `isSwarmTurnEnded` finds on the same prefix.
  const all = [...woken, result(606_000), planner(607_000), wake(700_000), planner(701_000)];
  for (let length = 1; length <= all.length; length += 1) {
    let expected = all[0]!.createdAt;
    for (let at = 1; at < length; at += 1) {
      if (all[at]!.type !== 'GENERIC' && isSwarmTurnEnded(all.slice(0, at))) {
        expected = all[at]!.createdAt;
      }
    }
    assert.equal(latestSwarmStretchStart(all.slice(0, length), 0), expected, `prefix ${length}`);
  }
});

test('members publish the brief that names them and a start time only while working, steady through the hold', () => {
  const roster = parseSwarmMembers(
    JSON.stringify({
      title: 'T',
      members: {
        coordinator: { conversation_id: ROOT },
        'api-1': { conversation_id: W1 },
        stray: { conversation_id: MON },
      },
    }),
  )!;
  const hold = new SwarmWaitingHold(1500);
  const observe = (
    steps: readonly AgyTranscriptStep[],
    nowMs: number,
    processStartedAtMs: number | null = null,
  ) =>
    buildSwarmObservation({
      roster,
      posts: [
        {
          seq: 3,
          author: 'coordinator',
          rawText: '@api split the work',
          text: '@api split the work',
          at: 900,
          kind: 'brief',
          channel: 'main',
        },
      ],
      plan: null,
      transcripts: new Map([[W1, steps]]),
      rootInbox: [],
      memberInboxes: new Map(),
      undeliveredByConversation: new Map(),
      anchorToolUseId: null,
      alive: true,
      processStartedAtMs,
      nowMs,
      hold,
    }).summary.members;

  const open = [planner(1000, ['read_file'])];
  const ended = [...open, result(2000), planner(3000)];
  const [api, stray] = observe(open, 1000);
  assert.deepEqual([api!.name, api!.briefSeq, api!.workingSince], ['api-1', 3, 1000]);
  // Starting, with no transcript: working, but no time to report.
  assert.deepEqual([stray!.state, stray!.briefSeq, stray!.workingSince], ['working', null, null]);

  const held = observe(ended, 3000)[0]!;
  assert.deepEqual([held.state, held.workingSince], ['working', 1000]);
  const settled = observe(ended, 4600)[0]!;
  assert.deepEqual([settled.state, settled.workingSince], ['waiting', null]);
  const resumed = observe([...ended, wake(9000)], 9000, 5000)[0]!;
  assert.deepEqual([resumed.state, resumed.workingSince], ['working', 9000]);
});

test("a member's log keeps the call that started its own sub-agent as a tool row", () => {
  const history = replayToHistory({
    rootSessionId: ROOT,
    updates: [],
    subagents: [],
    swarmMembers: [{ conversationId: W1, steps: [planner(1000, ['invoke_subagent'])] }],
  });
  const call = history.find((entry) => entry._tag === 'toolCall');
  assert.ok(call?._tag === 'toolCall');
  assert.equal(call.spawnId, undefined);
});

test("a member's log ends each turn, across batches, so its sleep is not read as work", () => {
  const child = { conversationId: W1, parentToolUseId: W1, swarmMember: true };
  const ends = (entries: readonly LiveSdkEntry[]) =>
    entries.flatMap((entry) => (entry._tag === 'turnEnd' ? [entry.createdAt] : []));
  // The wait's own result ends the turn, and only once every call beside it is answered.
  const [state, opening] = childStepsToEntries(
    initialChildSteps,
    [planner(1000, ['swarm_wait', 'read_file']), result(2000)],
    child,
  );
  assert.deepEqual(ends(opening), []);
  const [after, rest] = childStepsToEntries(state, [result(3000)], child);
  assert.deepEqual(rest.at(-1), {
    _tag: 'turnEnd',
    parentToolUseId: W1,
    outcome: 'success',
    createdAt: 3000,
  });
  // A failed wait, or work without one, goes on; a reply with no calls ends the turn.
  const [, later] = childStepsToEntries(
    after,
    [
      planner(9000, ['swarm_wait']),
      result(9100, 'ERROR'),
      planner(9200, []),
      planner(9300, ['read_file']),
    ],
    child,
  );
  assert.deepEqual(ends(later), [9200]);
  // An ordinary sub-agent's thread has no such ends.
  const [, ordinary] = childStepsToEntries(initialChildSteps, [planner(1000, [])], {
    conversationId: W1,
    parentToolUseId: W1,
  });
  assert.deepEqual(ends(ordinary), []);
});

test('a call cut off by a Stop gets no later result, and its turn closes at its own last step', () => {
  const child = { conversationId: W1, parentToolUseId: W1, swarmMember: true };
  const at = (stepIndex: number, value: AgyTranscriptStep) => ({ ...value, stepIndex });
  // The shape of a recorded worker: stopped inside a command, then woken 14 minutes later.
  const steps = [
    at(1, planner(1000, ['read_file'])),
    at(2, result(2000)),
    at(3, planner(3000, ['run_command'])),
    at(5, wake(840_000)),
    at(6, planner(841_000, ['read_board'])),
    at(7, result(842_000)),
    at(8, planner(843_000, ['post_message', 'swarm_wait'])),
    at(9, result(844_000)),
    at(10, result(845_000)),
  ];
  const outline = (entries: readonly LiveSdkEntry[]) =>
    entries.flatMap((entry) =>
      entry._tag === 'toolResult'
        ? [`${entry.toolUseId.slice(W1.length + 1)} ${entry.finishedAt}`]
        : entry._tag === 'turnEnd'
          ? [`${entry.outcome} ${entry.createdAt}`]
          : [],
    );
  const expected = [
    '1:0 2000',
    'interrupted 3000',
    '6:0 842000',
    '8:0 844000',
    '8:1 845000',
    'success 845000',
  ];
  const [, whole] = childStepsToEntries(initialChildSteps, steps, child);
  assert.deepEqual(outline(whole), expected);
  for (let cut = 1; cut < steps.length; cut += 1) {
    const [state, before] = childStepsToEntries(initialChildSteps, steps.slice(0, cut), child);
    const [, after] = childStepsToEntries(state, steps.slice(cut), child);
    assert.deepEqual(outline([...before, ...after]), expected, `split at ${cut}`);
  }
  // An ordinary sub-agent's results stay with their calls too, without turn ends.
  const [, ordinary] = childStepsToEntries(initialChildSteps, steps, {
    conversationId: W1,
    parentToolUseId: W1,
  });
  assert.deepEqual(
    outline(ordinary),
    expected.filter((line) => line.includes(':')),
  );
});

test('a cancelled call never reads as done: a Stop cuts its turn off, and it failed if the agent carried on', () => {
  const child = { conversationId: W1, parentToolUseId: W1, swarmMember: true };
  const at = (stepIndex: number, value: AgyTranscriptStep) => ({ ...value, stepIndex });
  const outline = (entries: readonly LiveSdkEntry[]) =>
    entries.flatMap((entry) =>
      entry._tag === 'toolResult'
        ? [`${entry.toolUseId.slice(W1.length + 1)} ${entry.isError ? 'failed' : 'ok'}`]
        : entry._tag === 'turnEnd'
          ? [`${entry.outcome} ${entry.createdAt}`]
          : [],
    );
  const check = (steps: readonly AgyTranscriptStep[], expected: readonly string[]) => {
    for (let cut = 0; cut < steps.length; cut += 1) {
      const [state, before] = childStepsToEntries(initialChildSteps, steps.slice(0, cut), child);
      const [, after] = childStepsToEntries(state, steps.slice(cut), child);
      assert.deepEqual(outline([...before, ...after]), expected, `split at ${cut}`);
    }
  };
  // The recorded shape of a Stop: the running command gets a `CANCELED` result, then a later wake.
  const stopped = [
    at(1, planner(1000, ['read_board', 'run_command'])),
    at(2, result(2000)),
    at(3, result(3000, 'CANCELED')),
  ];
  check(stopped, ['1:0 ok']);
  check(
    [
      ...stopped,
      at(4, wake(50_000)),
      at(5, planner(51_000, ['read_board'])),
      at(6, result(52_000)),
    ],
    ['1:0 ok', 'interrupted 3000', '5:0 ok'],
  );
  // Only the command was cancelled: the model answers it in the same turn.
  check(
    [...stopped, at(4, planner(4000, ['swarm_wait'])), at(5, result(5000))],
    ['1:0 ok', '1:1 failed', '4:0 ok', 'success 5000'],
  );

  // A command handed to the background, as every Stop during a longer command leaves it.
  const systemMessage = (createdAt: number, sender: string, content: string) =>
    mkStep({
      type: 'SYSTEM_MESSAGE',
      source: 'SYSTEM',
      createdAt,
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=t sender=${sender} priority=MESSAGE_PRIORITY_LOW content=${content}\n</SYSTEM_MESSAGE>`,
    });
  const task = `${W1}/task-2`;
  const handedOver = [
    at(1, planner(1000, ['run_command'])),
    at(2, {
      ...result(2000, 'RUNNING'),
      content: `Tool is running as a background task with task id: ${task}\nTask Description: x`,
    }),
  ];
  const woken = [at(5, planner(51_000, ['read_board'])), at(6, result(52_000))];
  const cancelled = `Task id "${task}" was canceled with result:\nTool execution was canceled`;
  const restarted =
    '[Notice] All your subagents and background tasks have been stopped due to server restart.';
  for (const [sender, content] of [
    [task, cancelled],
    ['system', restarted],
  ] as const) {
    check(
      [
        ...handedOver,
        at(3, systemMessage(50_000, 'system', '[swarm] new board message #3')),
        at(4, systemMessage(50_000, sender, content)),
        ...woken,
      ],
      ['interrupted 2000', '5:0 ok'],
    );
  }
  // The agent went on while the command ran, so a later cancellation is not this turn's end.
  check(
    [
      ...handedOver,
      at(3, planner(3000, ['swarm_wait'])),
      at(4, result(4000)),
      at(5, systemMessage(50_000, task, cancelled)),
    ],
    ['1:0 ok', '3:0 ok', 'success 4000'],
  );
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
  assert.equal(liveObs.summary.span.state, 'running');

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
  assert.partialDeepStrictEqual(finishedObs.summary.span, { state: 'ended', endedAt: 3000 });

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
  assert.partialDeepStrictEqual(idleObs.summary.span, { state: 'ended', endedAt: 3000 });
});

test("a swarm's span ends with the swarm, not with the chat that goes on after it, and a cut-off one has no end", () => {
  const roster = parseSwarmMembers(
    JSON.stringify({
      title: 'T',
      members: { coordinator: { conversation_id: ROOT }, worker: { conversation_id: W1 } },
    }),
  )!;
  const spanOf = (input: {
    readonly root: readonly AgyTranscriptStep[];
    readonly worker: readonly AgyTranscriptStep[];
    readonly done: boolean;
    readonly alive: boolean;
    readonly nowMs: number;
    readonly stops?: readonly (readonly [at: number, cancelled: boolean])[];
  }) => {
    const post = (seq: number, rawText: string, at: number) => ({
      seq,
      author: 'coordinator',
      rawText,
      text: rawText,
      at,
      kind: null,
      channel: 'main',
    });
    return buildSwarmObservation({
      roster,
      posts: [post(1, '@worker go', 1000), ...(input.done ? [post(2, '[done] ok', 5000)] : [])],
      plan: null,
      transcripts: new Map([
        [ROOT, input.root],
        [W1, input.worker],
      ]),
      rootInbox: (input.stops ?? []).map(([timestamp, isForceCancelNotice]) => ({
        id: `stop-${timestamp}`,
        sender: 'system',
        recipient: ROOT,
        priority: 'MESSAGE_PRIORITY_LOW',
        timestamp,
        content: '[Notice] All your subagents and background tasks have been stopped.',
        toolCall: null,
        isSystemStopNotice: true,
        isForceCancelNotice,
      })),
      memberInboxes: new Map(),
      undeliveredByConversation: new Map(),
      anchorToolUseId: 'call-1',
      alive: input.alive,
      processStartedAtMs: null,
      nowMs: input.nowMs,
      hold: new SwarmWaitingHold(0),
      skipHold: true,
    }).summary.span;
  };
  const chatWentOn = { root: [planner(900_000, ['read_file'])], worker: [planner(4000)] };
  assert.deepEqual(spanOf({ ...chatWentOn, done: true, alive: true, nowMs: 900_500 }), {
    state: 'ended',
    startedAt: 1000,
    endedAt: 5000,
  });
  // A Stop in the chat hours after the agents finished is not the swarm's.
  const finished = { root: [planner(1500)], worker: [planner(4000)], done: false, alive: true };
  assert.deepEqual(spanOf({ ...finished, stops: [[7_201_000, true]], nowMs: 7_202_000 }), {
    state: 'ended',
    startedAt: 1000,
    endedAt: 4000,
  });
  const cutOff = { root: [planner(1500)], worker: [planner(3000, ['run_command'])] };
  for (const nowMs of [10_000, 90_000_000]) {
    assert.deepEqual(spanOf({ ...cutOff, done: false, alive: false, nowMs }), {
      state: 'endUnknown',
      startedAt: 1000,
      lastSeenAt: 3000,
    });
  }
  const stoppedAt = (stops: readonly (readonly [number, boolean])[], worker = cutOff.worker) =>
    spanOf({ ...cutOff, worker, done: false, alive: true, stops, nowMs: 90_000_000 });
  const cancelled = { state: 'ended', startedAt: 1000, endedAt: 5000 };
  assert.deepEqual(stoppedAt([[5000, true]]), cancelled);
  // The first Stop ended it, not a later one; and after a restart there was nothing left to stop.
  assert.deepEqual(
    stoppedAt([
      [5000, true],
      [7_201_000, true],
    ]),
    cancelled,
  );
  assert.deepEqual(
    stoppedAt([
      [5000, false],
      [7_201_000, true],
    ]),
    {
      state: 'endUnknown',
      startedAt: 1000,
      lastSeenAt: 3000,
    },
  );
  // An agent whose turn ended while its command ran on was still at work.
  const commandRunsOn = [
    { ...planner(2000, ['run_command']), stepIndex: 1 },
    {
      ...result(2500, 'RUNNING'),
      stepIndex: 2,
      content: `Tool is running as a background task with task id: ${W1}/task-2\nTask Description: x`,
    },
    { ...planner(3000), stepIndex: 3 },
  ];
  assert.deepEqual(stoppedAt([[5000, true]], commandRunsOn), cancelled);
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
