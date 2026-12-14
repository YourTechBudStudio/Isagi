/**
 * Claude Code frames and stored history as `LiveSdkEntry`s. Pure.
 *
 * Live frames and stored messages share one block normaliser. Full structured tool inputs/outputs
 * flow through `classifier.ts` and `LiveSdkSession` (bounded at 256 KiB in memory); Fluidcast and
 * `sdk-events.jsonl` apply their own 4,000-char caps at their boundaries.
 */
import type { SDKMessage, SessionMessage } from '@anthropic-ai/claude-agent-sdk';

import {
  classifyToolCall,
  extractToolResultDetail,
  oneThinkingPerStretch,
  type LiveSdkEntry,
  type SpawnRecord,
  type ToolCategory,
} from '../../drivers/sdk/index.js';
import { type RateLimit, turnOutcome } from './failure.js';

type Block = Readonly<Record<string, unknown>>;
type NonPromptEntry = Exclude<LiveSdkEntry, { readonly _tag: 'prompt' }>;

export interface TrackedToolCallMeta {
  readonly name: string;
  readonly category: ToolCategory;
  readonly rawInput: Record<string, unknown>;
}

const isRecord = (value: unknown): value is Block =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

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

const assistantEntries = (
  content: unknown,
  parentToolUseId: string | null,
  history: boolean,
  toolMeta?: Map<string, TrackedToolCallMeta>,
  spawns?: SpawnRecord[],
  nowMs = Date.now(),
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
    const rawInput = isRecord(block['input']) ? (block['input'] as Record<string, unknown>) : {};
    const inputText = JSON.stringify(rawInput);
    const classified = classifyToolCall({
      toolUseId,
      name,
      rawInput,
      inputText,
      parentToolUseId,
      startedAt: nowMs,
    });
    toolMeta?.set(toolUseId, { name, category: classified.category, rawInput });
    if (classified.spawn && spawns) {
      // Restored background shells from prior runtimes restore as stopped
      const spawn: SpawnRecord =
        history && classified.spawn.kind === 'shell'
          ? { ...classified.spawn, status: 'stopped' }
          : classified.spawn;
      spawns.push(spawn);
    }
    return [
      {
        _tag: 'toolCall',
        parentToolUseId,
        toolUseId,
        name,
        input: inputText,
        truncated: false,
        category: classified.category,
        summary: classified.summary,
        startedAt: nowMs,
        ...(classified.spawn ? { spawnId: classified.spawn.id } : {}),
      },
    ];
  });

const toolResultEntries = (
  content: unknown,
  parentToolUseId: string | null,
  toolMeta?: ReadonlyMap<string, TrackedToolCallMeta>,
  nowMs = Date.now(),
): ReadonlyArray<NonPromptEntry> =>
  blocksOf(content).flatMap((block): ReadonlyArray<NonPromptEntry> => {
    const toolUseId = stringField(block, 'tool_use_id');
    if (block['type'] !== 'tool_result' || toolUseId === undefined) return [];
    const text = toolResultText(block);
    const isError = block['is_error'] === true;
    const meta = toolMeta?.get(toolUseId);
    const detail = meta
      ? extractToolResultDetail({
          toolName: meta.name,
          category: meta.category,
          rawInput: meta.rawInput,
          content: text,
        })
      : undefined;
    return [
      {
        _tag: 'toolResult',
        parentToolUseId,
        toolUseId,
        content: text,
        truncated: false,
        isError,
        ...(detail !== undefined ? { detail } : {}),
        finishedAt: nowMs,
      },
    ];
  });

const isMetaUserMessage = (message: SessionMessage, text: string): boolean => {
  const raw = message as unknown as Block;
  if (raw['isMeta'] === true || raw['is_meta'] === true || raw['isCompactSummary'] === true) {
    return true;
  }
  const origin = raw['origin'];
  if (isRecord(origin) && origin['kind'] === 'task-notification') return true;
  return text.trimStart().startsWith('<task-notification>');
};

const storedUserEntries = (
  message: SessionMessage,
  content: unknown,
  parentToolUseId: string | null,
  toolMeta?: ReadonlyMap<string, TrackedToolCallMeta>,
): ReadonlyArray<LiveSdkEntry> => {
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
  const prompt: ReadonlyArray<LiveSdkEntry> =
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
  return [...prompt, ...toolResultEntries(content, parentToolUseId, toolMeta)];
};

/**
 * The entries of one live frame. A top-level result becomes its turn's `turnEnd`; `rateLimit` is
 * the rejected rate-limit event seen in that turn, if any. Replayed user messages are left out, and
 * so are `thinking_tokens` frames: the turn tracker turns those into thinking markers.
 */
export const frameEntries = (
  frame: SDKMessage,
  rateLimit: RateLimit | undefined,
  options?: {
    readonly toolMeta?: Map<string, TrackedToolCallMeta>;
    readonly spawns?: SpawnRecord[];
    readonly wasInterrupted?: boolean;
    readonly nowMs?: number;
  },
): ReadonlyArray<LiveSdkEntry> => {
  const nowMs = options?.nowMs ?? Date.now();
  switch (frame.type) {
    case 'assistant':
      return assistantEntries(
        frame.message.content,
        frame.parent_tool_use_id,
        false,
        options?.toolMeta,
        options?.spawns,
        nowMs,
      );
    case 'user':
      return 'isReplay' in frame && frame.isReplay
        ? []
        : toolResultEntries(
            frame.message.content,
            frame.parent_tool_use_id,
            options?.toolMeta,
            nowMs,
          );
    case 'result':
      return [
        {
          _tag: 'turnEnd',
          parentToolUseId: null,
          ...turnOutcome(frame, rateLimit, options?.wasInterrupted),
        },
      ];
    case 'system':
      return frame.subtype === 'task_progress' && frame.summary !== undefined
        ? [{ _tag: 'status', parentToolUseId: frame.tool_use_id ?? null, text: frame.summary }]
        : [];
    default:
      return [];
  }
};

/** Stored messages mapped to `LiveSdkEntry`s (used for main chain and workflow agent drill-down). */
export const storedMessageEntries = (
  messages: ReadonlyArray<SessionMessage>,
  parentToolUseId: string | null,
  toolMeta?: Map<string, TrackedToolCallMeta>,
  spawns?: SpawnRecord[],
): ReadonlyArray<LiveSdkEntry> =>
  messages.flatMap((message) => {
    if (!isRecord(message.message)) return [];
    const content = message.message['content'];
    switch (message.type) {
      case 'assistant':
        return assistantEntries(content, parentToolUseId, true, toolMeta, spawns);
      case 'user':
        return storedUserEntries(message, content, parentToolUseId, toolMeta);
      default:
        return [];
    }
  });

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

type Owner = string | null;

export const historyWithSpawns = (
  mainMessages: ReadonlyArray<SessionMessage>,
  subagents: ReadonlyArray<{
    readonly agentId: string;
    readonly messages: ReadonlyArray<SessionMessage>;
  }>,
): { readonly history: ReadonlyArray<LiveSdkEntry>; readonly spawns: ReadonlyArray<SpawnRecord> } => {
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

  const toolMeta = new Map<string, TrackedToolCallMeta>();
  const collectedSpawns: SpawnRecord[] = [];

  const render = (
    messages: ReadonlyArray<SessionMessage>,
    parentToolUseId: string | null,
  ): ReadonlyArray<LiveSdkEntry> =>
    storedMessageEntries(messages, parentToolUseId, toolMeta, collectedSpawns).flatMap((entry) =>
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

  const history = oneThinkingPerStretch(render(mainMessages, null));
  // Mark completed spawns whose toolResult exists in history
  const completedToolIds = new Set(
    history.filter((e): e is Extract<LiveSdkEntry, { _tag: 'toolResult' }> => e._tag === 'toolResult').map((e) => e.toolUseId),
  );
  const spawns = collectedSpawns
    .filter((s) => s.kind !== 'workflow') // Workflows are restored with full disk state by restoreClaudeWorkflowSpawns
    .map((s) =>
      s.status === 'running' && completedToolIds.has(s.id)
        ? { ...s, status: 'completed' as const }
        : s,
    );

  return { history, spawns };
};

export const historyEntries = (
  mainMessages: ReadonlyArray<SessionMessage>,
  subagents: ReadonlyArray<{
    readonly agentId: string;
    readonly messages: ReadonlyArray<SessionMessage>;
  }>,
): ReadonlyArray<LiveSdkEntry> => historyWithSpawns(mainMessages, subagents).history;
