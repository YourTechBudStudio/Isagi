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
  backgroundCallSpawn,
  childStepsToEntries,
  initialChildSteps,
  replayToHistory,
  replayToSpawns,
  stepsStatus,
  toolResultEntry,
  unplacedSubagent,
} from './fluidcast-transcript.js';

/** Finished, with nothing recorded about when. */
const unknownTimes = [{ state: 'endUnknown', startedAt: null, lastSeenAt: null }];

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
  status: 'completed',
  stretches: [{ state: 'ended', startedAt: 1_000, endedAt: 2_000 }],
  ...fields,
});

test('tool results: content text first, else rawOutput; errors from failed status or a non-zero exit code', () => {
  const result = (fields: Record<string, unknown>) =>
    toolResultEntry({ toolCallId: 'call_1', ...fields }, null, null);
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
    { _tag: 'thinking', parentToolUseId: 'call_A', summary: 'secret thoughts' },
    { _tag: 'text', parentToolUseId: 'call_A', text: 'Looking.' },
    {
      _tag: 'toolCall',
      parentToolUseId: 'call_A',
      toolUseId: `${childA}:1:0`,
      name: 'view_file',
      input: '{"Path":"/a"}',
      truncated: false,
      category: 'explore',
      summary: '/a',
      startedAt: undefined,
    },
    {
      _tag: 'toolCall',
      parentToolUseId: 'call_A',
      toolUseId: `${childA}:1:1`,
      name: 'run_command',
      input: '{"CommandLine":"ls"}',
      truncated: false,
      category: 'cmd',
      summary: 'ls',
      startedAt: undefined,
    },
    {
      _tag: 'toolResult',
      parentToolUseId: 'call_A',
      toolUseId: `${childA}:1:0`,
      content: 'file a',
      truncated: false,
      isError: false,
      detail: { kind: 'output', label: '/a', text: 'file a' },
      finishedAt: undefined,
      durationMs: undefined,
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
      detail: { kind: 'command', label: 'ls', command: 'ls', exitCode: null, stdout: 'exit 1' },
      finishedAt: undefined,
      durationMs: undefined,
    },
    { _tag: 'status', parentToolUseId: 'call_A', text: 'HTTP 503' },
  ]);
});

test('childStepsToEntries: unwraps double-JSON args, converts update_steps without misaligning results, and extracts typed detail', () => {
  const anchor = { conversationId: childA, parentToolUseId: 'call_A' };
  const t0 = '2026-12-04T05:36:46Z';
  const t1 = '2026-12-04T05:36:48Z';
  const t2 = '2026-12-04T05:36:49Z';
  const [, entries] = childStepsToEntries(
    initialChildSteps,
    [
      planner(1, {
        created_at: t0,
        thinking: '  Plan the edit.  ',
        tool_calls: [
          {
            name: 'update_steps',
            args: { steps: '[{"status":"in_progress","title":"Edit app"}]' },
          },
          {
            name: 'read_file',
            args: { Path: '"/repo/.agents/skills/design-system/SKILL.md"' },
          },
          {
            name: 'edit_file',
            args: {
              Path: '"/repo/src/app.ts"',
              Edits: '[{"Target":"old()","Replacement":"new()"}]',
            },
          },
        ],
      }),
      generic(2, { created_at: t1, content: 'steps updated' }),
      generic(3, { created_at: t1, content: '# Design System' }),
      generic(4, {
        created_at: t1,
        content: `Created At: ${t1}\nCompleted At: ${t2}\nApplied 1 edit`,
      }),
    ],
    anchor,
  );
  assert.deepEqual(
    entries.map((e) => e._tag),
    ['thinking', 'checklist', 'toolCall', 'toolCall', 'toolResult', 'toolResult'],
  );
  const [thinking, checklist, skillCall, editCall, skillResult, editResult] = entries;
  assert.deepEqual(thinking, {
    _tag: 'thinking',
    parentToolUseId: 'call_A',
    summary: 'Plan the edit.',
    startedAt: Date.parse(t0),
  });
  assert.deepEqual(checklist, {
    _tag: 'checklist',
    parentToolUseId: 'call_A',
    steps: [{ state: 'in_progress', title: 'Edit app' }],
  });
  assert.equal(skillCall?._tag === 'toolCall' && skillCall.category, 'skill');
  assert.equal(skillCall?._tag === 'toolCall' && skillCall.summary, 'design-system/SKILL.md');
  assert.equal(editCall?._tag === 'toolCall' && editCall.category, 'write');
  assert.equal(editCall?._tag === 'toolCall' && editCall.summary, 'app.ts');
  assert.equal(skillResult?._tag === 'toolResult' && skillResult.toolUseId, `${childA}:1:1`);
  assert.equal(editResult?._tag === 'toolResult' && editResult.toolUseId, `${childA}:1:2`);
  assert.deepEqual(editResult?._tag === 'toolResult' ? editResult.detail : null, {
    kind: 'diff',
    label: 'app.ts',
    path: '/repo/src/app.ts',
    before: 'old()',
    after: 'new()',
  });
  assert.equal(editResult?._tag === 'toolResult' && editResult.finishedAt, Date.parse(t2));
});

const replay: AcpSessionUpdate[] = [
  chunk('user_message_chunk', 'Research this.'),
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
  const spawns = replayToSpawns(updates);
  const call = history.find((entry) => entry._tag === 'toolCall' && entry.toolUseId === 'call_W');
  assert.equal(call?._tag === 'toolCall' && call.spawnId, 'call_W');
  assert.deepEqual(
    spawns.map((spawn) => [spawn.id, spawn.kind, spawn.title, spawn.status, spawn.stretches]),
    [
      ['call_W', 'workflow', 'Count files', 'completed', unknownTimes],
      ['call_W2', 'workflow', 'Cut off', 'stopped', unknownTimes],
    ],
  );
  assert.equal(spawns[0]?.workflow?.script, 'print(1)');
});

test('replayToSpawns: subagent spawns reflect brain/ status and resolved model/effort/prompt', () => {
  const updates = [
    update({
      sessionUpdate: 'tool_call',
      toolCallId: 'call_run',
      name: 'invoke_subagent',
      status: 'completed',
      rawInput: { TypeName: 'research', Role: 'Active', Model: 'inherit', Prompt: 'Check A' },
    }),
    update({
      sessionUpdate: 'tool_call',
      toolCallId: 'call_done',
      name: 'invoke_subagent',
      status: 'completed',
      rawInput: { TypeName: 'research', Role: 'Done', Model: 'flash', Prompt: 'Check B' },
    }),
    update({
      sessionUpdate: 'tool_call',
      toolCallId: 'call_killed',
      name: 'invoke_subagent',
      status: 'completed',
      rawInput: { TypeName: 'research', Role: 'Killed', Prompt: 'Check C' },
    }),
  ];
  const spawns = replayToSpawns(updates, {
    rootSessionId: root,
    parentSettings: { model: 'gemini-4-neon', effort: 'high' },
    subagents: [
      child(childA, {
        parentToolCallId: 'call_run',
        status: 'running',
        stretches: [{ state: 'running', startedAt: 1_000 }],
        steps: [],
      }),
      child(childB, {
        parentToolCallId: 'call_done',
        status: 'completed',
        steps: [planner(1, { model: 'gemini-3.5-flash-lite', content: 'ok' })],
      }),
      child(grandchild, {
        parentConversationId: root,
        parentToolCallId: 'call_killed',
        state: 'SUBAGENT_STATE_KILLED',
        status: 'stopped',
        steps: [planner(1, { model: 'gemini-4-neon-medium', content: 'partial' })],
      }),
    ],
  });
  assert.deepEqual(
    spawns.map((s) => ({
      id: s.id,
      status: s.status,
      stretches: s.stretches,
      model: s.model,
      effort: s.effort ?? null,
      prompt: s.prompt,
    })),
    [
      {
        id: 'call_run',
        status: 'running',
        stretches: [{ state: 'running', startedAt: 1_000 }],
        model: 'gemini-4-neon',
        effort: 'high',
        prompt: 'Check A',
      },
      {
        id: 'call_done',
        status: 'completed',
        stretches: [{ state: 'ended', startedAt: 1_000, endedAt: 2_000 }],
        model: 'gemini-3.5-flash-lite',
        effort: null,
        prompt: 'Check B',
      },
      {
        id: 'call_killed',
        status: 'stopped',
        stretches: [{ state: 'ended', startedAt: 1_000, endedAt: 2_000 }],
        model: 'gemini-4-neon',
        effort: 'medium',
        prompt: 'Check C',
      },
    ],
  );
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

test('backgroundCallSpawn sets command only when CommandLine is present', () => {
  const withCommand = backgroundCallSpawn(
    {
      toolCallId: 'cmd-1',
      kind: 'execute',
      title: 'Run dev server',
      rawInput: { CommandLine: '  pnpm --filter @isagi/web dev  ', toolSummary: 'Dev server' },
    },
    'running',
    [{ state: 'running', startedAt: 100 }],
  );
  assert.equal(withCommand?.title, 'Dev server');
  assert.equal(withCommand?.command, 'pnpm --filter @isagi/web dev');
  assert.equal(withCommand?.subtitle, 'pnpm --filter @isagi/web dev');

  const withoutCommand = backgroundCallSpawn(
    {
      toolCallId: 'cmd-2',
      kind: 'execute',
      title: 'Run command',
      rawInput: {},
    },
    'running',
    [{ state: 'running', startedAt: 100 }],
  );
  assert.equal(withoutCommand?.title, 'Run command');
  assert.equal(withoutCommand?.command, undefined);
  assert.equal(withoutCommand?.subtitle, 'Run command');
});

test('replayToSpawns: mid-turn backgrounded run_command restores as a shell spawn matching brain backgroundTasks', () => {
  const taskDone = `${root}/task-193`;
  const taskUnfinished = `${root}/task-203`;
  const updates = [
    update({
      sessionUpdate: 'tool_call',
      toolCallId: 'cmd_done',
      name: 'run_command',
      kind: 'execute',
      status: 'completed',
      rawInput: { CommandLine: 'pnpm check', toolSummary: 'Workspace check' },
      rawOutput: { exit_code: 1 },
      content: [
        {
          type: 'content',
          content: {
            type: 'text',
            text: 'Command exited with code 1.\nLint failed.',
          },
        },
      ],
    }),
    update({
      sessionUpdate: 'tool_call',
      toolCallId: 'cmd_unfinished',
      name: 'run_command',
      kind: 'execute',
      status: 'in_progress',
      rawInput: { CommandLine: 'pnpm test' },
    }),
  ];
  const spawns = replayToSpawns(updates, {
    backgroundTasks: {
      started: [
        {
          taskId: taskDone,
          createdAt: 10,
          description: 'pnpm check',
          outputTail: 'Running checks...',
          commandIndex: 0,
        },
        {
          taskId: taskUnfinished,
          createdAt: 20,
          description: 'pnpm test',
          outputTail: 'Running tests...',
          commandIndex: 1,
        },
      ],
      completed: new Map([
        [
          taskDone,
          {
            taskId: taskDone,
            status: 'failed',
            output: 'Command exited with code 1.\nLint failed.',
            finishedAt: 80,
          },
        ],
      ]),
      stopped: new Map(),
      highestStepIndex: 40,
    },
  });
  assert.deepEqual(
    spawns.map((s) => ({
      id: s.id,
      kind: s.kind,
      toolUseId: s.toolUseId,
      status: s.status,
      outputTail: s.outputTail,
    })),
    [
      {
        id: 'cmd_done',
        kind: 'shell',
        toolUseId: 'cmd_done',
        status: 'failed',
        outputTail: 'Command exited with code 1.\nLint failed.',
      },
      {
        id: 'cmd_unfinished',
        kind: 'shell',
        toolUseId: 'cmd_unfinished',
        status: 'stopped',
        outputTail: 'Running tests...',
      },
    ],
  );
});

test('replayToSpawns: repeated command does not mis-associate an earlier fast call with a later background task', () => {
  const taskLater = `${root}/task-55`;
  const updates = [
    update({
      sessionUpdate: 'tool_call',
      toolCallId: 'cmd_first_fast',
      name: 'run_command',
      kind: 'execute',
      status: 'completed',
      rawInput: { CommandLine: 'pnpm check', toolSummary: 'Run pnpm check' },
      rawOutput: { exit_code: 0 },
      content: [{ type: 'content', content: { type: 'text', text: 'All green' } }],
    }),
    update({
      sessionUpdate: 'tool_call',
      toolCallId: 'cmd_second_bg',
      name: 'run_command',
      kind: 'execute',
      status: 'completed',
      rawInput: { CommandLine: 'pnpm check', toolSummary: 'Run pnpm check' },
      rawOutput: { exit_code: 1 },
      content: [{ type: 'content', content: { type: 'text', text: 'Check failed' } }],
    }),
  ];
  const completed = new Map([
    [
      taskLater,
      {
        taskId: taskLater,
        status: 'failed' as const,
        output: 'Command exited with code 1.\nCheck failed',
        finishedAt: 90,
      },
    ],
  ]);

  // With exact commandIndex (from full root transcript)
  const exactSpawns = replayToSpawns(updates, {
    backgroundTasks: {
      started: [
        {
          taskId: taskLater,
          createdAt: 55,
          description: 'pnpm check',
          outputTail: 'running...',
          commandIndex: 1,
        },
      ],
      completed,
      stopped: new Map(),
      highestStepIndex: 60,
    },
  });
  assert.deepEqual(
    exactSpawns.map((s) => ({ id: s.id, status: s.status, startedAt: s.stretches[0]?.startedAt })),
    [{ id: 'cmd_second_bg', status: 'failed', startedAt: 55 }],
  );
  assert.deepEqual(exactSpawns[0]?.stretches, [{ state: 'ended', startedAt: 55, endedAt: 90 }]);

  // Without commandIndex (latest-first fallback)
  const fallbackSpawns = replayToSpawns(updates, {
    backgroundTasks: {
      started: [
        {
          taskId: taskLater,
          createdAt: 55,
          description: 'pnpm check',
          outputTail: 'running...',
          commandIndex: null,
        },
      ],
      completed,
      stopped: new Map(),
      highestStepIndex: 60,
    },
  });
  assert.deepEqual(
    fallbackSpawns.map((s) => ({
      id: s.id,
      status: s.status,
      startedAt: s.stretches[0]?.startedAt,
    })),
    [{ id: 'cmd_second_bg', status: 'failed', startedAt: 55 }],
  );
});

test('replayToSpawns: dormant or stop-notice subagents restore as stopped, never running', () => {
  const updates: AcpSessionUpdate[] = [
    update({
      sessionUpdate: 'tool_call',
      toolCallId: 'call_dormant',
      name: 'invoke_subagent',
      status: 'completed',
      rawInput: { TypeName: 'research', Role: 'Dormant' },
    }),
    update({
      sessionUpdate: 'tool_call',
      toolCallId: 'call_notice',
      name: 'invoke_subagent',
      status: 'completed',
      rawInput: { TypeName: 'research', Role: 'NoticeStopped' },
    }),
  ];
  const spawns = replayToSpawns(updates, {
    rootSessionId: root,
    dormantSubagents: new Map([[childA, -1]]),
    subagents: [
      child(childA, {
        parentToolCallId: 'call_dormant',
        status: 'running',
        stretches: [{ state: 'running', startedAt: 1_000 }],
        steps: [],
      }),
      child(childB, {
        parentToolCallId: 'call_notice',
        status: 'stopped',
        steps: [],
      }),
    ],
  });
  assert.deepEqual(
    spawns.map((s) => ({ id: s.id, status: s.status, stretches: s.stretches })),
    [
      {
        id: 'call_dormant',
        status: 'stopped',
        stretches: [{ state: 'endUnknown', startedAt: 1_000, lastSeenAt: null }],
      },
      {
        id: 'call_notice',
        status: 'stopped',
        stretches: [{ state: 'ended', startedAt: 1_000, endedAt: 2_000 }],
      },
    ],
  );
});

test("reopened rows and jobs take their times from agy's root transcript, or have none", () => {
  const iso = (at: number) => new Date(at).toISOString();
  const updates = [
    update({
      sessionUpdate: 'tool_call',
      toolCallId: 'cmd',
      name: 'run_command',
      status: 'completed',
      rawInput: { CommandLine: 'pnpm check' },
    }),
    update({
      sessionUpdate: 'tool_call',
      toolCallId: 'wf',
      name: 'run_workflow',
      status: 'completed',
      rawInput: { Description: 'Audit', Script: 'print(1)' },
    }),
  ];
  const ran = (index: number, startedAt: number, endedAt: number) =>
    generic(index, {
      created_at: iso(startedAt),
      content: `Created At: ${iso(startedAt)}\nCompleted At: ${iso(endedAt)}\nok`,
    });
  const rootSteps = [
    step({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'go' }),
    planner(1, {
      created_at: iso(1_000),
      tool_calls: [
        { name: 'run_command', args: {} },
        { name: 'run_workflow', args: {} },
      ],
    }),
    ran(2, 2_000, 97_000),
    ran(3, 98_000, 193_000),
  ];
  const rowTimes = (steps: readonly AgyTranscriptStep[]) =>
    replayToHistory({ rootSessionId: root, updates, subagents: [], rootSteps: steps }).flatMap(
      (entry) =>
        entry._tag === 'toolCall'
          ? [entry.startedAt]
          : entry._tag === 'toolResult'
            ? [entry.finishedAt]
            : [],
    );
  assert.deepEqual(rowTimes(rootSteps), [2_000, 97_000, 98_000, 193_000]);
  assert.deepEqual(replayToSpawns(updates, { rootSteps })[0]?.stretches, [
    { state: 'ended', startedAt: 98_000, endedAt: 193_000 },
  ]);
  assert.deepEqual(rowTimes([]), [undefined, undefined, undefined, undefined]);
  assert.deepEqual(replayToSpawns(updates)[0]?.stretches, unknownTimes);
});

test('a reopened command ends when it was force-cancelled', () => {
  const taskId = `${root}/task-3`;
  const [spawn] = replayToSpawns(
    [
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'cmd',
        name: 'run_command',
        kind: 'execute',
        status: 'in_progress',
        rawInput: { CommandLine: 'pnpm check' },
      }),
    ],
    {
      backgroundTasks: {
        started: [{ taskId, createdAt: 1_000, description: null, outputTail: '', commandIndex: 0 }],
        completed: new Map(),
        stopped: new Map([[taskId, 61_000]]),
        highestStepIndex: 9,
      },
    },
  );
  assert.equal(spawn?.status, 'stopped');
  assert.deepEqual(spawn?.stretches, [{ state: 'ended', startedAt: 1_000, endedAt: 61_000 }]);
});
