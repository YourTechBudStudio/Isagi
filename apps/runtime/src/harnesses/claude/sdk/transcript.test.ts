import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { SessionMessage } from '@anthropic-ai/claude-agent-sdk';
import type { WorkerEntry } from '@yourtechbudstudio/fluidcast-tool-agent';
import type { TranscriptEntry } from '@yourtechbudstudio/fluidcast-tool-agent/schema';

import { maxContentLength, type LiveSdkEntry } from '../../drivers/sdk/index.js';
import {
  assistant,
  progress,
  result,
  say,
  stored,
  text,
  toolResult,
  toolResults,
  toolUse,
} from './frames-testing.js';
import {
  frameEntries,
  historyWithSpawns,
  historyEntries as rawHistoryEntries,
  unplacedSubagent,
} from './transcript.js';

const call = (
  toolUseId: string,
  name: string,
  input: string,
  parentToolUseId: string | null = null,
): TranscriptEntry => ({
  _tag: 'toolCall',
  parentToolUseId,
  toolUseId,
  name,
  input,
  truncated: false,
});

const answer = (
  toolUseId: string,
  content: string,
  parentToolUseId: string | null = null,
): TranscriptEntry => ({
  _tag: 'toolResult',
  parentToolUseId,
  toolUseId,
  content,
  truncated: false,
  isError: false,
});

const prompt = (
  value: string,
  parentToolUseId: string | null = null,
  isMeta = false,
  id = 'u',
  createdAt?: number,
): WorkerEntry => ({
  _tag: 'prompt',
  parentToolUseId,
  text: value,
  isMeta,
  ...(parentToolUseId === null && !isMeta ? { id } : {}),
  ...(createdAt !== undefined ? { createdAt } : {}),
});

const thinking = (parentToolUseId: string | null = null, summary = ''): TranscriptEntry => ({
  _tag: 'thinking',
  parentToolUseId,
  summary,
});

/** A stored message recorded at `minute` past an arbitrary hour, as the SDK's readers pass it. */
const at = (message: SessionMessage, minute: number): SessionMessage =>
  ({
    ...message,
    timestamp: `2026-11-20T10:${String(minute).padStart(2, '0')}:00.000Z`,
  }) as SessionMessage;

const unplaced = (toolUseId: string): TranscriptEntry => ({
  _tag: 'status',
  parentToolUseId: toolUseId,
  text: unplacedSubagent,
});

const line = (value: string, parentToolUseId: string | null = null): TranscriptEntry => ({
  _tag: 'text',
  parentToolUseId,
  text: value,
});

const stripMeta = (entries: ReadonlyArray<LiveSdkEntry>): ReadonlyArray<WorkerEntry> =>
  entries.map((entry): WorkerEntry => {
    if (entry._tag === 'toolCall') {
      return {
        _tag: 'toolCall',
        parentToolUseId: entry.parentToolUseId,
        toolUseId: entry.toolUseId,
        name: entry.name,
        input: entry.input,
        truncated: entry.truncated,
      };
    }
    if (entry._tag === 'toolResult') {
      return {
        _tag: 'toolResult',
        parentToolUseId: entry.parentToolUseId,
        toolUseId: entry.toolUseId,
        content: entry.content,
        truncated: entry.truncated,
        isError: entry.isError,
      };
    }
    return entry as WorkerEntry;
  });

const historyEntries = (...args: Parameters<typeof rawHistoryEntries>) =>
  stripMeta(rawHistoryEntries(...args));

describe('frame entries', () => {
  it('reads assistant text and tool calls, leaving thinking out', () => {
    const entries = frameEntries(
      assistant([
        { type: 'thinking', thinking: 'Hmm.' },
        { type: 'redacted_thinking', data: 'x' },
        text('Looking.'),
        toolUse('call_1', 'Grep', { pattern: 'todo' }),
      ]),
      undefined,
    );
    assert.deepEqual(stripMeta(entries), [
      line('Looking.'),
      call('call_1', 'Grep', '{"pattern":"todo"}'),
    ]);
    assert.equal(entries[1]?._tag === 'toolCall' && entries[1].category, 'explore');
  });

  it('nests a live subagent frame under its parent call', () => {
    assert.deepEqual(
      frameEntries(assistant([text('Found it.')], { parent: 'call_9' }), undefined),
      [line('Found it.', 'call_9')],
    );
  });

  it('preserves live subagent thinking blocks with trimmed summary while dropping main-thread thinking', () => {
    assert.deepEqual(
      frameEntries(
        assistant(
          [
            { type: 'thinking', thinking: '  Checking routes first.  ' },
            { type: 'redacted_thinking', data: 'x' },
            text('Done.'),
          ],
          { parent: 'call_sub' },
        ),
        undefined,
      ),
      [
        thinking('call_sub', 'Checking routes first.'),
        thinking('call_sub', ''),
        line('Done.', 'call_sub'),
      ],
    );
  });

  it('reads tool results as strings or joined text blocks, with errors, and skips prompts and replays', () => {
    assert.deepEqual(
      stripMeta(
        frameEntries(
          toolResults([
            text('An echoed prompt.'),
            toolResult('call_1', 'Plain.'),
            toolResult('call_2', [text('One.'), { type: 'image' }, text('Two.')], true),
          ]),
          undefined,
        ),
      ),
      [answer('call_1', 'Plain.'), { ...answer('call_2', 'One.\nTwo.'), isError: true }],
    );
    assert.deepEqual(
      frameEntries(toolResults([toolResult('call_1', 'Old.')], { replay: true }), undefined),
      [],
    );
  });

  it('passes full tool input and result content through without 4000-char capping', () => {
    const long = 'x'.repeat(maxContentLength + 10);
    const [input] = frameEntries(
      assistant([toolUse('call_1', 'Write', { content: long })]),
      undefined,
    );
    assert.equal(input?._tag === 'toolCall' && input.input.length > maxContentLength, true);
    assert.equal(input?._tag === 'toolCall' && input.truncated, false);
    const [output] = frameEntries(toolResults([toolResult('call_1', long)]), undefined);
    assert.equal(output?._tag === 'toolResult' && output.content, long);
    assert.equal(output?._tag === 'toolResult' && output.truncated, false);
  });

  it('turns results into turn ends', () => {
    const end = (outcome: string, resetsAt?: number, message?: string) => ({
      _tag: 'turnEnd',
      parentToolUseId: null,
      outcome,
      ...(message === undefined ? {} : { message }),
      ...(resetsAt === undefined ? {} : { resetsAt }),
    });
    assert.deepEqual(frameEntries(result(), undefined), [end('success')]);
    assert.deepEqual(frameEntries(result({ isError: true }), undefined), [end('api_error')]);
    assert.deepEqual(frameEntries(result({ subtype: 'error_max_turns' }), undefined), [
      end('error', undefined, 'error_max_turns'),
    ]);
    assert.deepEqual(
      frameEntries(result({ subtype: 'error_during_execution' }), { resetsAt: 1_790_000_000 }),
      [end('usage_limit', 1_790_000_000)],
    );
    assert.deepEqual(frameEntries(result({ isError: true }), { resetsAt: undefined }), [
      end('usage_limit'),
    ]);
    assert.deepEqual(frameEntries(result(), { resetsAt: 1 }), [end('success')]);
  });

  it('reads subagent progress summaries as status entries', () => {
    assert.deepEqual(frameEntries(progress('Reading the tests.', 'call_3'), undefined), [
      { _tag: 'status', parentToolUseId: 'call_3', text: 'Reading the tests.' },
    ]);
    assert.deepEqual(frameEntries(progress('Top.'), undefined), [
      { _tag: 'status', parentToolUseId: null, text: 'Top.' },
    ]);
    assert.deepEqual(frameEntries(progress(undefined, 'call_3'), undefined), []);
    assert.deepEqual(frameEntries(say(''), undefined), []);
  });
});

describe('history entries', () => {
  it('marks stored thinking, once per stretch of each agent', () => {
    assert.deepEqual(
      historyEntries(
        [
          stored('user', 'Why?'),
          // Claude Code stores each content block as its own message.
          stored('assistant', [{ type: 'thinking', thinking: '', signature: 'sig' }]),
          stored('assistant', [{ type: 'redacted_thinking', data: 'x' }]),
          stored('assistant', [toolUse('call_agent', 'Agent')]),
          stored('assistant', [{ type: 'thinking', thinking: '', signature: 'sig' }]),
          stored('user', [toolResult('call_agent', 'Done.')]),
          stored('assistant', [text('Because.')]),
        ],
        [
          {
            agentId: 'sub',
            messages: [
              stored('user', 'Explore.', 'call_agent'),
              stored('assistant', [{ type: 'thinking', thinking: 'Hm.' }], 'call_agent'),
              stored('assistant', [{ type: 'thinking', thinking: 'Hm.' }], 'call_agent'),
              stored('assistant', [text('Explored.')], 'call_agent'),
            ],
          },
        ],
      ),
      [
        prompt('Why?'),
        thinking(),
        call('call_agent', 'Agent', '{}'),
        prompt('Explore.', 'call_agent'),
        thinking('call_agent', 'Hm.'),
        line('Explored.', 'call_agent'),
        // Its call ended the earlier stretch; the subagent's entries in between are not its own.
        thinking(),
        answer('call_agent', 'Done.'),
        line('Because.'),
      ],
    );
  });

  it('reads the main chain: prompts, text, calls and results, and invents no turn end', () => {
    assert.deepEqual(
      historyEntries(
        [
          stored('user', 'Plan the release.'),
          stored('assistant', [text('Checking.'), toolUse('call_1', 'Read')]),
          stored('user', [toolResult('call_1', 'Contents.')]),
          stored('user', [text('Also update the notes.')]),
        ],
        [],
      ),
      [
        prompt('Plan the release.'),
        line('Checking.'),
        call('call_1', 'Read', '{}'),
        answer('call_1', 'Contents.'),
        prompt('Also update the notes.'),
      ],
    );
  });

  it('anchors a subagent by parent_tool_use_id right after its call, even with no result', () => {
    assert.deepEqual(
      historyEntries(
        [
          stored('user', 'Start.'),
          stored('assistant', [toolUse('call_a', 'Agent', { prompt: 'Explore.' })]),
        ],
        [
          {
            agentId: 'sub1',
            messages: [
              stored('user', 'Explore.', 'call_a'),
              stored('assistant', [text('Explored.')], 'call_a'),
            ],
          },
        ],
      ),
      [
        prompt('Start.'),
        call('call_a', 'Agent', '{"prompt":"Explore."}'),
        prompt('Explore.', 'call_a'),
        line('Explored.', 'call_a'),
      ],
    );
  });

  it('anchors by an agentId line in an Agent result, not a SendMessage mention, earliest first', () => {
    const agentResult = (id: string) =>
      `Async agent launched.\nagentId: ${id} (use SendMessage to continue this agent)`;
    const entries = historyEntries(
      [
        stored('assistant', [toolUse('call_s', 'SendMessage')]),
        stored('user', [toolResult('call_s', 'agentId: sub1')]),
        stored('assistant', [toolUse('call_a', 'Agent')]),
        stored('user', [toolResult('call_a', [text(agentResult('sub1'))])]),
        stored('assistant', [toolUse('call_b', 'Task')]),
        stored('user', [toolResult('call_b', 'agentId: sub1')]),
      ],
      [{ agentId: 'sub1', messages: [stored('user', 'Explore.')] }],
    );
    assert.deepEqual(entries, [
      call('call_s', 'SendMessage', '{}'),
      answer('call_s', 'agentId: sub1'),
      call('call_a', 'Agent', '{}'),
      prompt('Explore.', 'call_a'),
      answer('call_a', agentResult('sub1')),
      call('call_b', 'Task', '{}'),
      answer('call_b', 'agentId: sub1'),
    ]);
  });

  it('does not match an agentId line for a longer ID', () => {
    const entries = historyEntries(
      [
        stored('assistant', [toolUse('call_a', 'Agent')]),
        stored('user', [toolResult('call_a', 'agentId: sub10')]),
      ],
      [{ agentId: 'sub1', messages: [stored('user', 'Explore.')] }],
    );
    assert.deepEqual(entries, [call('call_a', 'Agent', '{}'), answer('call_a', 'agentId: sub10')]);
  });

  it('leaves out a subagent it cannot place', () => {
    assert.deepEqual(
      historyEntries(
        [stored('user', 'Start.')],
        [
          {
            agentId: 'lost',
            messages: [
              stored('user', 'Explore.', 'call_gone'),
              stored('assistant', [text('Explored.')], 'call_gone'),
            ],
          },
        ],
      ),
      [prompt('Start.')],
    );
  });

  it('after a rewind, keeps the active branch subagent and leaves out the abandoned ones', () => {
    // The main chain is the active branch only: the abandoned branch's `Agent` call is not in it,
    // but the subagent it started still has a file, as background agents report no parent.
    const agentResult = (id: string) => `Async agent launched.\nagentId: ${id}`;
    const entries = historyEntries(
      [
        stored('user', 'Research the options.'),
        stored('assistant', [toolUse('call_kept', 'Agent', { prompt: 'Look it up.' })]),
        stored('user', [toolResult('call_kept', agentResult('kept'))]),
        stored('assistant', [text('Here is what I found.')]),
      ],
      [
        {
          agentId: 'abandoned',
          messages: [
            stored('user', 'Look elsewhere.'),
            stored('assistant', [text('Abandoned report.')]),
          ],
        },
        {
          agentId: 'kept',
          messages: [stored('user', 'Look it up.'), stored('assistant', [text('Kept report.')])],
        },
      ],
    );
    assert.deepEqual(entries, [
      prompt('Research the options.'),
      call('call_kept', 'Agent', '{"prompt":"Look it up."}'),
      prompt('Look it up.', 'call_kept'),
      line('Kept report.', 'call_kept'),
      answer('call_kept', agentResult('kept')),
      line('Here is what I found.'),
    ]);
  });

  it('after a rewind, places the interrupted retry by its reported parent, not the abandoned run', () => {
    // Both runs share a prompt and neither result was recorded; each reports its own call.
    const main = [
      at(stored('user', 'Start again.'), 10),
      at(stored('assistant', [toolUse('call_retry', 'Agent', { prompt: 'Explore.' })]), 11),
    ];
    const abandoned = {
      agentId: 'abandoned',
      messages: [
        at(stored('user', 'Explore.', 'call_old'), 2),
        at(stored('assistant', [text('Old.')], 'call_old'), 3),
      ],
    };
    const retry = {
      agentId: 'retry',
      messages: [
        at(stored('user', 'Explore.', 'call_retry'), 11),
        at(stored('assistant', [text('New.')], 'call_retry'), 12),
      ],
    };
    const expected = [
      prompt('Start again.', null, false, 'u', 1795169400000),
      call('call_retry', 'Agent', '{"prompt":"Explore."}'),
      prompt('Explore.', 'call_retry', false, 'u', 1795169460000),
      line('New.', 'call_retry'),
    ];
    // The SDK's listing order decides nothing.
    assert.deepEqual(historyEntries(main, [abandoned, retry]), expected);
    assert.deepEqual(historyEntries(main, [retry, abandoned]), expected);
  });

  it('places nothing by prompt or time without a reported parent, and says so under the call', () => {
    const main = [
      at(stored('assistant', [toolUse('call_a', 'Agent', { prompt: 'Explore.' })]), 10),
    ];
    const expected = [call('call_a', 'Agent', '{"prompt":"Explore."}'), unplaced('call_a')];
    // One run after the call, the only apparent match.
    assert.deepEqual(
      historyEntries(main, [
        {
          agentId: 'only',
          messages: [at(stored('user', 'Explore.'), 11), at(stored('assistant', [text('R.')]), 12)],
        },
      ]),
      expected,
    );
    // Only a run from before the call.
    assert.deepEqual(
      historyEntries(main, [{ agentId: 'old', messages: [at(stored('user', 'Explore.'), 2)] }]),
      expected,
    );
    // Two runs after the call.
    assert.deepEqual(
      historyEntries(main, [
        { agentId: 'one', messages: [at(stored('user', 'Explore.'), 11)] },
        { agentId: 'two', messages: [at(stored('user', 'Explore.'), 12)] },
      ]),
      expected,
    );
  });

  it('after a rewind without parent metadata, shows a surviving call as incomplete, not the abandoned report', () => {
    // The rewind kept an older, interrupted call; the abandoned branch re-ran its prompt later.
    assert.deepEqual(
      historyEntries(
        [at(stored('assistant', [toolUse('call_kept', 'Agent', { prompt: 'Explore.' })]), 1)],
        [
          {
            agentId: 'abandoned',
            messages: [
              at(stored('user', 'Explore.'), 5),
              at(stored('assistant', [text('Abandoned report.')]), 6),
            ],
          },
        ],
      ),
      [call('call_kept', 'Agent', '{"prompt":"Explore."}'), unplaced('call_kept')],
    );
  });

  it('never moves a subagent whose reported parent is missing to a surviving call', () => {
    // The rewind kept an older, interrupted call with the same prompt; the report's own parent was
    // on the abandoned branch, after it.
    assert.deepEqual(
      historyEntries(
        [at(stored('assistant', [toolUse('call_kept', 'Agent', { prompt: 'Explore.' })]), 1)],
        [
          {
            agentId: 'abandoned',
            messages: [
              at(stored('user', 'Explore.', 'call_abandoned'), 5),
              at(stored('assistant', [text('Abandoned report.')], 'call_abandoned'), 6),
            ],
          },
        ],
      ),
      [call('call_kept', 'Agent', '{"prompt":"Explore."}'), unplaced('call_kept')],
    );
  });

  it('places nothing when one report fits parallel calls with the same prompt', () => {
    const entries = historyEntries(
      [
        at(
          stored('assistant', [
            toolUse('call_1', 'Agent', { prompt: 'Explore.' }),
            toolUse('call_2', 'Agent', { prompt: 'Explore.' }),
          ]),
          1,
        ),
      ],
      [{ agentId: 'one', messages: [at(stored('user', 'Explore.'), 1)] }],
    );
    assert.deepEqual(entries, [
      call('call_1', 'Agent', '{"prompt":"Explore."}'),
      unplaced('call_1'),
      call('call_2', 'Agent', '{"prompt":"Explore."}'),
      unplaced('call_2'),
    ]);
  });

  it('does not place a same-prompt run under an answered call', () => {
    // After a rewind the agent re-ran the same subagent: the abandoned one shares its prompt.
    const entries = historyEntries(
      [
        at(stored('assistant', [toolUse('call_a', 'Agent', { prompt: 'Explore.' })]), 10),
        at(stored('user', [toolResult('call_a', 'agentId: kept')]), 11),
      ],
      [
        { agentId: 'abandoned', messages: [at(stored('user', 'Explore.'), 12)] },
        { agentId: 'kept', messages: [at(stored('user', 'Explore.'), 10)] },
      ],
    );
    assert.deepEqual(entries, [
      call('call_a', 'Agent', '{"prompt":"Explore."}'),
      prompt('Explore.', 'call_a', false, 'u', 1795169400000),
      answer('call_a', 'agentId: kept'),
    ]);
  });

  it('nests a subagent started by a subagent under its parent subagent call', () => {
    assert.deepEqual(
      historyEntries(
        [stored('assistant', [toolUse('call_a', 'Agent')])],
        [
          {
            agentId: 'inner',
            messages: [stored('user', 'Look deeper.', 'call_b')],
          },
          {
            agentId: 'outer',
            messages: [
              stored('user', 'Explore.', 'call_a'),
              stored('assistant', [toolUse('call_b', 'Agent')], 'call_a'),
              stored('user', [toolResult('call_b', 'Deeper result.')], 'call_a'),
            ],
          },
        ],
      ),
      [
        call('call_a', 'Agent', '{}'),
        prompt('Explore.', 'call_a'),
        call('call_b', 'Agent', '{}', 'call_a'),
        prompt('Look deeper.', 'call_b'),
        answer('call_b', 'Deeper result.', 'call_a'),
      ],
    );
  });

  it('leaves out subagents whose starting calls lead back to themselves', () => {
    const entries = historyEntries(
      [],
      [
        {
          agentId: 'one',
          messages: [stored('assistant', [toolUse('call_1', 'Agent')], 'call_2')],
        },
        {
          agentId: 'two',
          messages: [stored('assistant', [toolUse('call_2', 'Agent')], 'call_1')],
        },
      ],
    );
    assert.deepEqual(entries, []);
  });
});

describe('meta prompts', () => {
  const withFields = (
    message: SessionMessage,
    extra: Readonly<Record<string, unknown>>,
  ): SessionMessage => ({ ...message, ...extra }) as SessionMessage;

  it('marks isMeta, is_meta, and <task-notification> user messages as meta', () => {
    const entries = historyEntries(
      [
        stored('user', 'Real prompt.'),
        withFields(stored('user', 'Injected caveat.'), { isMeta: true }),
        withFields(stored('user', [text('SDK meta.')]), { is_meta: true }),
        stored('user', '<task-notification>\n<task-id>1</task-id>\n</task-notification>'),
        stored('user', [text('  <task-notification>done</task-notification>')]),
        withFields(stored('user', 'Origin task notification.'), {
          origin: { kind: 'task-notification' },
        }),
      ],
      [],
    );
    assert.deepEqual(entries, [
      prompt('Real prompt.', null, false),
      prompt('Injected caveat.', null, true),
      prompt('SDK meta.', null, true),
      prompt('<task-notification>\n<task-id>1</task-id>\n</task-notification>', null, true),
      prompt('  <task-notification>done</task-notification>', null, true),
      prompt('Origin task notification.', null, true),
    ]);
  });
});

describe('restored background task status', () => {
  const notify = (toolUseId: string, status: string, summary: string, note = '') =>
    stored(
      'user',
      `<task-notification>\n<task-id>task-${toolUseId}</task-id>\n<tool-use-id>${toolUseId}</tool-use-id>\n<status>${status}</status>\n<summary>${summary}</summary>\n${note ? `<note>${note}</note>\n` : ''}</task-notification>`,
    );
  const launch = [
    stored('assistant', [
      toolUse('sh-ok', 'Bash', { command: 'echo ok', run_in_background: true }),
      toolUse('sh-bad', 'Bash', { command: 'false', run_in_background: true }),
      toolUse('sh-lost', 'Bash', { command: 'sleep 99', run_in_background: true }),
      toolUse('ag-done', 'Agent', { description: 'a', prompt: 'p', run_in_background: true }),
      toolUse('ag-lost', 'Agent', { description: 'b', prompt: 'p', run_in_background: true }),
    ]),
    stored('user', [
      toolResult('sh-ok', 'Command running in background with ID: 1'),
      toolResult('sh-bad', 'Command running in background with ID: 2'),
      toolResult('sh-lost', 'Command running in background with ID: 3'),
      toolResult('ag-done', 'Async agent launched successfully.\nagentId: agent-a (internal)'),
      toolResult('ag-lost', 'Async agent launched'),
    ]),
  ];

  it('takes each shell and background agent status from its last final notification', () => {
    const { spawns } = historyWithSpawns(
      [
        ...launch,
        notify('sh-ok', 'completed', 'Background command "x" completed (exit code 0)'),
        notify('sh-bad', 'completed', 'Background command "y" completed (exit code 1)'),
        notify(
          'ag-done',
          'completed',
          'Agent "a" is waiting',
          'This agent stopped with background work of its own still running.',
        ),
        stored(
          'user',
          '<task-notification>\n<task-id>agent-a</task-id>\n<status>completed</status>\n<summary>Agent "a" completed</summary>\n</task-notification>',
        ),
        notify(
          'ag-lost',
          'completed',
          'Agent "b" is waiting',
          'This agent stopped with background work of its own still running.',
        ),
      ],
      [],
    );
    const status = Object.fromEntries(spawns.map((s) => [s.id, s.status]));
    assert.deepEqual(status, {
      'sh-ok': 'completed',
      'sh-bad': 'failed',
      'sh-lost': 'stopped',
      'ag-done': 'completed',
      'ag-lost': 'stopped',
    });
  });

  it('restores omitted run_in_background async Agent as stopped and enriches model and prompt from child messages', () => {
    const mainMessages: SessionMessage[] = [
      stored('user', 'Audit the repo.'),
      stored('assistant', [
        toolUse('ag-omitted-bg', 'Agent', {
          description: 'Audit dependencies',
          model: 'haiku',
        }),
        toolUse('ag-fg-done', 'Agent', {
          description: 'Quick check',
          run_in_background: false,
          prompt: 'Check README',
        }),
      ]),
      stored('user', [
        toolResult(
          'ag-omitted-bg',
          'Async agent launched successfully.\nagentId: sub-bg\noutput_file: /tmp/sub.output',
        ),
        toolResult('ag-fg-done', 'README looks good.'),
      ]),
    ];

    const subAssistantWithModel: SessionMessage = {
      ...stored('assistant', [text('Still scanning.')], 'ag-omitted-bg'),
      message: {
        role: 'assistant',
        model: 'claude-haiku-4-5-20251001',
        content: [text('Still scanning.')],
      },
    } as SessionMessage;

    const { spawns } = historyWithSpawns(mainMessages, [
      {
        agentId: 'sub-bg',
        messages: [
          stored('user', 'Scan package.json for outdated deps', 'ag-omitted-bg'),
          subAssistantWithModel,
        ],
      },
    ]);

    const bgSpawn = spawns.find((s) => s.id === 'ag-omitted-bg');
    assert.ok(bgSpawn);
    assert.equal(bgSpawn.status, 'stopped');
    assert.equal(bgSpawn.model, 'claude-haiku-4-5-20251001');
    assert.equal(bgSpawn.prompt, 'Scan package.json for outdated deps');

    const fgSpawn = spawns.find((s) => s.id === 'ag-fg-done');
    assert.ok(fgSpawn);
    assert.equal(fgSpawn.status, 'completed');
    assert.equal(fgSpawn.prompt, 'Check README');
  });

  it('settles interrupted synchronous subagents without a tool_result to stopped on resume', () => {
    const mainMessages: SessionMessage[] = [
      stored('user', 'Audit the build'),
      stored('assistant', [
        toolUse('ag-sync-interrupted', 'Agent', {
          description: 'Sync audit',
          prompt: 'Inspect build config',
        }),
      ]),
    ];

    const { spawns } = historyWithSpawns(mainMessages, []);
    const syncSpawn = spawns.find((s) => s.id === 'ag-sync-interrupted');
    assert.ok(syncSpawn);
    assert.equal(syncSpawn.status, 'stopped');
  });

  it('projects Turn 2 SendMessage task-notification onto the original Agent spawn and returns spawnIdByTaskId', () => {
    const mainMessages: SessionMessage[] = [
      stored('assistant', [
        toolUse('toolu_agent_1', 'Agent', {
          description: 'Research auth',
          prompt: 'Inspect auth',
          run_in_background: true,
        }),
      ]),
      stored('user', [
        toolResult(
          'toolu_agent_1',
          'Async agent launched successfully.\nagentId: sub-1 (internal)',
        ),
      ]),
      stored(
        'user',
        '<task-notification>\n<task-id>sub-1</task-id>\n<tool-use-id>toolu_agent_1</tool-use-id>\n<status>completed</status>\n<summary>Turn 1 done</summary>\n</task-notification>',
      ),
      stored('assistant', [
        toolUse('toolu_send_2', 'SendMessage', { to: 'sub-1', message: 'Follow up' }),
      ]),
      {
        ...stored('user', [
          toolResult('toolu_send_2', '{"success":true,"resumedAgentId":"sub-1"}'),
        ]),
        toolUseResult: { success: true, resumedAgentId: 'sub-1' },
      } as SessionMessage,
      stored(
        'user',
        '<task-notification>\n<task-id>sub-1</task-id>\n<tool-use-id>toolu_send_2</tool-use-id>\n<status>failed</status>\n<summary>Turn 2 failed</summary>\n</task-notification>',
      ),
    ];

    const { spawns, spawnIdByTaskId } = historyWithSpawns(mainMessages, []);
    assert.equal(spawns.length, 1);
    assert.equal(spawns[0]?.id, 'toolu_agent_1');
    assert.equal(spawns[0]?.status, 'failed');
    assert.equal(spawnIdByTaskId.get('sub-1'), 'toolu_agent_1');
  });

  it('restores an interrupted Turn 2 SendMessage resumption as stopped instead of Turn 1 completed', () => {
    const mainMessages: SessionMessage[] = [
      stored('assistant', [
        toolUse('toolu_agent_1', 'Agent', {
          description: 'Worker 1',
          prompt: 'Task 1',
          run_in_background: true,
        }),
        toolUse('toolu_agent_2', 'Agent', {
          description: 'Worker 2',
          prompt: 'Task 2',
          run_in_background: true,
        }),
      ]),
      stored('user', [
        toolResult('toolu_agent_1', 'Async agent launched successfully.\nagentId: sub-1'),
        toolResult('toolu_agent_2', 'Async agent launched successfully.\nagentId: sub-2'),
      ]),
      stored(
        'user',
        '<task-notification>\n<task-id>sub-1</task-id>\n<tool-use-id>toolu_agent_1</tool-use-id>\n<status>completed</status>\n<summary>Worker 1 done</summary>\n</task-notification>',
      ),
      stored(
        'user',
        '<task-notification>\n<task-id>sub-2</task-id>\n<tool-use-id>toolu_agent_2</tool-use-id>\n<status>completed</status>\n<summary>Worker 2 done</summary>\n</task-notification>',
      ),
      stored('assistant', [
        toolUse('toolu_send_1', 'SendMessage', { to: 'sub-1', message: 'Continue 1' }),
        toolUse('toolu_send_2', 'SendMessage', { to: 'sub-2', message: 'Continue 2' }),
      ]),
      {
        ...stored('user', [toolResult('toolu_send_1', 'Resumed')]),
        toolUseResult: { resumedAgentId: 'sub-1' },
      } as SessionMessage,
      stored('user', [toolResult('toolu_send_2', '{"success":true,"revivedAgentId":"sub-2"}')]),
    ];

    const { spawns, spawnIdByTaskId } = historyWithSpawns(mainMessages, []);
    const status = Object.fromEntries(spawns.map((s) => [s.id, s.status]));
    assert.deepEqual(status, {
      toolu_agent_1: 'stopped',
      toolu_agent_2: 'stopped',
    });
    assert.equal(spawnIdByTaskId.get('sub-1'), 'toolu_agent_1');
    assert.equal(spawnIdByTaskId.get('sub-2'), 'toolu_agent_2');
  });

  it('restores a resumed foreground Agent as stopped when cut off after an interim task-notification', () => {
    const mainMessages: SessionMessage[] = [
      stored('assistant', [
        toolUse('toolu_agent_fg', 'Agent', {
          description: 'Foreground worker',
          prompt: 'Inspect repo',
          run_in_background: false,
        }),
      ]),
      stored('user', [toolResult('toolu_agent_fg', 'Done.\nagentId: sub-fg')]),
      stored('assistant', [
        toolUse('toolu_send_fg', 'SendMessage', { to: 'sub-fg', message: 'Run background build' }),
      ]),
      {
        ...stored('user', [
          toolResult('toolu_send_fg', '{"success":true,"resumedAgentId":"sub-fg"}'),
        ]),
        toolUseResult: { success: true, resumedAgentId: 'sub-fg' },
      } as SessionMessage,
      stored(
        'user',
        '<task-notification>\n<task-id>sub-fg</task-id>\n<tool-use-id>toolu_send_fg</tool-use-id>\n<status>completed</status>\n<note>This agent has background work of its own still running.</note>\n</task-notification>',
      ),
    ];

    const { spawns } = historyWithSpawns(mainMessages, []);
    assert.equal(spawns.length, 1);
    assert.equal(spawns[0]?.id, 'toolu_agent_fg');
    assert.equal(spawns[0]?.status, 'stopped');
  });

  it('restores dynamically backgrounded Bash calls across all SDK promotion sentences and structured results', () => {
    const stamped = (ms: number, message: SessionMessage) =>
      ({ ...message, timestamp: new Date(ms).toISOString() }) as SessionMessage;
    const mainMessages: SessionMessage[] = [
      stamped(
        1_000,
        stored('assistant', [
          toolUse('bash_user', 'Bash', {
            command: 'pnpm test',
            description: 'Run test suite',
          }),
          toolUse('bash_timeout', 'Bash', {
            command: 'pnpm dev',
          }),
          toolUse('bash_msg', 'Bash', {
            command: 'pnpm build',
          }),
          toolUse('bash_structured', 'Bash', {
            command: 'pnpm check',
          }),
        ]),
      ),
      stamped(
        2_000,
        stored('user', [
          toolResult(
            'bash_user',
            'Command was manually backgrounded by user with ID: b_user. Output is being written to: /tmp/b_user.output.',
          ),
          toolResult(
            'bash_timeout',
            'Command did not complete within its 120s timeout and was moved to the background (ID: b_timeout). Output is being written to: /tmp/b_timeout.output.',
          ),
          toolResult(
            'bash_msg',
            'Command was moved to the background (ID: b_msg) so that a message could be delivered. Output is being written to: /tmp/b_msg.output.',
          ),
        ]),
      ),
      {
        ...stamped(2_500, stored('user', [toolResult('bash_structured', 'Moved to background.')])),
        toolUseResult: {
          backgroundTaskId: 'b_struct',
          backgroundOutputPath: '/tmp/b_struct.output',
        },
      } as SessionMessage,
      stamped(
        5_000,
        stored(
          'user',
          '<task-notification>\n<task-id>b_user</task-id>\n<tool-use-id>bash_user</tool-use-id>\n<status>completed</status>\n<summary>Background command "Run test suite" completed (exit code 0)</summary>\n</task-notification>',
        ),
      ),
    ];

    const { spawns, spawnIdByTaskId } = historyWithSpawns(mainMessages, []);
    const user = spawns.find((s) => s.id === 'bash_user');
    const timeout = spawns.find((s) => s.id === 'bash_timeout');
    const msg = spawns.find((s) => s.id === 'bash_msg');
    const structured = spawns.find((s) => s.id === 'bash_structured');

    assert.ok(user);
    assert.equal(user.kind, 'shell');
    assert.equal(user.status, 'completed');
    assert.equal(user.command, 'pnpm test');
    assert.equal(user.subtitle, 'pnpm test');
    assert.equal(user.title, 'Run test suite');
    assert.equal(user.toolUseId, 'bash_user');
    assert.deepEqual(user.stretches, [{ state: 'ended', startedAt: 1_000, endedAt: 5_000 }]);

    assert.ok(timeout);
    assert.equal(timeout.status, 'stopped');
    assert.equal(timeout.command, 'pnpm dev');
    assert.equal(timeout.toolUseId, 'bash_timeout');
    assert.deepEqual(timeout.stretches, [
      { state: 'endUnknown', startedAt: 1_000, lastSeenAt: null },
    ]);

    assert.ok(msg);
    assert.equal(msg.status, 'stopped');
    assert.equal(msg.command, 'pnpm build');

    assert.ok(structured);
    assert.equal(structured.status, 'stopped');
    assert.equal(structured.command, 'pnpm check');

    assert.equal(spawnIdByTaskId.get('b_user'), 'bash_user');
    assert.equal(spawnIdByTaskId.get('b_timeout'), 'bash_timeout');
    assert.equal(spawnIdByTaskId.get('b_msg'), 'bash_msg');
    assert.equal(spawnIdByTaskId.get('b_struct'), 'bash_structured');
  });

  it('does not invent phantom shells from ordinary Bash output quoting background phrases or agentId', () => {
    const mainMessages: SessionMessage[] = [
      stored('assistant', [
        toolUse('bash_grep', 'Bash', { command: 'rg "background with ID:"' }),
        toolUse('bash_agent_text', 'Bash', { command: 'cat log.txt' }),
      ]),
      stored('user', [
        toolResult(
          'bash_grep',
          "transcript.test.ts:646: toolResult('sh-ok', 'Command running in background with ID: b_fake')\nCommand running in background with ID: b_fake2",
        ),
        toolResult('bash_agent_text', 'started\nagentId: abc123\ndone'),
      ]),
    ];

    const { spawns, spawnIdByTaskId } = historyWithSpawns(mainMessages, []);
    assert.deepEqual(spawns, []);
    assert.equal(spawnIdByTaskId.size, 0);
  });

  it('restores a dynamically promoted shell launched inside a sub-agent', () => {
    const mainMessages: SessionMessage[] = [
      stored('assistant', [
        toolUse('toolu_agent', 'Agent', {
          description: 'Worker',
          prompt: 'Run background server',
          run_in_background: true,
        }),
      ]),
      stored('user', [
        toolResult('toolu_agent', 'Async agent launched successfully.\nagentId: sub-1'),
      ]),
    ];
    const subagentMessages: SessionMessage[] = [
      stored('assistant', [
        toolUse('bash_nested', 'Bash', {
          command: 'pnpm dev',
          description: 'Nested server',
        }),
      ]),
      stored('user', [
        toolResult(
          'bash_nested',
          'Command was manually backgrounded by user with ID: b_nested. Output is being written to: /tmp/b_nested.output.',
        ),
      ]),
    ];

    const { spawns, spawnIdByTaskId } = historyWithSpawns(mainMessages, [
      { agentId: 'sub-1', messages: subagentMessages },
    ]);
    const nested = spawns.find((s) => s.id === 'bash_nested');
    assert.ok(nested);
    assert.equal(nested.kind, 'shell');
    assert.equal(nested.status, 'stopped');
    assert.equal(nested.command, 'pnpm dev');
    assert.equal(nested.subtitle, 'pnpm dev');
    assert.equal(nested.title, 'Nested server');
    assert.equal(nested.toolUseId, 'bash_nested');
    assert.equal(nested.parentToolUseId, 'toolu_agent');
    assert.equal(spawnIdByTaskId.get('b_nested'), 'bash_nested');
  });

  it('orders sub-agent completion before a later main-chain resumption when interrupted', () => {
    const stamped = (ms: number, message: SessionMessage) =>
      ({ ...message, timestamp: new Date(ms).toISOString() }) as SessionMessage;
    const mainMessages: SessionMessage[] = [
      stamped(
        1_000,
        stored('assistant', [
          toolUse('toolu_agent_a', 'Agent', {
            description: 'Agent A',
            prompt: 'Coordinate',
            run_in_background: true,
          }),
        ]),
      ),
      stamped(
        1_100,
        stored('user', [
          toolResult('toolu_agent_a', 'Async agent launched successfully.\nagentId: sub-a'),
        ]),
      ),
      stamped(
        5_000,
        stored('assistant', [
          toolUse('toolu_send_b', 'SendMessage', { to: 'sub-b', message: 'Follow up' }),
        ]),
      ),
      {
        ...stamped(
          5_100,
          stored('user', [toolResult('toolu_send_b', '{"success":true,"resumedAgentId":"sub-b"}')]),
        ),
        toolUseResult: { success: true, resumedAgentId: 'sub-b' },
      } as SessionMessage,
    ];
    const agentAMessages: SessionMessage[] = [
      stamped(
        2_000,
        stored('assistant', [
          toolUse('toolu_agent_b', 'Agent', {
            description: 'Agent B',
            prompt: 'Inspect',
            run_in_background: true,
          }),
        ]),
      ),
      stamped(
        2_100,
        stored('user', [
          toolResult('toolu_agent_b', 'Async agent launched successfully.\nagentId: sub-b'),
        ]),
      ),
      stamped(
        3_000,
        stored(
          'user',
          '<task-notification>\n<task-id>sub-b</task-id>\n<tool-use-id>toolu_agent_b</tool-use-id>\n<status>completed</status>\n<summary>Agent B done</summary>\n</task-notification>',
        ),
      ),
    ];

    const { spawns } = historyWithSpawns(mainMessages, [
      { agentId: 'sub-a', messages: agentAMessages },
      { agentId: 'sub-b', messages: [] },
    ]);
    const agentB = spawns.find((s) => s.id === 'toolu_agent_b');
    assert.ok(agentB);
    assert.equal(agentB.status, 'stopped');
    assert.deepEqual(agentB.stretches, [
      { state: 'ended', startedAt: 2_000, endedAt: 3_000 },
      { state: 'endUnknown', startedAt: 5_100, lastSeenAt: null },
    ]);
  });
});

describe('stored job times', () => {
  const stamped = (ms: number, message: SessionMessage) =>
    ({ ...message, timestamp: new Date(ms).toISOString() }) as SessionMessage;
  const finished = (taskId: string, toolUseId: string, extra = '') =>
    stored(
      'user',
      `<task-notification>\n<task-id>${taskId}</task-id>\n<tool-use-id>${toolUseId}</tool-use-id>\n<status>completed</status>\n<summary>Background command "x" completed (exit code 0)</summary>\n${extra}</task-notification>`,
    );
  const background = { run_in_background: true };
  const messages = [
    stamped(
      1_000,
      stored('assistant', [
        toolUse('fg', 'Bash', { command: 'pnpm check' }),
        toolUse('sh', 'Bash', { command: 'sleep 95', ...background }),
        toolUse('lost', 'Bash', { command: 'sleep 99', ...background }),
        toolUse('ag', 'Agent', { description: 'a', prompt: 'p', ...background }),
      ]),
    ),
    stamped(
      96_000,
      stored('user', [
        toolResult('fg', 'ok'),
        toolResult('sh', 'Command running in background with ID: b1'),
        toolResult('lost', 'Command running in background with ID: b2'),
        toolResult('ag', 'Async agent launched successfully.\nagentId: a1 (internal)'),
      ]),
    ),
    stamped(97_000, finished('b1', 'sh')),
    stamped(98_000, finished('a1', 'ag', '<duration_ms>60000</duration_ms>\n')),
    stamped(
      500_000,
      stored('assistant', [toolUse('send', 'SendMessage', { to: 'a1', message: 'm' })]),
    ),
    {
      ...stamped(501_000, stored('user', [toolResult('send', 'Resumed')])),
      toolUseResult: { resumedAgentId: 'a1' },
    } as SessionMessage,
    stamped(530_000, finished('a1', 'send')),
  ];
  const read = () => {
    const { history, spawns } = historyWithSpawns(messages, []);
    return { history, stretches: Object.fromEntries(spawns.map((s) => [s.id, s.stretches])) };
  };

  it('come from the stored rows, one stretch per time an agent worked, unknown where a job was cut off', () => {
    const { history, stretches } = read();
    assert.deepEqual(stretches, {
      sh: [{ state: 'ended', startedAt: 1_000, endedAt: 97_000 }],
      lost: [{ state: 'endUnknown', startedAt: 1_000, lastSeenAt: null }],
      ag: [
        { state: 'ended', startedAt: 1_000, endedAt: 61_000 },
        { state: 'ended', startedAt: 501_000, endedAt: 530_000 },
      ],
    });
    const row = (tag: LiveSdkEntry['_tag']) =>
      history.find(
        (entry) => entry._tag === tag && 'toolUseId' in entry && entry.toolUseId === 'fg',
      );
    assert.partialDeepStrictEqual(row('toolCall'), { startedAt: 1_000 });
    assert.partialDeepStrictEqual(row('toolResult'), { finishedAt: 96_000 });
  });

  it('never end before the last sign of work', () => {
    const { spawns } = historyWithSpawns(
      [
        ...messages.slice(0, 2),
        stamped(
          100_000,
          finished(
            'a1',
            'ag',
            '<note>This agent stopped with background work of its own still running.</note>\n',
          ),
        ),
        stamped(150_000, finished('a1', 'ag', '<duration_ms>20000</duration_ms>\n')),
      ],
      [],
    );
    assert.deepEqual(spawns.find((spawn) => spawn.id === 'ag')?.stretches, [
      { state: 'ended', startedAt: 1_000, endedAt: 100_000 },
    ]);
  });

  it('are the same whenever the session is opened', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
    const early = read();
    t.mock.timers.setTime(90_000_000_000);
    assert.deepEqual(read(), early);
  });
});
