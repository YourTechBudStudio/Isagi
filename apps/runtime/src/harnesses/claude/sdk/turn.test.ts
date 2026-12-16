import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { ToolFault } from '@yourtechbudstudio/fluidcast-harness';

import {
  background,
  init,
  rateLimit,
  result,
  say,
  state,
  thinkingTokens,
  toolResults,
  assistant,
  toolUse,
} from './frames-testing.js';
import { initialTurnState, step, type TrackerInput, type TrackerOutput } from './turn.js';

type Input = SDKMessage | { readonly elapsed: number };

/** Runs inputs in order and returns every output, with the final state. */
const track = (inputs: ReadonlyArray<Input>, newSession = false) => {
  let current = initialTurnState(newSession);
  const outputs: Array<TrackerOutput> = [];
  for (const input of inputs) {
    const tracked: TrackerInput =
      'elapsed' in input
        ? { _tag: 'GraceElapsed', grace: input.elapsed }
        : { _tag: 'Frame', frame: input };
    const [next, produced] = step(current, tracked);
    current = next;
    outputs.push(...produced);
  }
  return { state: current, outputs };
};

/** The outputs without transcript entries or background-task counts (tested on their own). */
const signals = (outputs: ReadonlyArray<TrackerOutput>) =>
  outputs.filter((output) => output._tag !== 'Entry' && output._tag !== 'BackgroundTasks');

/** The transcript entries' tags, top-level ones bare and nested ones as `parent/tag`. */
const entryTags = (outputs: ReadonlyArray<TrackerOutput>) =>
  outputs.flatMap((output) =>
    output._tag === 'Entry'
      ? [
          output.entry.parentToolUseId === null
            ? output.entry._tag
            : `${output.entry.parentToolUseId}/${output.entry._tag}`,
        ]
      : [],
  );

const counts = (outputs: ReadonlyArray<TrackerOutput>) =>
  outputs.flatMap((output) => (output._tag === 'BackgroundTasks' ? [output.count] : []));

const settled = { _tag: 'Settled' } as const;

describe('turn tracker', () => {
  it('settles once when a result is followed by idle', () => {
    const { outputs } = track([
      state('running'),
      say('Done.', ['m1']),
      result({ consumed: ['m1'] }),
      state('idle'),
      state('idle'),
    ]);
    assert.deepEqual(signals(outputs), [
      { _tag: 'Consumed', ids: ['m1'] },
      { _tag: 'Consumed', ids: ['m1'] },
      settled,
    ]);
  });

  it('waits for background work, cancels grace for the automatic turn and settles after its result', () => {
    const { outputs } = track([
      state('running'),
      background('task_1'),
      result({ consumed: ['m1'] }),
      state('idle'),
      background(),
      state('running'),
      say('The background task finished.'),
      result(),
      state('idle'),
    ]);
    assert.deepEqual(signals(outputs), [
      { _tag: 'Consumed', ids: ['m1'] },
      { _tag: 'StartGrace', grace: 1 },
      { _tag: 'CancelGrace' },
      settled,
    ]);
  });

  it('settles on grace when the background set empties and no turn starts', () => {
    const { outputs } = track([
      state('running'),
      background('task_1'),
      result(),
      state('idle'),
      background(),
      { elapsed: 1 },
    ]);
    assert.deepEqual(signals(outputs), [{ _tag: 'StartGrace', grace: 1 }, settled]);
  });

  it('ignores a stale grace timer', () => {
    const { outputs } = track([
      state('running'),
      background('task_1'),
      result(),
      state('idle'),
      background(),
      state('running'),
      background('task_2'),
      result(),
      state('idle'),
      background(),
      // The first timer, cancelled but already queued, must not settle the second turn early.
      { elapsed: 1 },
    ]);
    assert.deepEqual(signals(outputs), [
      { _tag: 'StartGrace', grace: 1 },
      { _tag: 'CancelGrace' },
      { _tag: 'StartGrace', grace: 2 },
    ]);
    assert.deepEqual(signals(track([{ elapsed: 0 }]).outputs), []);
  });

  it('ignores ambient background tasks', () => {
    const { outputs } = track([
      state('running'),
      background({ id: 'monitor', ambient: true }),
      result(),
      state('idle'),
    ]);
    assert.deepEqual(signals(outputs), [settled]);
  });

  it('reports only what a pure-text turn consumed, leaving a later message out', () => {
    const { outputs } = track([
      state('running'),
      say('Answer to the first message.', ['m1']),
      result({ consumed: ['m1'] }),
      state('idle'),
    ]);
    const consumed = outputs.filter((output) => output._tag === 'Consumed');
    assert.deepEqual(consumed, [
      { _tag: 'Consumed', ids: ['m1'] },
      { _tag: 'Consumed', ids: ['m1'] },
    ]);
    assert.ok(outputs.some((output) => output._tag === 'Settled'));
  });

  it('falls back to user_message_uuid and sends no empty Consumed', () => {
    assert.deepEqual(signals(track([state('running'), result({ consumedOne: 'm1' })]).outputs), [
      { _tag: 'Consumed', ids: ['m1'] },
    ]);
    assert.deepEqual(signals(track([say('Hello.')]).outputs), []);
  });

  it('does not settle while the session requires action', () => {
    const { outputs } = track([state('running'), result(), state('requires_action')]);
    assert.deepEqual(signals(outputs), []);
  });

  it('ends a turn that saw a rejected rate-limit event as usage_limit, and forgets it after', () => {
    const { outputs } = track([
      state('running'),
      rateLimit('rejected', 1_790_000_000),
      result({ subtype: 'error_during_execution' }),
      state('idle'),
      state('running'),
      result({ subtype: 'error_during_execution' }),
    ]);
    const ends = outputs.flatMap((output) =>
      output._tag === 'Entry' && output.entry._tag === 'turnEnd' ? [output.entry] : [],
    );
    assert.deepEqual(ends, [
      { _tag: 'turnEnd', parentToolUseId: null, outcome: 'usage_limit', resetsAt: 1_790_000_000 },
      {
        _tag: 'turnEnd',
        parentToolUseId: null,
        outcome: 'error',
        message: 'error_during_execution',
      },
    ]);
  });

  it('forgets a rate-limit event when a new turn starts', () => {
    const { outputs } = track([
      rateLimit('rejected'),
      state('running'),
      rateLimit('allowed'),
      result({ subtype: 'error_max_turns' }),
    ]);
    assert.deepEqual(
      outputs.filter((output) => output._tag === 'Entry').map((output) => output.entry),
      [{ _tag: 'turnEnd', parentToolUseId: null, outcome: 'error', message: 'error_max_turns' }],
    );
  });

  it('turns a startup failure result into its turn end, then a fault, and never settles', () => {
    const { outputs } = track([
      result({ subtype: 'error_during_execution', startupFailure: 'cwd_unavailable' }),
      state('idle'),
    ]);
    assert.deepEqual(outputs.slice(0, 2), [
      {
        _tag: 'Entry',
        entry: {
          _tag: 'turnEnd',
          parentToolUseId: null,
          outcome: 'error',
          message: 'error_during_execution',
        },
      },
      { _tag: 'Fault', fault: new ToolFault({ reason: 'ClaudeStartup' }) },
    ]);
  });

  it('yields entries before the fault of an auth error', () => {
    const { outputs } = track([
      assistant([{ type: 'text', text: 'Please sign in.' }], { error: 'authentication_failed' }),
    ]);
    assert.deepEqual(
      outputs.map((output) => output._tag),
      ['Entry', 'Fault'],
    );
  });

  it('yields entries for tool calls and results in frame order', () => {
    const { outputs } = track([
      assistant([toolUse('call_1', 'Read', { file_path: 'notes.md' })]),
      toolResults([{ type: 'tool_result', tool_use_id: 'call_1', content: 'Notes.' }]),
    ]);
    assert.deepEqual(
      outputs.map((output) => (output._tag === 'Entry' ? output.entry._tag : output._tag)),
      ['toolCall', 'toolResult'],
    );
  });

  it("reports a new session's ID from its first init frame, before any entry", () => {
    const sessionId = 'b0a1c2d3-0000-4000-8000-000000000001';
    const { outputs, state: last } = track(
      [init(sessionId), state('running'), say('Hi.'), init('another-id')],
      true,
    );
    assert.deepEqual(
      outputs.map((output) => (output._tag === 'Entry' ? output.entry._tag : output._tag)),
      ['SessionStarted', 'text'],
    );
    assert.deepEqual(outputs[0], { _tag: 'SessionStarted', sessionId });
    assert.equal(last.reportSession, false);
  });

  it("reports nothing for a resumed session's init frame", () => {
    const { outputs } = track([init('b0a1c2d3-0000-4000-8000-000000000001')], false);
    assert.deepEqual(outputs, []);
  });

  it('marks a thinking stretch once, however many thinking_tokens frames it has', () => {
    const { outputs } = track([
      state('running'),
      thinkingTokens(50),
      thinkingTokens(150),
      thinkingTokens(300),
    ]);
    assert.deepEqual(
      outputs.filter((output) => output._tag === 'Entry'),
      [{ _tag: 'Entry', entry: { _tag: 'thinking', parentToolUseId: null, summary: '' } }],
    );
  });

  it('marks each stretch before the call or text that follows it, ignoring live thinking blocks', () => {
    const { outputs } = track([
      state('running'),
      thinkingTokens(),
      thinkingTokens(),
      // Sent once the thinking ends, with empty text by default: never an entry of its own.
      assistant([{ type: 'thinking', thinking: '', signature: 'sig' }]),
      assistant([toolUse('toolu_1', 'Bash', { command: 'cat clue.txt' })]),
      toolResults([{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'clue' }]),
      thinkingTokens(),
      thinkingTokens(),
      assistant([{ type: 'redacted_thinking', data: 'x' }]),
      say('Done.'),
      result(),
    ]);
    assert.deepEqual(entryTags(outputs), [
      'thinking',
      'toolCall',
      'toolResult',
      'thinking',
      'text',
      'turnEnd',
    ]);
  });

  it("keeps the main agent's stretch open across a subagent's entries", () => {
    const { outputs } = track([
      state('running'),
      thinkingTokens(),
      assistant([toolUse('toolu_sub', 'Read')], { parent: 'toolu_agent' }),
      toolResults([{ type: 'tool_result', tool_use_id: 'toolu_sub', content: 'x' }], {
        parent: 'toolu_agent',
      }),
      thinkingTokens(),
      say('Done.'),
      thinkingTokens(),
    ]);
    assert.deepEqual(entryTags(outputs), [
      'thinking',
      'toolu_agent/toolCall',
      'toolu_agent/toolResult',
      'text',
      'thinking',
    ]);
  });

  it('ends a stretch with its turn', () => {
    const { outputs } = track([
      state('running'),
      thinkingTokens(),
      result(),
      state('idle'),
      state('running'),
      thinkingTokens(),
    ]);
    assert.deepEqual(entryTags(outputs), ['thinking', 'turnEnd', 'thinking']);
  });

  it('reports the non-ambient background-task count whenever it changes', () => {
    const { outputs } = track([
      state('running'),
      background('task_1'),
      background('task_1', 'shell_1'),
      // The same count with other members, and an ambient task: no change.
      background('task_2', 'shell_1'),
      background('task_2', 'shell_1', { id: 'monitor', ambient: true }),
      background('shell_1'),
      background(),
    ]);
    assert.deepEqual(counts(outputs), [1, 2, 1, 0]);
  });

  it('publishes bifurcated byKind counts and re-emits when kinds change at the same total', () => {
    const tasksFrame = (
      tasks: ReadonlyArray<{ readonly task_id: string; readonly task_type: string }>,
    ): SDKMessage =>
      ({
        type: 'system',
        subtype: 'background_tasks_changed',
        tasks,
      }) as unknown as SDKMessage;
    const { outputs } = track([
      state('running'),
      tasksFrame([
        { task_id: 'sh-1', task_type: 'local_bash' },
        { task_id: 'ag-1', task_type: 'local_agent' },
        { task_id: 'ag-2', task_type: 'local_agent' },
      ]),
      // Total stays 3, but breakdown swaps to 2 shells + 1 agent: must emit.
      tasksFrame([
        { task_id: 'sh-1', task_type: 'local_bash' },
        { task_id: 'sh-2', task_type: 'shell' },
        { task_id: 'ag-1', task_type: 'local_agent' },
      ]),
      tasksFrame([]),
    ]);
    const bgEvents = outputs.filter((output) => output._tag === 'BackgroundTasks');
    assert.deepEqual(bgEvents, [
      { _tag: 'BackgroundTasks', count: 3, byKind: { shell: 1, subagent: 2 } },
      { _tag: 'BackgroundTasks', count: 3, byKind: { shell: 2, subagent: 1 } },
      { _tag: 'BackgroundTasks', count: 0 },
    ]);
  });

  it('emits ToolCallDelta for streaming tool_use blocks and skips main-thread task tools', () => {
    const stream = (event: Record<string, unknown>, parent: string | null = null): SDKMessage =>
      ({
        type: 'stream_event',
        parent_tool_use_id: parent,
        event,
        uuid: 'u-stream',
        session_id: 's1',
      }) as unknown as SDKMessage;
    const { outputs } = track([
      state('running'),
      stream({
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'toolu_bash', name: 'Bash', input: {} },
      }),
      stream({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '{"command":"pnpm ' },
      }),
      stream({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: 'check"}' },
      }),
      stream({ type: 'content_block_stop', index: 0 }),
      // Main-thread Claude task tools and spawn tools are suppressed from streaming previews.
      stream({
        type: 'content_block_start',
        index: 1,
        content_block: { type: 'tool_use', id: 'toolu_todo', name: 'TodoWrite', input: {} },
      }),
      stream({
        type: 'content_block_start',
        index: 2,
        content_block: { type: 'tool_use', id: 'toolu_agent', name: 'Agent', input: {} },
      }),
    ]);
    const deltas = outputs.filter((output) => output._tag === 'ToolCallDelta');
    assert.equal(deltas.length, 3);
    assert.equal(deltas[0]?.toolUseId, 'toolu_bash');
    assert.equal(deltas[0]?.category, 'cmd');
    assert.equal(deltas[1]?.summary, 'pnpm ');
    assert.equal(deltas[2]?.summary, 'pnpm check');
  });

  it('does not double-emit thinking markers when stream_event arrives before the assistant frame', () => {
    const stream = (event: Record<string, unknown>): SDKMessage =>
      ({
        type: 'stream_event',
        parent_tool_use_id: null,
        event,
        uuid: 'u-stream',
        session_id: 's1',
      }) as unknown as SDKMessage;
    const { outputs } = track([
      state('running'),
      thinkingTokens(50),
      stream({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'Hi' },
      }),
      thinkingTokens(100),
      say('Hi'),
    ]);
    assert.deepEqual(entryTags(outputs), ['thinking', 'text']);
  });
});
