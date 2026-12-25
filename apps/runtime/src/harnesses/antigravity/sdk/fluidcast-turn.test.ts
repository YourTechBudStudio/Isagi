/**
 * The pure turn tracker, step by step: text buffering, thinking stretches, tool calls, steering, upstream errors,
 * background work, wake replies, grace and settling.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import type { SpawnRecord } from '../../drivers/sdk/index.js';
import { parseAgyTranscriptLine } from '../transcript.js';
import { decodeSessionUpdate } from './acp-updates.js';
import type { AgyUpstreamError } from './brain-records.js';
import type { AgySubagent } from './brain-watch.js';
import { unplacedSubagent } from './fluidcast-transcript.js';
import {
  defaultCommandSilenceMs,
  graceMs,
  initialTurnState,
  step,
  upstreamRetries,
  type TurnInput,
  type TurnOutput,
  type TurnState,
} from './fluidcast-turn.js';

const root = 'd5241f2a-19da-4647-b8a9-f8ee6006eb3d';
const childA = '21827784-720f-4149-8bc7-7a40f18ba9ce';
const grandchild = 'cb1db909-0000-4000-8000-000000000001';

const u = (value: Record<string, unknown>): TurnInput => ({
  _tag: 'Update',
  update: decodeSessionUpdate(value),
});
const say = (text: string) =>
  u({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
const think = u({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 't' } });
const usage = u({ sessionUpdate: 'usage_update', used: 1, size: 2 });
const call = (id: string, fields: Record<string, unknown> = {}) =>
  u({
    sessionUpdate: 'tool_call',
    toolCallId: id,
    name: 'view_file',
    status: 'in_progress',
    ...fields,
  });
const callDone = (id: string, fields: Record<string, unknown> = {}) =>
  u({ sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed', ...fields });
const sent = (id: string, parentStep = 7): TurnInput => ({ _tag: 'PromptSent', id, parentStep });
const answered = (stopReason: string | null = 'end_turn'): TurnInput => ({
  _tag: 'PromptAnswered',
  stopReason,
});
const checked = (check: number, attempt = 0, error: AgyUpstreamError | null = null): TurnInput => ({
  _tag: 'UpstreamChecked',
  check,
  attempt,
  error,
});
const elapsed = (
  grace: number,
  wakePending = false,
  unfinishedSubagents: readonly string[] = [],
): TurnInput => ({
  _tag: 'GraceElapsed',
  grace,
  wakePending,
  unfinishedSubagents,
});

const subagent = (fields: Partial<AgySubagent> = {}): AgySubagent => ({
  conversationId: childA,
  typeName: 'research',
  role: null,
  state: 'SUBAGENT_STATE_ALIVE',
  spawnStepIndex: 2,
  parentConversationId: root,
  parentToolCallId: 'call_A',
  status: 'running',
  stretches: [{ state: 'running', startedAt: null }],
  ...fields,
});
const subagents = (list: readonly AgySubagent[]): TurnInput => ({
  _tag: 'Brain',
  event: {
    _tag: 'Subagents',
    subagents: list,
    active: list.filter((item) => item.status === 'running').length,
  },
});

/** Feeds inputs in order; returns the final state and every output, compactly described. */
const drive = (
  inputs: readonly TurnInput[],
  state: TurnState = initialTurnState({ rootSessionId: root }),
) => {
  const outputs: TurnOutput[] = [];
  let current = state;
  for (const input of inputs) {
    const [next, produced] = step(current, input);
    current = next;
    outputs.push(...produced);
  }
  return {
    state: current,
    outputs,
    described: outputs
      .filter(
        (o) => o._tag !== 'TextDelta' && o._tag !== 'SpawnUpserted' && o._tag !== 'ContextUpdated',
      )
      .map(describe),
  };
};

const describe = (output: TurnOutput): string => {
  switch (output._tag) {
    case 'Entry': {
      const entry = output.entry;
      const at = entry.parentToolUseId ?? 'main';
      switch (entry._tag) {
        case 'text':
        case 'status':
          return `${entry._tag}@${at}:${entry.text}`;
        case 'checklist':
          return `checklist@${at}:${entry.steps.map((s) => `[${s.state}] ${s.title}`).join(',')}`;
        case 'toolCall':
        case 'toolResult':
          return `${entry._tag}@${at}:${entry.toolUseId}`;
        case 'turnEnd':
          return `turnEnd:${entry.outcome}${entry.resetsAt === undefined ? '' : `@${entry.resetsAt}`}`;
        default:
          return `${entry._tag}@${at}`;
      }
    }
    case 'Consumed':
      return `Consumed:${output.ids.join(',')}`;
    case 'BackgroundTasks':
      return `BackgroundTasks:${output.count}`;
    case 'SessionStarted':
      return `SessionStarted:${output.sessionId}`;
    case 'CheckUpstream':
      return `CheckUpstream:${output.check}/${output.attempt}>${output.afterStep}+${output.delayMs}`;
    case 'StartGrace':
      return `StartGrace:${output.grace}+${output.delayMs}`;
    case 'StartSilence':
      return `StartSilence:${output.silence}+${output.delayMs}`;
    default:
      return output._tag;
  }
};

test('a turn: Consumed, whole texts, one thinking marker per stretch, calls, steps as status, turnEnd, Settled', () => {
  const { described } = drive([
    sent('m1'),
    think,
    think,
    say('Hello '),
    say('there.'),
    call('call_1'),
    callDone('call_1', { content: [{ type: 'content', content: { type: 'text', text: 'ok' } }] }),
    u({
      sessionUpdate: 'tool_call',
      toolCallId: 'call_s',
      name: 'update_steps',
      status: 'completed',
      rawInput: { steps: [{ status: 'done', title: 'Look' }] },
    }),
    u({ sessionUpdate: 'tool_call_update', toolCallId: 'call_s', status: 'completed' }),
    think,
    say('Done.'),
    answered(),
    checked(1),
    elapsed(1),
  ]);
  assert.deepEqual(described, [
    'Consumed:m1',
    'thinking@main',
    'text@main:Hello there.',
    'toolCall@main:call_1',
    'toolResult@main:call_1',
    'checklist@main:[done] Look',
    'thinking@main',
    'text@main:Done.',
    'CheckUpstream:1/0>7+0',
    'turnEnd:success',
    'StartGrace:1+0',
    'Settled',
  ]);
});

test('steering: both messages consumed, the superseded answer ends nothing, the turn ends with the last', () => {
  const { described } = drive([
    sent('m1', 3),
    say('Working on one.'),
    sent('m2', 9),
    answered('end_turn'),
    say('Now two.'),
    answered('end_turn'),
    checked(1),
    elapsed(1),
  ]);
  assert.deepEqual(described, [
    'Consumed:m1',
    'Consumed:m2',
    'text@main:Working on one.',
    'text@main:Now two.',
    // The baseline is the busy stretch's first: an error after step 3 still counts.
    'CheckUpstream:1/0>3+0',
    'turnEnd:success',
    'StartGrace:1+0',
    'Settled',
  ]);
});

test('a stale upstream check or grace is ignored', () => {
  const { described } = drive([
    sent('m1'),
    say('a'),
    answered(),
    sent('m2'),
    checked(1),
    elapsed(1),
  ]);
  assert.deepEqual(described, [
    'Consumed:m1',
    'text@main:a',
    'CheckUpstream:1/0>7+0',
    'Consumed:m2',
  ]);
});

test('turn end: hidden upstream errors, refusal as usage_limit, other stop reasons verbatim', () => {
  const quota: AgyUpstreamError = {
    stepIndex: 9,
    kind: 'usage_limit',
    httpStatus: 429,
    resetsAt: 1_800_000_000,
    message: 'HTTP 429',
  };
  const apiError: AgyUpstreamError = {
    ...quota,
    kind: 'api_error',
    httpStatus: 500,
    resetsAt: null,
  };
  const end = (stop: string | null, error: AgyUpstreamError | null) =>
    drive([sent('m'), say('x'), answered(stop), checked(1, 0, error)]).described.filter((item) =>
      item.startsWith('turnEnd'),
    );
  assert.deepEqual(end('end_turn', quota), ['turnEnd:usage_limit@1800000000']);
  assert.deepEqual(end('end_turn', apiError), ['turnEnd:api_error']);
  assert.deepEqual(end(null, null), ['turnEnd:success']);
  assert.deepEqual(end('refusal', null), ['turnEnd:usage_limit']);
  assert.deepEqual(end('refusal', quota), ['turnEnd:usage_limit@1800000000']);
  for (const [stop, expected] of [
    ['cancelled', 'interrupted'],
    ['max_tokens', 'error'],
    ['max_turn_requests', 'error'],
    ['something_new', 'error'],
  ] as const) {
    assert.deepEqual(
      drive([sent('m'), answered(stop)]).described.filter((item) => item.startsWith('turnEnd')),
      [`turnEnd:${expected}`],
    );
  }
});

test('an end_turn with no output reads the transcript again a few times before calling it success', () => {
  const inputs: TurnInput[] = [sent('m'), answered(), checked(1, 0)];
  for (let attempt = 1; attempt <= upstreamRetries; attempt++) inputs.push(checked(1, attempt));
  const { described } = drive(inputs);
  assert.deepEqual(described, [
    'Consumed:m',
    'CheckUpstream:1/0>7+0',
    'CheckUpstream:1/1>7+250',
    'CheckUpstream:1/2>7+250',
    'CheckUpstream:1/3>7+250',
    'turnEnd:success',
    'StartGrace:1+0',
  ]);
  // A retry that finds the error ends the turn with it.
  const found = drive([
    sent('m'),
    answered(),
    checked(1, 0),
    checked(1, 1, {
      stepIndex: 9,
      kind: 'api_error',
      httpStatus: 503,
      resetsAt: null,
      message: '',
    }),
  ]).described;
  assert.equal(found.at(-2), 'turnEnd:api_error');
  // Output since the prompt: one read only.
  assert.deepEqual(
    drive([sent('m'), call('call_1'), answered(), checked(1, 0)]).described.slice(-3),
    ['CheckUpstream:1/0>7+0', 'turnEnd:success', 'StartGrace:1+0'],
  );
});

test('background: running non-daemon commands and schedules hold Settled; other open calls are dropped', () => {
  const { state, described } = drive([
    sent('m'),
    call('call_cmd', { kind: 'execute', name: 'run_command', rawInput: { CommandLine: 'make' } }),
    call('call_daemon', {
      kind: 'execute',
      name: 'run_command',
      rawInput: { CommandLine: 'serve', IsDaemon: true },
    }),
    call('call_timer', { title: 'Running schedule', name: 'schedule' }),
    call('call_read'),
    answered(),
    checked(1),
  ]);
  assert.deepEqual(described.slice(-4), [
    'BackgroundTasks:2',
    'CheckUpstream:1/0>7+0',
    `StartSilence:1+${defaultCommandSilenceMs}`,
    'turnEnd:success',
  ]);
  assert.deepEqual([...state.backgroundCalls.keys()].sort(), ['call_cmd', 'call_timer']);
  assert.equal(state.open.size, 0);

  // The dropped read's late completion is still shown; it changes no count.
  const later = drive(
    [
      callDone('call_read'),
      callDone('call_cmd', { rawOutput: { output: 'built', exit_code: 0 } }),
      callDone('call_timer'),
      elapsed(1),
    ],
    state,
  ).described;
  assert.deepEqual(later, [
    'toolResult@main:call_read',
    // Every update is activity: the command-only silence starts again.
    `StartSilence:2+${defaultCommandSilenceMs}`,
    'toolResult@main:call_cmd',
    'BackgroundTasks:1',
    `StartSilence:3+${defaultCommandSilenceMs}`,
    'toolResult@main:call_timer',
    'BackgroundTasks:0',
    `StartGrace:1+${graceMs}`,
    'CancelSilence',
    'Settled',
  ]);
});

test('a wake reply: agy answers on its own after a command, then ends with usage_update and settles again', () => {
  const busy = drive([
    sent('m'),
    say('Started the build.'),
    call('call_cmd', { kind: 'execute', rawInput: { CommandLine: 'make' } }),
    answered(),
    checked(1),
  ]).state;
  const { described } = drive(
    [
      callDone('call_cmd'),
      elapsed(1, true),
      think,
      say('The build '),
      say('passed.'),
      usage,
      checked(2),
      elapsed(3),
    ],
    busy,
  );
  assert.deepEqual(described, [
    'toolResult@main:call_cmd',
    'BackgroundTasks:0',
    `StartGrace:1+${graceMs}`,
    'CancelSilence',
    // A wake is pending: look again after a grace.
    `StartGrace:2+${graceMs}`,
    'CancelGrace',
    'thinking@main',
    'text@main:The build passed.',
    'CheckUpstream:2/0>7+0',
    'turnEnd:success',
    'StartGrace:3+0',
    'Settled',
  ]);
});

test('usage_update with no reply under way changes nothing', () => {
  const settled = drive([sent('m'), say('a'), answered(), checked(1), elapsed(1)]).state;
  assert.deepEqual(drive([usage], settled).described, []);
});

test('subagents: nested live under their call, counted while unfinished, settling after a grace', () => {
  const steps = [
    parseAgyTranscriptLine(
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        thinking: 'x',
        content: 'Child says hi.',
        tool_calls: [{ name: 'view_file', args: {} }],
      }),
    )!,
  ];
  const { described } = drive([
    sent('m'),
    call('call_A', { name: 'invoke_subagent' }),
    subagents([subagent()]),
    {
      _tag: 'Brain',
      event: { _tag: 'SubagentSteps', subagent: subagent(), steps, rebased: false },
    },
    callDone('call_A'),
    say('Waiting for the child.'),
    answered(),
    checked(1),
    subagents([subagent({ status: 'completed' })]),
    elapsed(1),
  ]);
  assert.deepEqual(described, [
    'Consumed:m',
    'toolCall@main:call_A',
    'BackgroundTasks:1',
    'thinking@call_A',
    'text@call_A:Child says hi.',
    `toolCall@call_A:${childA}:1:0`,
    'toolResult@main:call_A',
    'text@main:Waiting for the child.',
    'CheckUpstream:1/0>7+0',
    'turnEnd:success',
    'BackgroundTasks:0',
    `StartGrace:1+${graceMs}`,
    'Settled',
  ]);
});

test('an unplaced subagent gets one status line: a grandchild under its parent subagent, a lone child under itself', () => {
  const lone = 'eeeeeeee-0000-4000-8000-000000000005';
  const { described } = drive([
    subagents([
      subagent({ status: 'completed' }),
      subagent({
        conversationId: grandchild,
        parentConversationId: childA,
        parentToolCallId: 'call_G',
        status: 'completed',
      }),
      subagent({ conversationId: lone, parentToolCallId: null, status: 'completed' }),
    ]),
    subagents([subagent()]),
  ]);
  assert.deepEqual(described, [
    `status@call_A:${unplacedSubagent}`,
    `status@${lone}:${unplacedSubagent}`,
    'BackgroundTasks:1',
  ]);
});

test('late subagent entries after a settle settle again', () => {
  const settled = drive([sent('m'), say('a'), answered(), checked(1), elapsed(1)]).state;
  assert.equal(settled.settled, true);
  const late = parseAgyTranscriptLine(
    JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'late' }),
  )!;
  const { described } = drive(
    [
      {
        _tag: 'Brain',
        event: { _tag: 'SubagentSteps', subagent: subagent(), steps: [late], rebased: false },
      },
      elapsed(2),
    ],
    settled,
  );
  assert.deepEqual(described, ['text@call_A:late', 'StartGrace:2+0', 'Settled']);
});

test('a command-only wait ends after the silence, with a status line', () => {
  const busy = drive([
    sent('m'),
    call('call_cmd', { kind: 'execute', rawInput: { CommandLine: 'sleep 1d' } }),
    answered(),
    checked(1),
  ]);
  assert.ok(busy.described.includes(`StartSilence:1+${defaultCommandSilenceMs}`));
  const { described } = drive([{ _tag: 'SilenceElapsed', silence: 1 }, elapsed(1)], busy.state);
  assert.deepEqual(described, [
    'status@main:Stopped waiting for a background command: agy reported nothing for 30 minutes.',
    'BackgroundTasks:0',
    'StartGrace:1+0',
    'Settled',
  ]);
  // Activity restarts the silence; a stale timer is ignored.
  const restarted = drive([u({ sessionUpdate: 'session_info_update', title: 't' })], busy.state);
  assert.deepEqual(restarted.described, [`StartSilence:2+${defaultCommandSilenceMs}`]);
  assert.deepEqual(drive([{ _tag: 'SilenceElapsed', silence: 1 }], restarted.state).described, []);
});

test('a subagent the watcher has not reported yet holds the settle until it is reported finished', () => {
  const { described } = drive([
    sent('m'),
    say('Spawned one.'),
    answered(),
    checked(1),
    elapsed(1, false, [childA]),
    subagents([subagent()]),
    subagents([subagent({ status: 'completed' })]),
    elapsed(2),
  ]);
  assert.deepEqual(described, [
    'Consumed:m',
    'text@main:Spawned one.',
    'CheckUpstream:1/0>7+0',
    'turnEnd:success',
    'StartGrace:1+0',
    'BackgroundTasks:1',
    'BackgroundTasks:0',
    `StartGrace:2+${graceMs}`,
    'Settled',
  ]);
});

test('text written before a steer took effect is its own message', () => {
  const { described } = drive([sent('m1'), say('Before.'), sent('m2'), answered(), say('After.')]);
  assert.deepEqual(described, ['Consumed:m1', 'Consumed:m2', 'text@main:Before.']);
});

test('resume: subagents unfinished at connect stay dormant until they write a newer step', () => {
  const plannerStep = (index: number) =>
    parseAgyTranscriptLine(
      JSON.stringify({
        step_index: index,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: `s${index}`,
      }),
    )!;
  const resumed = initialTurnState({
    rootSessionId: root,
    dormantSubagents: new Map([[childA, 4]]),
  });
  // Reported unfinished by the watcher and by a grace read: neither counts it.
  const idle = drive(
    [
      subagents([subagent()]),
      sent('m'),
      say('Hi.'),
      answered(),
      checked(1),
      elapsed(1, false, [childA]),
    ],
    resumed,
  );
  assert.deepEqual(idle.described, [
    'Consumed:m',
    'text@main:Hi.',
    'CheckUpstream:1/0>7+0',
    'turnEnd:success',
    'StartGrace:1+0',
    'Settled',
  ]);
  // A step it already had changes nothing; a newer one makes it count.
  const stepsOf = (index: number): TurnInput => ({
    _tag: 'Brain',
    event: {
      _tag: 'SubagentSteps',
      subagent: subagent(),
      steps: [plannerStep(index)],
      rebased: false,
    },
  });
  const woke = drive([stepsOf(4), stepsOf(5)], idle.state);
  assert.deepEqual(woke.described, [
    'text@call_A:s4',
    'StartGrace:2+0',
    'text@call_A:s5',
    'BackgroundTasks:1',
    'CancelGrace',
  ]);
});

test('resume: a wake already pending at connect does not hold the settle; once cleared, a new one does', () => {
  const resumed = initialTurnState({ rootSessionId: root, staleWake: true });
  const first = drive([sent('m'), say('a'), answered(), checked(1), elapsed(1, true)], resumed);
  assert.equal(first.described.at(-1), 'Settled');
  const second = drive(
    [sent('n'), say('b'), answered(), checked(2), elapsed(2, false)],
    first.state,
  );
  assert.equal(second.described.at(-1), 'Settled');
  const third = drive(
    [sent('o'), say('c'), answered(), checked(3), elapsed(3, true)],
    second.state,
  );
  assert.equal(third.described.at(-1), `StartGrace:4+${graceMs}`);
});

test('resume: already-announced unplaced subagents do not re-emit status and late entries settle cleanly', () => {
  const plannerStep = parseAgyTranscriptLine(
    JSON.stringify({
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      content: 'late note',
    }),
  )!;
  const resumed = initialTurnState({
    rootSessionId: root,
    announced: new Set([childA]),
    settled: true,
  });
  const unplaced = subagent({ parentToolCallId: null, status: 'completed' });
  const polled = drive([subagents([unplaced])], resumed);
  assert.deepEqual(polled.described, []);

  const late = drive(
    [
      {
        _tag: 'Brain',
        event: {
          _tag: 'SubagentSteps',
          subagent: subagent({ status: 'completed' }),
          steps: [plannerStep],
          rebased: false,
        },
      },
      elapsed(1),
    ],
    polled.state,
  );
  assert.deepEqual(late.described, [`text@${childA}:late note`, 'StartGrace:1+0', 'Settled']);
});

test('resume: seeded childSteps pairs a late GENERIC result with a tool call left pending at attach', () => {
  const genericStep = parseAgyTranscriptLine(
    JSON.stringify({
      step_index: 6,
      type: 'GENERIC',
      status: 'DONE',
      content: 'all clear',
    }),
  )!;
  const resumed = initialTurnState({
    rootSessionId: root,
    announced: new Set([childA]),
    childSteps: new Map([
      [
        childA,
        {
          waiting: [
            {
              toolUseId: `${childA}:5:0`,
              name: 'run_command',
              category: 'cmd',
              rawInput: { CommandLine: 'pnpm test' },
            },
          ],
        },
      ],
    ]),
    settled: true,
  });
  const late = drive(
    [
      {
        _tag: 'Brain',
        event: {
          _tag: 'SubagentSteps',
          subagent: subagent({ status: 'completed' }),
          steps: [genericStep],
          rebased: false,
        },
      },
      elapsed(1),
    ],
    resumed,
  );
  assert.deepEqual(late.described, [
    `toolResult@call_A:${childA}:5:0`,
    'StartGrace:1+0',
    'Settled',
  ]);
});

test('resume: settled: true with dormant subagents and staleWake settles late steps cleanly', () => {
  const plannerStep = parseAgyTranscriptLine(
    JSON.stringify({
      step_index: 4,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      content: 'still dormant',
    }),
  )!;
  const resumed = initialTurnState({
    rootSessionId: root,
    dormantSubagents: new Map([[childA, 4]]),
    announced: new Set([childA]),
    staleWake: true,
    settled: true,
  });
  const afterPoll = drive(
    [
      subagents([subagent({ status: 'running' })]),
      {
        _tag: 'Brain',
        event: {
          _tag: 'SubagentSteps',
          subagent: subagent({ status: 'running' }),
          steps: [plannerStep],
          rebased: false,
        },
      },
      elapsed(1, true, [childA]),
    ],
    resumed,
  );
  assert.deepEqual(afterPoll.described, ['text@call_A:still dormant', 'StartGrace:1+0', 'Settled']);
});

test('tool call fields are kept only until the result is shown', () => {
  const { state } = drive([
    sent('m'),
    call('call_1', { rawInput: { Path: '/a' } }),
    callDone('call_1', { rawOutput: 'x'.repeat(10_000) }),
    call('call_2'),
    answered(),
    callDone('call_2', { content: [{ type: 'content', content: { type: 'text', text: 'late' } }] }),
    callDone('call_2'),
  ]);
  assert.equal(state.calls.size, 0);
  assert.deepEqual([...state.done].sort(), ['call_1', 'call_2']);
});

test('a live run_workflow completion settles its spawn with its times', () => {
  const { outputs } = drive([
    sent('run workflow'),
    call('wf_1', {
      name: 'run_workflow',
      rawInput: { Description: 'Audit', Script: 'phase("a")' },
    }),
    callDone('wf_1', {
      name: 'run_workflow',
      rawInput: { Description: 'Audit', Script: 'phase("a")' },
      status: 'completed',
    }),
  ]);
  const upserts = outputs.filter((ev) => ev._tag === 'SpawnUpserted');
  const last = upserts.at(-1);
  assert.equal(last?._tag, 'SpawnUpserted');
  assert.equal(last.spawn.status, 'completed');
  assert.equal(last.spawn.stretches.at(-1)?.state, 'ended');
});

test('a backgrounded execute command promotes to a shell spawn and settles with output or on silence', () => {
  const promoted = drive([
    sent('run check'),
    call('cmd_bg', {
      name: 'run_command',
      kind: 'execute',
      rawInput: { CommandLine: 'pnpm check', toolSummary: 'Full workspace check' },
    }),
    answered(),
  ]);
  const runningUpserts = promoted.outputs.filter((ev) => ev._tag === 'SpawnUpserted');
  assert.equal(runningUpserts.length, 1);
  assert.equal(runningUpserts[0]?.spawn.id, 'cmd_bg');
  assert.equal(runningUpserts[0]?.spawn.kind, 'shell');
  assert.equal(runningUpserts[0]?.spawn.title, 'Full workspace check');
  assert.equal(runningUpserts[0]?.spawn.subtitle, 'pnpm check');
  assert.equal(runningUpserts[0]?.spawn.status, 'running');
  assert.equal(runningUpserts[0]?.spawn.canStop, false);

  const completed = drive(
    [
      callDone('cmd_bg', {
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'All checks passed.' } }],
      }),
    ],
    promoted.state,
  );
  const doneUpsert = completed.outputs.find((ev) => ev._tag === 'SpawnUpserted');
  assert.equal(doneUpsert?._tag, 'SpawnUpserted');
  assert.equal(doneUpsert.spawn.status, 'completed');
  assert.equal(doneUpsert.spawn.outputTail, 'All checks passed.');
  assert.equal(
    doneUpsert.spawn.stretches[0]?.startedAt,
    runningUpserts[0]?.spawn.stretches[0]?.startedAt,
  );
  assert.equal(doneUpsert.spawn.stretches.at(-1)?.state, 'ended');

  const silenced = drive([{ _tag: 'SilenceElapsed', silence: 1 }], promoted.state);
  const stoppedUpsert = silenced.outputs.find((ev) => ev._tag === 'SpawnUpserted');
  assert.equal(stoppedUpsert?._tag, 'SpawnUpserted');
  assert.equal(stoppedUpsert.spawn.status, 'stopped');
  // Giving up is not an end: nothing says when the command stopped.
  assert.partialDeepStrictEqual(stoppedUpsert.spawn.stretches, [
    { state: 'endUnknown', lastSeenAt: null },
  ]);
});

test('async invoke_subagent stays running after ACP completed, enriches model/effort from transcript, and settles from brain/', () => {
  const childStepWithModel = parseAgyTranscriptLine(
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      model: 'gemini-4-neon-medium',
      content: 'Working on it.',
    }),
  )!;
  const initial = initialTurnState({
    rootSessionId: root,
    parentSettings: { model: 'gemini-4-neon', effort: 'high' },
  });
  const { outputs } = drive(
    [
      sent('m'),
      call('call_A', {
        name: 'invoke_subagent',
        rawInput: {
          TypeName: 'research',
          Role: 'Codebase Researcher',
          Model: 'inherit',
          Prompt: 'Inspect files',
        },
      }),
      // ACP completes invoke_subagent immediately when the async subagent launches: must NOT settle the spawn.
      callDone('call_A', { rawOutput: { conversationId: childA } }),
      // Brain watcher sees it still running.
      subagents([subagent({ status: 'running' })]),
      // Child writes a PLANNER_RESPONSE with authoritative model+effort.
      {
        _tag: 'Brain',
        event: {
          _tag: 'SubagentSteps',
          subagent: subagent({ status: 'running' }),
          steps: [childStepWithModel],
          rebased: false,
        },
      },
      // Brain watcher reports child finished.
      subagents([subagent({ status: 'completed' })]),
      // Parent wakes child with follow-up send_message -> transitions back to running.
      subagents([subagent({ status: 'running' })]),
      // Child killed -> transitions to stopped.
      subagents([subagent({ state: 'SUBAGENT_STATE_KILLED', status: 'stopped' })]),
    ],
    initial,
  );
  const upserts = outputs
    .filter(
      (ev): ev is Extract<TurnOutput, { _tag: 'SpawnUpserted' }> =>
        ev._tag === 'SpawnUpserted' && ev.spawn.id === 'call_A',
    )
    .map((ev) => ({
      status: ev.spawn.status,
      model: ev.spawn.model,
      effort: ev.spawn.effort ?? null,
      prompt: ev.spawn.prompt,
      ended: ev.spawn.stretches.at(-1)?.state !== 'running',
    }));
  assert.deepEqual(upserts, [
    // Initial spawn inherits parent model/effort.
    {
      status: 'running',
      model: 'gemini-4-neon',
      effort: 'high',
      prompt: 'Inspect files',
      ended: false,
    },
    // Enriched from PLANNER_RESPONSE.model.
    {
      status: 'running',
      model: 'gemini-4-neon',
      effort: 'medium',
      prompt: 'Inspect files',
      ended: false,
    },
    // Completed via brain/.
    {
      status: 'completed',
      model: 'gemini-4-neon',
      effort: 'medium',
      prompt: 'Inspect files',
      ended: true,
    },
    // Re-woken by follow-up send_message.
    {
      status: 'running',
      model: 'gemini-4-neon',
      effort: 'medium',
      prompt: 'Inspect files',
      ended: false,
    },
    // Killed -> stopped.
    {
      status: 'stopped',
      model: 'gemini-4-neon',
      effort: 'medium',
      prompt: 'Inspect files',
      ended: true,
    },
  ]);

  // ACP status === 'failed' still settles immediately.
  const failed = drive([
    sent('m2'),
    call('call_fail', { name: 'invoke_subagent', rawInput: { Role: 'Bad' } }),
    callDone('call_fail', { status: 'failed' }),
  ]);
  const failUpserts = failed.outputs
    .filter(
      (ev): ev is Extract<TurnOutput, { _tag: 'SpawnUpserted' }> =>
        ev._tag === 'SpawnUpserted' && ev.spawn.id === 'call_fail',
    )
    .map((ev) => ev.spawn.status);
  assert.deepEqual(failUpserts, ['running', 'failed']);
});

test('mid-turn auto-backgrounded run_command promotes on reply progression, binds Brain taskId, and settles on SYSTEM_MESSAGE wake', () => {
  const taskId = `${root}/task-33`;
  // Grounded in captured agy acp traces (session 1596 sdk-events.jsonl & live agy acp probe):
  // tool_call (in_progress), NO tool_call_update on handoff, then reply text while session/prompt
  // stays open, followed by brain-watch emitting BackgroundTasksStarted from transcript_full.jsonl.
  const promoted = drive([
    sent('Run pnpm check'),
    call('cmd_mid', {
      name: 'run_command',
      kind: 'execute',
      title: 'pnpm check',
      rawInput: {
        CommandLine: 'pnpm check',
        WaitMsBeforeAsync: 5000,
        toolSummary: 'Workspace check',
      },
    }),
    say('`pnpm check` is now running in the background.'),
  ]);
  const spawnUpsert = promoted.outputs.find(
    (ev): ev is Extract<TurnOutput, { _tag: 'SpawnUpserted' }> => ev._tag === 'SpawnUpserted',
  );
  assert.ok(
    spawnUpsert,
    'Expected immediate SpawnUpserted when reply streams over open run_command',
  );
  assert.equal(spawnUpsert.spawn.id, 'cmd_mid');
  assert.equal(spawnUpsert.spawn.toolUseId, 'cmd_mid');
  assert.equal(spawnUpsert.spawn.kind, 'shell');
  assert.equal(spawnUpsert.spawn.title, 'Workspace check');
  assert.equal(spawnUpsert.spawn.subtitle, 'pnpm check');
  assert.equal(spawnUpsert.spawn.status, 'running');

  const bgEvent = promoted.outputs.find(
    (ev): ev is Extract<TurnOutput, { _tag: 'BackgroundTasks' }> => ev._tag === 'BackgroundTasks',
  );
  assert.deepEqual(bgEvent, { _tag: 'BackgroundTasks', count: 1, byKind: { shell: 1 } });
  assert.equal(promoted.state.done.has('cmd_mid'), false);

  // Brain watcher reports the GENERIC RUNNING step: binds taskId and attaches initial Log output.
  const bound = drive(
    [
      {
        _tag: 'Brain',
        event: {
          _tag: 'BackgroundTasksStarted',
          tasks: [
            {
              taskId,
              createdAt: 1000,
              description: 'pnpm check',
              outputTail: 'Running workspace checks...',
              commandIndex: null,
            },
          ],
        },
      },
    ],
    promoted.state,
  );
  assert.equal(bound.state.backgroundTaskIds.get(taskId), 'cmd_mid');
  const tailUpsert = bound.outputs.find(
    (ev): ev is Extract<TurnOutput, { _tag: 'SpawnUpserted' }> => ev._tag === 'SpawnUpserted',
  );
  assert.equal(tailUpsert?.spawn.outputTail, 'Running workspace checks...');

  // Also add an active subagent to verify combined byKind breakdown.
  const withSubagent = drive([subagents([subagent({ status: 'running' })])], bound.state);
  const combinedBg = withSubagent.outputs.find(
    (ev): ev is Extract<TurnOutput, { _tag: 'BackgroundTasks' }> => ev._tag === 'BackgroundTasks',
  );
  assert.deepEqual(combinedBg, {
    _tag: 'BackgroundTasks',
    count: 2,
    byKind: { shell: 1, subagent: 1 },
  });

  // Completion arrives via Brain BackgroundTasksCompleted from the root SYSTEM_MESSAGE wake.
  const completed = drive(
    [
      {
        _tag: 'Brain',
        event: {
          _tag: 'BackgroundTasksCompleted',
          tasks: [
            {
              taskId,
              status: 'completed',
              output: 'Command exited with code 0.\nAll checks passed.',
              finishedAt: null,
            },
          ],
        },
      },
      // Late ACP tool_call_update for the already-completed call is ignored cleanly.
      callDone('cmd_mid', { status: 'completed', rawOutput: { exit_code: 0 } }),
      answered(),
      checked(1),
    ],
    withSubagent.state,
  );
  const doneUpserts = completed.outputs.filter(
    (ev): ev is Extract<TurnOutput, { _tag: 'SpawnUpserted' }> => ev._tag === 'SpawnUpserted',
  );
  assert.equal(doneUpserts.length, 1);
  assert.equal(doneUpserts[0]?.spawn.status, 'completed');
  assert.equal(doneUpserts[0]?.spawn.outputTail, 'Command exited with code 0.\nAll checks passed.');
  const afterDoneBg = completed.outputs.find(
    (ev): ev is Extract<TurnOutput, { _tag: 'BackgroundTasks' }> => ev._tag === 'BackgroundTasks',
  );
  assert.deepEqual(afterDoneBg, { _tag: 'BackgroundTasks', count: 1, byKind: { subagent: 1 } });
  assert.equal(completed.state.backgroundTaskIds.size, 0);
  assert.equal(completed.state.done.has('cmd_mid'), true);

  // When the subagent also finishes and grace elapses, the worker settles cleanly (not stuck for 30m).
  const settled = drive(
    [subagents([subagent({ status: 'completed' })]), elapsed(1)],
    completed.state,
  );
  assert.ok(settled.outputs.some((ev) => ev._tag === 'Settled'));
});

test('silent mid-turn backgrounded run_command promotes via Brain BackgroundTasksStarted and settles as failed on non-zero ACP exit_code', () => {
  const taskId = `${root}/task-41`;
  const promoted = drive([
    sent('Run tests silently'),
    call('cmd_silent', {
      name: 'run_command',
      kind: 'execute',
      rawInput: { CommandLine: 'pnpm test', toolSummary: 'Run tests' },
    }),
    // No agent_message_chunk — model silently invokes another tool while cmd_silent backgrounds.
    call('read_1', { name: 'read_file', kind: 'read' }),
    {
      _tag: 'Brain',
      event: {
        _tag: 'BackgroundTasksStarted',
        tasks: [
          {
            taskId,
            createdAt: 2000,
            description: 'pnpm test',
            outputTail: 'Starting test suite...',
            commandIndex: null,
          },
        ],
      },
    },
  ]);
  const runningUpsert = promoted.outputs.find(
    (ev): ev is Extract<TurnOutput, { _tag: 'SpawnUpserted' }> =>
      ev._tag === 'SpawnUpserted' && ev.spawn.id === 'cmd_silent',
  );
  assert.equal(runningUpsert?.spawn.status, 'running');
  assert.equal(runningUpsert?.spawn.outputTail, 'Starting test suite...');
  assert.equal(promoted.state.backgroundTaskIds.get(taskId), 'cmd_silent');

  // ACP tool_call_update arrives first with status: 'completed' but exit_code: 1 -> must settle as 'failed'.
  const completed = drive(
    [
      callDone('cmd_silent', {
        status: 'completed',
        rawOutput: { exit_code: 1 },
        content: [{ type: 'content', content: { type: 'text', text: '1 test failed' } }],
      }),
      // Later Brain completion for the same taskId is a no-op.
      {
        _tag: 'Brain',
        event: {
          _tag: 'BackgroundTasksCompleted',
          tasks: [
            { taskId, status: 'failed', output: 'Command exited with code 1.', finishedAt: null },
          ],
        },
      },
    ],
    promoted.state,
  );
  const doneUpserts = completed.outputs.filter(
    (ev): ev is Extract<TurnOutput, { _tag: 'SpawnUpserted' }> =>
      ev._tag === 'SpawnUpserted' && ev.spawn.id === 'cmd_silent',
  );
  assert.equal(doneUpserts.length, 1);
  assert.equal(doneUpserts[0]?.spawn.status, 'failed');
  assert.equal(completed.state.backgroundCalls.size, 0);
  assert.equal(completed.state.backgroundTaskIds.size, 0);
});

test('fast run_command finishing before Brain poll is ignored by late BackgroundTasksStarted', () => {
  const { state, outputs } = drive([
    sent('grep for background task'),
    call('cmd_grep', {
      name: 'run_command',
      kind: 'execute',
      rawInput: { CommandLine: 'grep -rn "background task" .' },
    }),
    callDone('cmd_grep', {
      status: 'completed',
      rawOutput: { exit_code: 0 },
      content: [
        {
          type: 'content',
          content: {
            type: 'text',
            text: 'src/app.ts:12: // server running in the background as a background task',
          },
        },
      ],
    }),
    {
      _tag: 'Brain',
      event: {
        _tag: 'BackgroundTasksStarted',
        tasks: [
          {
            taskId: `${root}/task-99`,
            createdAt: 3000,
            description: 'grep -rn "background task" .',
            outputTail: '',
            commandIndex: null,
          },
        ],
      },
    },
    answered(),
    checked(1),
    elapsed(1),
  ]);
  assert.equal(state.backgroundCalls.size, 0);
  assert.equal(state.backgroundTaskIds.size, 0);
  assert.equal(
    outputs.some((ev) => ev._tag === 'SpawnUpserted'),
    false,
  );
  assert.ok(outputs.some((ev) => ev._tag === 'Settled'));
});

test('BackgroundTasksStarted skips a non-matching description when multiple commands are open', () => {
  const { state, outputs } = drive([
    sent('Run two commands'),
    call('cmd_a', {
      name: 'run_command',
      kind: 'execute',
      rawInput: { CommandLine: 'pnpm build' },
    }),
    call('cmd_b', {
      name: 'run_command',
      kind: 'execute',
      rawInput: { CommandLine: 'pnpm lint' },
    }),
    {
      _tag: 'Brain',
      event: {
        _tag: 'BackgroundTasksStarted',
        tasks: [
          {
            taskId: `${root}/task-other`,
            createdAt: 3000,
            description: 'pnpm typecheck',
            outputTail: 'running...',
            commandIndex: null,
          },
        ],
      },
    },
  ]);
  assert.equal(state.backgroundCalls.size, 0);
  assert.equal(state.backgroundTaskIds.size, 0);
  assert.deepEqual([...state.open], ['cmd_a', 'cmd_b']);
  assert.equal(
    outputs.some((ev) => ev._tag === 'SpawnUpserted'),
    false,
  );
});

test('thought chunk over an open foreground command recovers cleanly when the command completes normally over ACP', () => {
  const { state, outputs } = drive([
    sent('Run quick command'),
    call('cmd_fg', {
      name: 'run_command',
      kind: 'execute',
      rawInput: { CommandLine: 'echo ok', toolSummary: 'Echo ok' },
    }),
    think,
    callDone('cmd_fg', {
      status: 'completed',
      rawOutput: { exit_code: 0 },
      content: [{ type: 'content', content: { type: 'text', text: 'ok' } }],
    }),
    answered(),
    checked(1),
    elapsed(1),
  ]);
  const spawnStatuses = outputs
    .filter(
      (ev): ev is Extract<TurnOutput, { _tag: 'SpawnUpserted' }> =>
        ev._tag === 'SpawnUpserted' && ev.spawn.id === 'cmd_fg',
    )
    .map((ev) => ev.spawn.status);
  assert.deepEqual(spawnStatuses, ['running', 'completed']);
  const bgCounts = outputs
    .filter(
      (ev): ev is Extract<TurnOutput, { _tag: 'BackgroundTasks' }> => ev._tag === 'BackgroundTasks',
    )
    .map((ev) => ev.count);
  assert.deepEqual(bgCounts, [1, 0]);
  assert.equal(state.backgroundCalls.size, 0);
  assert.ok(outputs.some((ev) => ev._tag === 'Settled'));
});

test('dormant subagent stays stopped on brain poll and flips back to running only when it writes a newer step', () => {
  const initial = initialTurnState({
    rootSessionId: root,
    settled: true,
    dormantSubagents: new Map([[childA, 2]]),
    initialSpawns: [
      {
        id: 'call_A',
        kind: 'subagent',
        title: 'Research',
        subtitle: 'research',
        status: 'stopped',
        parentToolUseId: null,
        stretches: [{ state: 'ended', startedAt: 10, endedAt: 20 }],
        canReply: false,
        canStop: false,
        entries: [],
      },
    ],
  });
  const dormantSub = subagent({ conversationId: childA, status: 'running' });
  const [afterPoll, pollOutputs] = step(initial, subagents([dormantSub]), 30);
  assert.equal(afterPoll.subagentSpawns.get('call_A')?.status, 'stopped');
  assert.equal(
    pollOutputs.some((ev) => ev._tag === 'SpawnUpserted'),
    false,
  );

  // Newer step (> dormant cursor 2) revives the dormant subagent back to running.
  const [afterStep, stepOutputs] = step(
    afterPoll,
    {
      _tag: 'Brain',
      event: {
        _tag: 'SubagentSteps',
        subagent: dormantSub,
        steps: [
          {
            stepIndex: 3,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            source: 'MODEL',
            createdAt: 40,
            content: 'working again',
            thinking: null,
            error: null,
            model: null,
            toolCalls: [],
            truncatedFields: [],
          },
        ],
        rebased: false,
      },
    },
    40,
  );
  assert.equal(afterStep.dormantSubagents.has(childA), false);
  assert.equal(afterStep.subagentSpawns.get('call_A')?.status, 'running');
  assert.ok(
    stepOutputs.some(
      (ev) =>
        ev._tag === 'SpawnUpserted' && ev.spawn.id === 'call_A' && ev.spawn.status === 'running',
    ),
  );
});

test('BackgroundTasksStopped settles active background command spawns to stopped and lets the turn settle', () => {
  const { state, outputs } = drive([
    sent('Run long build'),
    call('cmd_bg', {
      name: 'run_command',
      kind: 'execute',
      rawInput: { CommandLine: 'pnpm build', toolSummary: 'Build' },
    }),
    {
      _tag: 'Brain',
      event: {
        _tag: 'BackgroundTasksStarted',
        tasks: [
          {
            taskId: 'task-1',
            createdAt: 100,
            description: 'pnpm build',
            outputTail: 'building...',
            commandIndex: null,
          },
        ],
      },
    },
    answered(),
    checked(1),
    { _tag: 'Brain', event: { _tag: 'BackgroundTasksStopped', cancelledAt: null } },
    elapsed(1),
  ]);
  assert.equal(state.backgroundCalls.size, 0);
  assert.equal(state.backgroundTaskIds.size, 0);
  const spawnStatuses = outputs
    .filter(
      (ev): ev is Extract<TurnOutput, { _tag: 'SpawnUpserted' }> =>
        ev._tag === 'SpawnUpserted' && ev.spawn.id === 'cmd_bg',
    )
    .map((ev) => ev.spawn.status);
  assert.deepEqual(spawnStatuses, ['running', 'stopped']);
  assert.ok(outputs.some((ev) => ev._tag === 'Settled'));
});

test('a job agy hands to the background is timed from its start to the end agy recorded, not to when Isagi read it', () => {
  const taskId = `${root}/task-9`;
  const jobs = [
    ['shell', 'run_command', { CommandLine: 'pnpm check' }, 'pnpm check'],
    ['workflow', 'run_workflow', { Description: 'Audit', Script: 'print(1)' }, 'Audit'],
  ] as const;
  for (const [kind, name, rawInput, description] of jobs) {
    const inputs: readonly (readonly [number, TurnInput])[] = [
      [500, sent('go')],
      [1_000, call('job', { name, rawInput })],
      [
        11_000,
        {
          _tag: 'Brain',
          event: {
            _tag: 'BackgroundTasksStarted',
            tasks: [{ taskId, createdAt: 11_000, description, outputTail: '', commandIndex: null }],
          },
        },
      ],
      [
        // The machine slept: the record is read hours after the job ended.
        10_000_000,
        {
          _tag: 'Brain',
          event: {
            _tag: 'BackgroundTasksCompleted',
            tasks: [{ taskId, status: 'completed', output: 'ok', finishedAt: 96_000 }],
          },
        },
      ],
    ];
    let state = initialTurnState({ rootSessionId: root });
    const spawns: SpawnRecord[] = [];
    for (const [nowMs, input] of inputs) {
      const [next, outputs] = step(state, input, nowMs);
      state = next;
      for (const output of outputs) if (output._tag === 'SpawnUpserted') spawns.push(output.spawn);
    }
    assert.equal(spawns.at(-1)?.kind, kind);
    assert.equal(spawns.at(-1)?.status, 'completed');
    assert.deepEqual(spawns.at(-1)?.stretches, [
      { state: 'ended', startedAt: 1_000, endedAt: 96_000 },
    ]);
  }
});
