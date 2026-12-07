/**
 * Claude Code frames and stored history as `WorkerEntry`s. Pure.
 *
 * Live frames and stored messages share one block normaliser. Message content is read through
 * small guards because stored messages are untyped (`SessionMessage.message` is `unknown`).
 */
import type { SDKMessage, SessionMessage } from '@anthropic-ai/claude-agent-sdk';
import type { WorkerEntry } from '@yourtechbudstudio/fluidcast-tool-agent';
import type { TranscriptEntry } from '@yourtechbudstudio/fluidcast-tool-agent/schema';

import { capped, oneThinkingPerStretch } from '../../sdk/index.js';
import { type RateLimit, turnOutcome } from './failure.js';

type Block = Readonly<Record<string, unknown>>;
type NonPromptEntry = Exclude<TranscriptEntry, { readonly _tag: 'prompt' }>;

const isRecord = (value: unknown): value is Block => typeof value === 'object' && value !== null;

const blocksOf = (content: unknown): ReadonlyArray<Block> =>
  Array.isArray(content) ? content.filter(isRecord) : [];

const stringField = (block: Block, key: string): string | undefined => {
  const value = block[key];
  return typeof value === 'string' ? value : undefined;
};

/** A `tool_result` block's text: a string, or its text blocks joined. Uncapped. */
const toolResultText = (block: Block): string => {
  const content = block['content'];
  if (typeof content === 'string') return content;
  return blocksOf(content)
    .flatMap((part) => {
      const text = part['type'] === 'text' ? stringField(part, 'text') : undefined;
      return text === undefined ? [] : [text];
    })
    .join('\n');
};

/**
 * Assistant content: text and tool calls, and, when `history` is set (stored messages), a
 * `thinking` marker per thinking block. Live thinking blocks are left out: they arrive only after
 * the thinking ends, and the turn tracker marks the stretch from `thinking_tokens` frames instead.
 * Other blocks are left out.
 */
const assistantEntries = (
  content: unknown,
  parentToolUseId: string | null,
  history: boolean,
): ReadonlyArray<NonPromptEntry> =>
  blocksOf(content).flatMap((block): ReadonlyArray<NonPromptEntry> => {
    if (block['type'] === 'thinking' || block['type'] === 'redacted_thinking') {
      return history ? [{ _tag: 'thinking', parentToolUseId, summary: '' }] : [];
    }
    if (block['type'] === 'text') {
      const text = stringField(block, 'text');
      return text === undefined || text === '' ? [] : [{ _tag: 'text', parentToolUseId, text }];
    }
    const toolUseId = stringField(block, 'id');
    const name = stringField(block, 'name');
    if (block['type'] !== 'tool_use' || toolUseId === undefined || name === undefined) return [];
    const input = capped(JSON.stringify(block['input'] ?? {}));
    return [
      {
        _tag: 'toolCall',
        parentToolUseId,
        toolUseId,
        name,
        input: input.text,
        truncated: input.truncated,
      },
    ];
  });

/** Tool results from a user message's content blocks. */
const toolResultEntries = (
  content: unknown,
  parentToolUseId: string | null,
): ReadonlyArray<NonPromptEntry> =>
  blocksOf(content).flatMap((block): ReadonlyArray<NonPromptEntry> => {
    const toolUseId = stringField(block, 'tool_use_id');
    if (block['type'] !== 'tool_result' || toolUseId === undefined) return [];
    const result = capped(toolResultText(block));
    return [
      {
        _tag: 'toolResult',
        parentToolUseId,
        toolUseId,
        content: result.text,
        truncated: result.truncated,
        isError: block['is_error'] === true,
      },
    ];
  });

/**
 * Whether a stored Claude user message is synthetic/meta rather than a real user turn:
 * `isMeta: true` or `is_meta: true` (the SDK's runtime field for `isMeta`, `isCompactSummary`, and
 * `isVisibleInTranscriptOnly`), `isCompactSummary: true`, `origin.kind === 'task-notification'`, or
 * text whose trimmed content starts with `<task-notification>`.
 */
const isMetaUserMessage = (message: SessionMessage, text: string): boolean => {
  const raw = message as unknown as Block;
  if (raw['isMeta'] === true || raw['is_meta'] === true || raw['isCompactSummary'] === true) {
    return true;
  }
  const origin = raw['origin'];
  if (isRecord(origin) && origin['kind'] === 'task-notification') return true;
  return text.trimStart().startsWith('<task-notification>');
};

/**
 * Stored user content: prompt text (marked with `isMeta`) and any tool results. Live user echoes
 * use `toolResultEntries` directly: `makeLiveWorker` emits prompts it sends.
 */
const storedUserEntries = (
  message: SessionMessage,
  content: unknown,
  parentToolUseId: string | null,
): ReadonlyArray<WorkerEntry> => {
  if (typeof content === 'string') {
    return [
      {
        _tag: 'prompt',
        parentToolUseId,
        text: content,
        isMeta: isMetaUserMessage(message, content),
      },
    ];
  }
  const blocks = blocksOf(content);
  const text = blocks
    .flatMap((block) => {
      const value = block['type'] === 'text' ? stringField(block, 'text') : undefined;
      return value === undefined ? [] : [value];
    })
    .join('\n\n');
  const prompt: ReadonlyArray<WorkerEntry> =
    text !== ''
      ? [
          {
            _tag: 'prompt',
            parentToolUseId,
            text,
            isMeta: isMetaUserMessage(message, text),
          },
        ]
      : [];
  return [...prompt, ...toolResultEntries(content, parentToolUseId)];
};

/**
 * The entries of one live frame. A top-level result becomes its turn's `turnEnd`; `rateLimit` is
 * the rejected rate-limit event seen in that turn, if any. Replayed user messages are left out, and
 * so are `thinking_tokens` frames: the turn tracker turns those into thinking markers.
 */
export const frameEntries = (
  frame: SDKMessage,
  rateLimit: RateLimit | undefined,
): ReadonlyArray<WorkerEntry> => {
  switch (frame.type) {
    case 'assistant':
      return assistantEntries(frame.message.content, frame.parent_tool_use_id, false);
    case 'user':
      return 'isReplay' in frame && frame.isReplay
        ? []
        : toolResultEntries(frame.message.content, frame.parent_tool_use_id);
    case 'result':
      return [{ _tag: 'turnEnd', parentToolUseId: null, ...turnOutcome(frame, rateLimit) }];
    case 'system':
      return frame.subtype === 'task_progress' && frame.summary !== undefined
        ? [{ _tag: 'status', parentToolUseId: frame.tool_use_id ?? null, text: frame.summary }]
        : [];
    default:
      return [];
  }
};

/** A stored message's entries, all with `parentToolUseId` (stored sessions record no results). */
const storedEntries = (
  messages: ReadonlyArray<SessionMessage>,
  parentToolUseId: string | null,
): ReadonlyArray<WorkerEntry> =>
  messages.flatMap((message) => {
    if (!isRecord(message.message)) return [];
    const content = message.message['content'];
    switch (message.type) {
      case 'assistant':
        return assistantEntries(content, parentToolUseId, true);
      case 'user':
        return storedUserEntries(message, content, parentToolUseId);
      default:
        return [];
    }
  });

/** Every tool call in stored messages, in order, with its name and its full result text. */
const storedCalls = (messages: ReadonlyArray<SessionMessage>) => {
  const calls: Array<{ readonly toolUseId: string; readonly name: string }> = [];
  const results = new Map<string, string>();
  for (const message of messages) {
    if (!isRecord(message.message)) continue;
    for (const block of blocksOf(message.message['content'])) {
      const id = stringField(block, 'id');
      const name = stringField(block, 'name');
      if (block['type'] === 'tool_use' && id !== undefined && name !== undefined) {
        calls.push({ toolUseId: id, name });
      }
      const answered = stringField(block, 'tool_use_id');
      if (block['type'] === 'tool_result' && answered !== undefined) {
        results.set(answered, toolResultText(block));
      }
    }
  }
  return { calls, results };
};

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The status under an unanswered `Agent` call whose subagent history could not be placed. */
export const unplacedSubagent = "This subagent's history could not be placed in this session.";

/** Where a list's entries live: the main chain (`null`), or a subagent by ID. */
type Owner = string | null;

/**
 * A stored session as entries: the main chain, with each earlier subagent inserted right after the
 * tool call that started it (before that call's result) and its entries nested under that call.
 * No `turnEnd` is invented: stored sessions record no turn results.
 *
 * A subagent's starting call is found by the first rule that matches:
 * 1. the `parent_tool_use_id` its messages report, when that call is in the history (in the main
 *    chain or another subagent, so subagents started by subagents nest under their parent's call);
 * 2. the earliest `Agent` (or older `Task`) call whose result has a line starting with exactly
 *    `agentId: <id>` followed by whitespace or the end of the line. Other tools mention agent IDs
 *    too (`SendMessage` results carry them in JSON), so nothing looser is accepted.
 * A subagent matched by no rule, or whose calls lead back to itself, is left out: its call is not
 * in this history (it was on a branch a rewind abandoned, for one), so it is not part of it. Its
 * prompt and timing are not evidence of which branch it ran on, so nothing weaker places it. An
 * unanswered `Agent` call with no subagent placed under it gets a `status` line under it saying so,
 * so incomplete history is never shown as complete. (Claude Code records each subagent's starting
 * call in a sidecar the SDK reports as `parent_tool_use_id`, so rule 1 places a subagent whose
 * call was stopped before its result was recorded.)
 *
 * Consecutive thinking blocks of one agent are one stretch, so they show one marker.
 */
export const historyEntries = (
  mainMessages: ReadonlyArray<SessionMessage>,
  subagents: ReadonlyArray<{
    readonly agentId: string;
    readonly messages: ReadonlyArray<SessionMessage>;
  }>,
): ReadonlyArray<WorkerEntry> => {
  const lists: ReadonlyArray<{
    readonly owner: Owner;
    readonly messages: ReadonlyArray<SessionMessage>;
  }> = [
    { owner: null, messages: mainMessages },
    ...subagents.map(({ agentId, messages }) => ({ owner: agentId, messages })),
  ];
  const calls = lists.flatMap(({ owner, messages }) => {
    const { calls: found, results } = storedCalls(messages);
    return found.map((call) => ({ ...call, owner, result: results.get(call.toolUseId) }));
  });
  const callOwner = new Map(calls.map((call) => [call.toolUseId, call.owner]));

  const anchorOf = (agentId: string, messages: ReadonlyArray<SessionMessage>) => {
    const reported = messages.find((message) => message.parent_tool_use_id !== null);
    const parent = reported?.parent_tool_use_id;
    if (parent !== undefined && parent !== null && callOwner.has(parent)) return parent;
    const line = new RegExp(`^agentId: ${escapeRegExp(agentId)}(?:\\s|$)`, 'm');
    return calls.find(
      (call) =>
        (call.name === 'Agent' || call.name === 'Task') &&
        call.result !== undefined &&
        line.test(call.result),
    )?.toolUseId;
  };
  const anchors = new Map<string, string>();
  for (const { agentId, messages } of subagents) {
    const anchor = anchorOf(agentId, messages);
    if (anchor !== undefined) anchors.set(agentId, anchor);
  }
  const unanswered = calls.filter(
    (call) => (call.name === 'Agent' || call.name === 'Task') && call.result === undefined,
  );
  // A subagent whose chain of starting calls leads back to itself cannot be placed.
  const inCycle = (agentId: string) => {
    const seen = new Set<Owner>();
    let owner: Owner | undefined = callOwner.get(anchors.get(agentId)!);
    while (owner !== undefined && owner !== null && !seen.has(owner)) {
      if (owner === agentId) return true;
      seen.add(owner);
      const anchor = anchors.get(owner);
      owner = anchor === undefined ? undefined : callOwner.get(anchor);
    }
    return false;
  };
  for (const agentId of [...anchors.keys()].filter(inCycle)) anchors.delete(agentId);

  const started = new Map<string, Array<string>>();
  for (const { agentId } of subagents) {
    const anchor = anchors.get(agentId);
    if (anchor !== undefined) started.set(anchor, [...(started.get(anchor) ?? []), agentId]);
  }
  const unplaced = new Set(
    unanswered.filter((call) => !started.has(call.toolUseId)).map((call) => call.toolUseId),
  );
  const messagesOf = new Map(subagents.map(({ agentId, messages }) => [agentId, messages]));

  const render = (
    messages: ReadonlyArray<SessionMessage>,
    parentToolUseId: string | null,
  ): ReadonlyArray<WorkerEntry> =>
    storedEntries(messages, parentToolUseId).flatMap((entry) =>
      entry._tag === 'toolCall'
        ? [
            entry,
            ...(started.get(entry.toolUseId) ?? []).flatMap((agentId) =>
              render(messagesOf.get(agentId)!, entry.toolUseId),
            ),
            ...(unplaced.has(entry.toolUseId)
              ? [
                  {
                    _tag: 'status',
                    parentToolUseId: entry.toolUseId,
                    text: unplacedSubagent,
                  } as const,
                ]
              : []),
          ]
        : [entry],
    );

  return oneThinkingPerStretch(render(mainMessages, null));
};
