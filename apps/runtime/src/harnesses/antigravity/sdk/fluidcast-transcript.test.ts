/**
 * The pure projections of ACP updates and `brain/` subagent steps into Fluidcast transcript entries. Update and step
 * shapes follow what agy 1.5.24 sends and writes; contents are synthetic.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  forwardAgentTool,
  type Worker,
  type WorkerEntry,
} from '@yourtechbudstudio/fluidcast-tool-agent';
import { Effect, Stream } from 'effect';
import { LanguageModel } from 'effect/ai';

import { maxContentLength, projectEntryForFluidcast } from '../../drivers/sdk/index.js';
import { parseAgyTranscriptLine, type AgyTranscriptStep } from '../transcript.js';
import { decodeSessionUpdate, type AcpSessionUpdate } from './acp-updates.js';
import type { AgySubagentWithSteps } from './brain-watch.js';
import {
  childStepsToEntries,
  initialChildSteps,
  replayToHistory,
  replayToSpawns,
  stepsStatus,
  toolResultEntry,
  unplacedSubagent,
} from './fluidcast-transcript.js';

const root = 'd5241f2a-19da-4647-b8a9-f8ee6006eb3d';
const childA = '21827784-720f-4149-8bc7-7a40f18ba9ce';
const childB = '033557b9-a12b-4779-a4ce-65ebaa9fe8ea';
const grandchild = 'cb1db909-0000-4000-8000-000000000001';
const loopA = 'aaaaaaaa-0000-4000-8000-000000000001';
const loopB = 'bbbbbbbb-0000-4000-8000-000000000002';

const update = (value: Record<string, unknown>): AcpSessionUpdate => decodeSessionUpdate(value);
const chunk = (kind: string, text: string) =>
  update({ sessionUpdate: kind, content: { type: 'text', text } });

const step = (record: Record<string, unknown>): AgyTranscriptStep =>
  parseAgyTranscriptLine(JSON.stringify(record))!;

const planner = (index: number, fields: Record<string, unknown>) =>
  step({ step_index: index, type: 'PLANNER_RESPONSE', status: 'DONE', source: 'MODEL', ...fields });
const generic = (index: number, fields: Record<string, unknown>) =>
  step({ step_index: index, type: 'GENERIC', status: 'DONE', source: 'SYSTEM', ...fields });

const child = (
  conversationId: string,
  fields: Partial<AgySubagentWithSteps> & { readonly steps: readonly AgyTranscriptStep[] },
): AgySubagentWithSteps => ({
  conversationId,
  typeName: 'research',
  role: null,
  state: 'SUBAGENT_STATE_ALIVE',
  spawnStepIndex: 2,
  parentConversationId: root,
  parentToolCallId: null,
  finished: true,
  ...fields,
});

test('tool results: content text first, else rawOutput; errors from failed status or a non-zero exit code', () => {
  const result = (fields: Record<string, unknown>) =>
    toolResultEntry({ toolCallId: 'call_1', ...fields }, null);
  const first = result({
    status: 'completed',
    content: [
      { type: 'content', content: { type: 'text', text: 'line 1' } },
      { type: 'diff', path: '/work/a.ts', newText: 'x' },
    ],
    rawOutput: { output: 'ignored' },
  });
  assert.equal(first._tag, 'toolResult');
  assert.equal(first.toolUseId, 'call_1');
  assert.equal(first.content, 'line 1\ndiff: /work/a.ts');
  assert.equal(first.truncated, false);
  assert.equal(first.isError, false);
  const failedCommand = result({
    status: 'completed',
    rawOutput: { output: 'boom', exit_code: 2 },
  });
  assert.equal(failedCommand._tag === 'toolResult' && failedCommand.isError, true);
  assert.equal(
    failedCommand._tag === 'toolResult' && failedCommand.content,
    '{"output":"boom","exit_code":2}',
  );
  const failed = result({ status: 'failed' });
  assert.equal(failed._tag === 'toolResult' && failed.isError, true);
  const long = result({ status: 'completed', rawOutput: 'y'.repeat(5000) });
  assert.equal(long._tag === 'toolResult' && long.truncated, false);
  assert.equal(long._tag === 'toolResult' && long.content.length, 5000);
});

test('update_steps becomes a typed checklist entry; no steps yet is nothing', () => {
  assert.deepEqual(
    stepsStatus(
      {
        toolCallId: 'call_s',
        name: 'update_steps',
        rawInput: {
          steps: [
            { status: 'done', title: 'Inspect' },
            { status: 'in_progress', title: 'Write' },
          ],
        },
      },
      null,
    ),
    {
      _tag: 'checklist',
      parentToolUseId: null,
      steps: [
        { state: 'done', title: 'Inspect' },
        { state: 'in_progress', title: 'Write' },
      ],
    },
  );
  assert.equal(stepsStatus({ toolCallId: 'call_s', name: 'update_steps' }, null), null);
});

test('childStepsToEntries: deterministic call IDs, results paired in order across batches, errors as status', () => {
  const anchor = { conversationId: childA, parentToolUseId: 'call_A' };
  const [afterFirst, first] = childStepsToEntries(
    initialChildSteps,
    [
      step({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'task' }),
      planner(1, {
        thinking: 'secret thoughts',
        content: 'Looking.',
        tool_calls: [
          { name: 'view_file', args: { Path: '/a' } },
          { name: 'run_command', args: { CommandLine: 'ls' } },
        ],
      }),
      generic(2, { content: 'file a' }),
    ],
    anchor,
  );
  assert.deepEqual(first, [
    { _tag: 'thinking', parentToolUseId: 'call_A', summary: '' },
    { _tag: 'text', parentToolUseId: 'call_A', text: 'Looking.' },
    {
      _tag: 'toolCall',
      parentToolUseId: 'call_A',
      toolUseId: `${childA}:1:0`,
      name: 'view_file',
      input: '{"Path":"/a"}',
      truncated: false,
    },
    {
      _tag: 'toolCall',
      parentToolUseId: 'call_A',
      toolUseId: `${childA}:1:1`,
      name: 'run_command',
      input: '{"CommandLine":"ls"}',
      truncated: false,
    },
    {
      _tag: 'toolResult',
      parentToolUseId: 'call_A',
      toolUseId: `${childA}:1:0`,
      content: 'file a',
      truncated: false,
      isError: false,
    },
  ]);
  const [, second] = childStepsToEntries(
    afterFirst,
    [
      generic(3, { status: 'ERROR', error: 'exit 1' }),
      step({ step_index: 4, type: 'ERROR_MESSAGE', status: 'DONE', error: 'HTTP 503' }),
      generic(5, { content: 'unpaired' }),
    ],
    anchor,
  );
  assert.deepEqual(second, [
    {
      _tag: 'toolResult',
      parentToolUseId: 'call_A',
      toolUseId: `${childA}:1:1`,
      content: 'exit 1',
      truncated: false,
      isError: true,
    },
    { _tag: 'status', parentToolUseId: 'call_A', text: 'HTTP 503' },
  ]);
});

const replay: AcpSessionUpdate[] = [
  chunk('user_message_chunk', 'Research '),
  chunk('user_message_chunk', 'this.'),
  chunk('agent_thought_chunk', 'hmm'),
  chunk('agent_thought_chunk', 'more'),
  chunk('agent_message_chunk', 'Starting '),
  chunk('agent_message_chunk', 'research.'),
  update({
    sessionUpdate: 'tool_call',
    toolCallId: 'call_A',
    name: 'invoke_subagent',
    status: 'in_progress',
  }),
  update({ sessionUpdate: 'tool_call_update', toolCallId: 'call_A', rawInput: { Role: 'r' } }),
  update({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'call_A',
    status: 'completed',
    content: [{ type: 'content', content: { type: 'text', text: 'spawned' } }],
  }),
  update({
    sessionUpdate: 'tool_call',
    toolCallId: 'call_S',
    name: 'update_steps',
    status: 'completed',
    rawInput: { steps: [{ status: 'done', title: 'Research' }] },
  }),
  update({ sessionUpdate: 'tool_call_update', toolCallId: 'call_S', status: 'completed' }),
  update({
    sessionUpdate: 'tool_call',
    toolCallId: 'call_C',
    name: 'run_command',
    kind: 'execute',
    status: 'completed',
    rawInput: { CommandLine: 'x'.repeat(5000) },
    rawOutput: { output: 'done', exit_code: 0 },
  }),
  update({ sessionUpdate: 'usage_update', used: 1, size: 2 }),
  chunk('agent_message_chunk', 'First answer.'),
  chunk('user_message_chunk', 'Again?'),
  chunk('agent_message_chunk', 'Second '),
  chunk('agent_message_chunk', 'answer.'),
  update({
    sessionUpdate: 'tool_call',
    toolCallId: 'call_D',
    name: 'view_file',
    status: 'completed',
  }),
  chunk('agent_message_chunk', 'Third answer.'),
];

test('replayToHistory: prompts, one thinking marker, whole texts, calls with results, steps as status, subagents nested', () => {
  const history = replayToHistory({
    rootSessionId: root,
    updates: replay,
    subagents: [
      child(childA, {
        parentToolCallId: 'call_A',
        steps: [planner(1, { content: 'Child text.' })],
      }),
      child(grandchild, {
        parentConversationId: childA,
        parentToolCallId: 'call_G',
        steps: [planner(1, { content: 'Grandchild text.' })],
      }),
      child(childB, { steps: [planner(1, { content: 'Unlinked text.' })] }),
      child(loopA, { parentConversationId: loopB, steps: [planner(1, { content: 'loop' })] }),
      child(loopB, { parentConversationId: loopA, steps: [planner(1, { content: 'loop' })] }),
    ],
  });
  const summary = history.map((entry) => {
    switch (entry._tag) {
      case 'prompt':
        return `prompt(${entry.isMeta ? 'meta' : 'user'}):${entry.text}`;
      case 'text':
      case 'status':
        return `${entry._tag}@${entry.parentToolUseId}:${entry.text}`;
      case 'checklist':
        return `checklist@${entry.parentToolUseId}:${entry.steps.map((s) => `[${s.state}] ${s.title}`).join(',')}`;
      case 'toolCall':
      case 'toolResult':
        return `${entry._tag}@${entry.parentToolUseId}:${entry.toolUseId}`;
      default:
        return `${entry._tag}@${entry.parentToolUseId}`;
    }
  });
  assert.deepEqual(summary, [
    'prompt(user):Research this.',
    'thinking@null',
    'text@null:Starting research.',
    'toolCall@null:call_A',
    'text@call_A:Child text.',
    `status@call_A:${unplacedSubagent}`,
    `text@${grandchild}:Grandchild text.`,
    'toolResult@null:call_A',
    'checklist@null:[done] Research',
    'toolCall@null:call_C',
    'toolResult@null:call_C',
    'text@null:First answer.',
    'prompt(user):Again?',
    'text@null:Second answer.',
    'toolCall@null:call_D',
    'toolResult@null:call_D',
    'text@null:Third answer.',
    `status@${childB}:${unplacedSubagent}`,
    `text@${childB}:Unlinked text.`,
  ]);
  // The call shows the input a later update filled in, capped.
  const spawn = history.find((entry) => entry._tag === 'toolCall' && entry.toolUseId === 'call_A');
  assert.equal(spawn?._tag === 'toolCall' && spawn.input, '{"Role":"r"}');
  const command = history.find(
    (entry) => entry._tag === 'toolCall' && entry.toolUseId === 'call_C',
  );
  assert.equal(command?._tag === 'toolCall' && command.truncated, false);
  assert.equal(command?._tag === 'toolCall' && command.input.length > maxContentLength, true);
  assert.ok(!history.some((entry) => entry._tag === 'turnEnd'));
});

test('replayToHistory: a child whose call is not in the replay is unplaced, not dangling', () => {
  const history = replayToHistory({
    rootSessionId: root,
    updates: [chunk('user_message_chunk', 'Hi')],
    subagents: [
      child(childA, { parentToolCallId: 'call_gone', steps: [planner(1, { content: 'x' })] }),
    ],
  });
  assert.deepEqual(
    history.slice(1).map((entry) => entry.parentToolUseId),
    [childA, childA],
  );
});

test('replayToSpawns: a restored run_workflow call keeps its Workflow spawn, so its row is not dropped', () => {
  const updates = [
    chunk('user_message_chunk', 'Run the workflow'),
    update({
      sessionUpdate: 'tool_call',
      toolCallId: 'call_W',
      name: 'run_workflow',
      status: 'pending',
      rawInput: { Description: 'Count files', Script: 'print(1)' },
    }),
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'call_W', status: 'completed' }),
    update({
      sessionUpdate: 'tool_call',
      toolCallId: 'call_W2',
      name: 'run_workflow',
      status: 'in_progress',
      rawInput: { Description: 'Cut off' },
    }),
    update({ sessionUpdate: 'tool_call', toolCallId: 'call_V', name: 'view_file' }),
  ];
  const history = replayToHistory({ rootSessionId: root, updates, subagents: [] });
  const spawns = replayToSpawns(updates, 5);
  const call = history.find((entry) => entry._tag === 'toolCall' && entry.toolUseId === 'call_W');
  assert.equal(call?._tag === 'toolCall' && call.spawnId, 'call_W');
  assert.deepEqual(
    spawns.map((spawn) => [spawn.id, spawn.kind, spawn.title, spawn.status, spawn.endedAt]),
    [
      ['call_W', 'workflow', 'Count files', 'completed', 5],
      ['call_W2', 'workflow', 'Cut off', 'stopped', 5],
    ],
  );
  assert.equal(spawns[0]?.workflow?.status, 'completed');
  assert.equal(spawns[0]?.workflow?.script, 'print(1)');
});

const openingMessages = (history: ReadonlyArray<WorkerEntry>) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const worker: Worker = {
          observe: Stream.make({
            _tag: 'Snapshot' as const,
            sessionId: root,
            busy: false,
            backgroundTasks: 0,
            history,
          }).pipe(Stream.concat(Stream.never)),
          send: () => Effect.void,
          skills: Effect.succeed([]),
        };
        const model = yield* LanguageModel.make({
          generateText: () => Effect.die('unused'),
          streamText: () => Stream.die('unused'),
        });
        const forward = yield* forwardAgentTool({ worker }).pipe(
          Effect.provideService(LanguageModel.LanguageModel, model),
        );
        const start = forward.tool.initialStart;
        return start?.mode === 'ready' ? start.call.result.messages : [];
      }),
    ),
  );

test('forwardAgentTool derives the ready opening from replayToHistory main-agent texts after the last prompt', async () => {
  const cases: ReadonlyArray<{
    readonly updates: readonly AcpSessionUpdate[];
    readonly subagents?: readonly AgySubagentWithSteps[];
    readonly expected: readonly string[];
  }> = [
    {
      updates: replay,
      subagents: [
        child(childA, {
          parentToolCallId: 'call_A',
          steps: [planner(1, { content: 'Child text.' })],
        }),
        child(childB, { steps: [planner(1, { content: 'Unlinked text.' })] }),
      ],
      expected: ['Second answer.', 'Third answer.'],
    },
    { updates: [chunk('user_message_chunk', 'Hi')], expected: [] },
    { updates: [], expected: [] },
    { updates: [chunk('agent_message_chunk', 'No prompt.')], expected: ['No prompt.'] },
  ];
  for (const fixture of cases) {
    const history = replayToHistory({
      rootSessionId: root,
      updates: fixture.updates,
      subagents: fixture.subagents ?? [],
    });
    assert.deepEqual(
      await openingMessages(history.map(projectEntryForFluidcast)),
      fixture.expected,
    );
  }
});
