/**
 * Claude Code frames and stored history as `LiveSdkEntry`s. Pure.
 *
 * Live frames and stored messages share one block normaliser. Full structured tool inputs/outputs
 * flow through `classifier.ts` and `LiveSdkSession` (bounded at 256 KiB in memory); Fluidcast and
 * `sdk-events.jsonl` apply their own 4,000-char caps at their boundaries.
 */
import type { SDKMessage, SessionMessage } from '@anthropic-ai/claude-agent-sdk';

import {
  beginWork,
  buildShellSpawn,
  classifyToolCall,
  cutOffWork,
  endWork,
  extractToolResultDetail,
  oneThinkingPerStretch,
  resumeWork,
  type CompactionEntry,
  type JobStretches,
  type LiveSdkEntry,
  type SpawnRecord,
  type ToolCategory,
} from '../../drivers/sdk/index.js';
import {
  asString,
  bashBackgroundTaskIdFromResult,
  blocksOf,
  blockText,
  isAsyncAgentLaunchText,
  isRecord,
  settledTaskStatus,
  stringField,
  type UnknownRecord,
} from './blocks.js';
import { type RateLimit, turnOutcome } from './failure.js';
import {
  classifyClaudeSdkMessages,
  extractClaudeSkillText,
  isCompletedLocalCommandRow,
  type ClaudeRowKind,
} from './history-jsonl.js';
import { replyModel, type ClaudeSubagentRun } from './subagent-run.js';
import { endClaudeTask } from './task-end.js';
import { makeClaudeTaskTracker, type ClaudeTaskTracker } from './tasks.js';

type NonPromptEntry = Exclude<LiveSdkEntry, { readonly _tag: 'prompt' }>;

export interface TrackedToolCallMeta {
  readonly name: string;
  readonly category: ToolCategory;
  readonly rawInput: Record<string, unknown>;
}

/** Shared mutable projection state threaded through Claude frame and stored-history normalisation. */
export interface ProjectionContext {
  readonly toolMeta?: Map<string, TrackedToolCallMeta> | undefined;
  readonly tasks?: ClaudeTaskTracker | undefined;
  readonly spawns?: SpawnRecord[] | undefined;
  readonly rowKinds?: ReadonlyMap<string, ClaudeRowKind> | undefined;
  readonly compactionsByUuid?: ReadonlyMap<string, CompactionEntry> | undefined;
}

/** `at` is when the content was produced: a live frame's arrival or a stored row's own timestamp. */
const assistantEntries = (
  content: unknown,
  parentToolUseId: string | null,
  history: boolean,
  at: number | null,
  ctx?: ProjectionContext,
): ReadonlyArray<NonPromptEntry> => {
  return blocksOf(content).flatMap((block): ReadonlyArray<NonPromptEntry> => {
    if (block['type'] === 'thinking' || block['type'] === 'redacted_thinking') {
      if (!history && parentToolUseId === null) return [];
      const summary =
        parentToolUseId !== null && block['type'] === 'thinking'
          ? (stringField(block, 'thinking')?.trim() ?? '')
          : '';
      return [{ _tag: 'thinking', parentToolUseId, summary }];
    }
    if (block['type'] === 'text') {
      const text = stringField(block, 'text');
      return text === undefined || text === '' ? [] : [{ _tag: 'text', parentToolUseId, text }];
    }
    const toolUseId = stringField(block, 'id');
    const name = stringField(block, 'name');
    if (block['type'] !== 'tool_use' || toolUseId === undefined || name === undefined) return [];
    const rawInput = isRecord(block['input']) ? (block['input'] as Record<string, unknown>) : {};
    const taskEntries = ctx?.tasks?.onToolUse(toolUseId, name, rawInput, parentToolUseId);
    if (taskEntries !== undefined && taskEntries !== null) return taskEntries;
    const inputText = JSON.stringify(rawInput);
    const classified = classifyToolCall({
      toolUseId,
      name,
      rawInput,
      inputText,
      parentToolUseId,
      startedAt: at,
    });
    ctx?.toolMeta?.set(toolUseId, { name, category: classified.category, rawInput });
    if (classified.spawn && ctx?.spawns) {
      // Restored background shells from prior runtimes restore as stopped
      const spawn: SpawnRecord =
        history && classified.spawn.kind === 'shell'
          ? { ...classified.spawn, status: 'stopped' }
          : classified.spawn;
      ctx.spawns.push(spawn);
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
        startedAt: at ?? undefined,
        ...(classified.spawn ? { spawnId: classified.spawn.id } : {}),
      },
    ];
  });
};

const toolResultEntries = (
  content: unknown,
  parentToolUseId: string | null,
  at: number | null,
  ctx?: ProjectionContext,
): ReadonlyArray<NonPromptEntry> => {
  return blocksOf(content).flatMap((block): ReadonlyArray<NonPromptEntry> => {
    const toolUseId = stringField(block, 'tool_use_id');
    if (block['type'] !== 'tool_result' || toolUseId === undefined) return [];
    const text = blockText(block);
    if (ctx?.tasks?.onToolResult(toolUseId, text)) return [];
    const isError = block['is_error'] === true;
    const meta = ctx?.toolMeta?.get(toolUseId);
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
        finishedAt: at ?? undefined,
        durationMs: undefined,
      },
    ];
  });
};

export const isMetaUserMessage = (message: SessionMessage, text: string): boolean => {
  const raw = message as unknown as UnknownRecord;
  if (raw['isMeta'] === true || raw['is_meta'] === true || raw['isCompactSummary'] === true) {
    return true;
  }
  const origin = raw['origin'];
  if (isRecord(origin) && origin['kind'] === 'task-notification') return true;
  return text.trimStart().startsWith('<task-notification>');
};

/** When Claude wrote a stored row, if the row says. */
const storedTimestampMs = (message: SessionMessage): number | undefined => {
  const raw = message as unknown as UnknownRecord;
  const ts = raw['timestamp'];
  if (typeof ts === 'number' && Number.isFinite(ts)) return ts;
  if (typeof ts === 'string' && ts.length > 0) {
    const parsed = Date.parse(ts);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
};

const storedUserEntries = (
  message: SessionMessage,
  content: unknown,
  parentToolUseId: string | null,
  ctx?: ProjectionContext,
): ReadonlyArray<LiveSdkEntry> => {
  const rawId =
    typeof message.uuid === 'string' && message.uuid.length > 0 ? message.uuid : undefined;
  const rowKind =
    parentToolUseId === null && rawId !== undefined ? ctx?.rowKinds?.get(rawId) : undefined;
  if (
    parentToolUseId === null &&
    (rowKind === 'localCommand' ||
      rowKind === 'bash' ||
      rowKind === 'interrupt' ||
      isCompletedLocalCommandRow(message))
  ) {
    return [];
  }
  const createdAt = storedTimestampMs(message);
  if (typeof content === 'string') {
    const isMeta = isMetaUserMessage(message, content);
    const text =
      rowKind === 'skill' && !isMeta ? (extractClaudeSkillText(content) ?? content) : content;
    const id = parentToolUseId === null && !isMeta ? rawId : undefined;
    return [
      {
        _tag: 'prompt',
        parentToolUseId,
        text,
        isMeta,
        ...(id !== undefined ? { id } : {}),
        ...(createdAt !== undefined ? { createdAt } : {}),
      },
    ];
  }
  const blocks = blocksOf(content);
  const rawText = blocks
    .flatMap((block) => {
      const value = block['type'] === 'text' ? stringField(block, 'text') : undefined;
      return value === undefined ? [] : [value];
    })
    .join('\n\n');
  const isMeta = rawText !== '' ? isMetaUserMessage(message, rawText) : false;
  const text =
    rowKind === 'skill' && !isMeta ? (extractClaudeSkillText(rawText) ?? rawText) : rawText;
  const id = parentToolUseId === null && !isMeta ? rawId : undefined;
  const prompt: ReadonlyArray<LiveSdkEntry> =
    text !== ''
      ? [
          {
            _tag: 'prompt',
            parentToolUseId,
            text,
            isMeta,
            ...(id !== undefined ? { id } : {}),
            ...(createdAt !== undefined ? { createdAt } : {}),
          },
        ]
      : [];
  return [...prompt, ...toolResultEntries(content, parentToolUseId, createdAt ?? null, ctx)];
};

/**
 * The entries of one live frame. A top-level result becomes its turn's `turnEnd`; `rateLimit` is
 * the rejected rate-limit event seen in that turn, if any. Replayed user messages are left out, and
 * so are `thinking_tokens` frames: the turn tracker turns those into thinking markers.
 */
export const frameEntries = (
  frame: SDKMessage,
  rateLimit: RateLimit | undefined,
  options?: ProjectionContext & {
    readonly wasInterrupted?: boolean;
    /** When the frame arrived. */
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
        nowMs,
        options,
      );
    case 'user':
      return 'isReplay' in frame && frame.isReplay
        ? []
        : toolResultEntries(frame.message.content, frame.parent_tool_use_id, nowMs, options);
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
  ctx?: ProjectionContext,
): ReadonlyArray<LiveSdkEntry> =>
  messages.flatMap((message) => {
    const raw = message as unknown as UnknownRecord;
    if (
      parentToolUseId === null &&
      raw['type'] === 'system' &&
      raw['subtype'] === 'compact_boundary' &&
      typeof message.uuid === 'string'
    ) {
      const compaction = ctx?.compactionsByUuid?.get(message.uuid);
      return compaction ? [compaction] : [];
    }
    if (!isRecord(message.message)) return [];
    const content = message.message['content'];
    switch (message.type) {
      case 'assistant':
        return assistantEntries(
          content,
          parentToolUseId,
          true,
          storedTimestampMs(message) ?? null,
          ctx,
        );
      case 'user':
        return storedUserEntries(message, content, parentToolUseId, ctx);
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
        results.set(answered, blockText(block));
      }
    }
  }
  return { calls, results };
};

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The status under an unanswered `Agent` call whose subagent history could not be placed. */
export const unplacedSubagent = "This subagent's history could not be placed in this session.";

type Owner = string | null;

const tagText = (text: string, tag: string) =>
  new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(text)?.[1]?.trim();

const resumedAgentIdFromResult = (
  text: string,
  structured: UnknownRecord | undefined,
): string | undefined => {
  const fromStructured =
    asString(structured?.['resumedAgentId']) ?? asString(structured?.['revivedAgentId']);
  if (fromStructured !== undefined) return fromStructured;
  return /"(?:resumedAgentId|revivedAgentId)"\s*:\s*"([\w-]+)"/.exec(text)?.[1];
};

/** What the stored main chain says happened to a background task after its launch, in order. */
type StoredTaskReport =
  /** `durationMs` is how long the harness says the agent ran; shells do not report it. */
  | { readonly _tag: 'Finished'; readonly at: number | null; readonly durationMs: number | null }
  /** It paused on background work of its own, so it was still going. */
  | { readonly _tag: 'StillWorking'; readonly at: number | null }
  | { readonly _tag: 'Resumed'; readonly at: number | null };

interface StoredTask {
  readonly status: SpawnRecord['status'];
  readonly reports: readonly StoredTaskReport[];
}

/** The task's stretches of work, from its launch and what the main chain reported afterwards. */
const storedTaskStretches = (
  launchedAt: number | null,
  reports: readonly StoredTaskReport[],
): JobStretches => {
  let stretches = beginWork(launchedAt);
  let lastSeenAt: number | null = null;
  for (const report of reports) {
    switch (report._tag) {
      case 'Resumed':
        stretches = resumeWork(cutOffWork(stretches, lastSeenAt), report.at);
        lastSeenAt = null;
        break;
      case 'StillWorking':
        lastSeenAt = report.at;
        break;
      case 'Finished': {
        const { at, durationMs } = report;
        const previous = stretches.at(-1)!;
        if (previous.state !== 'running') {
          // It went back to work without the chain saying when: only its own duration can tell.
          const known = previous.state === 'ended' && at !== null && durationMs !== null;
          stretches = resumeWork(
            stretches,
            known ? Math.max(previous.endedAt, at - durationMs) : null,
          );
        }
        stretches = endClaudeTask(stretches, { durationMs, heardAt: at, lastSeenAt });
        lastSeenAt = null;
        break;
      }
    }
  }
  return cutOffWork(stretches, lastSeenAt);
};

/**
 * The final status of each background task the stored main and sub-agent transcripts were notified
 * about, keyed by the tool use that started it, with the reports that time it. An interim
 * notification (an agent still waiting on its own background work) is not final, and a later
 * notification for the same tool use replaces an earlier one. A `SendMessage` resumption payload
 * (`resumedAgentId` / `revivedAgentId`) without a subsequent final notification clears the prior
 * settled status so the interrupted turn restores as `stopped`.
 */
const settledBackgroundTasks = (
  messageLists: ReadonlyArray<ReadonlyArray<SessionMessage>>,
  callNameById: ReadonlyMap<string, string>,
  initialBindings?: ReadonlyMap<string, string>,
): {
  readonly settled: ReadonlyMap<string, StoredTask>;
  readonly toolUseOfTask: ReadonlyMap<string, string>;
} => {
  const settled = new Map<string, StoredTask>();
  const report = (
    toolUseId: string,
    status: SpawnRecord['status'],
    reported: StoredTaskReport,
  ): void => {
    settled.set(toolUseId, {
      status,
      reports: [...(settled.get(toolUseId)?.reports ?? []), reported],
    });
  };
  // A later notification may name only its task id, so collect launch bindings across every list
  // first: from anchored subagents, structured or anchored launch results, and notifications that
  // name both. Once bound, keep the original tool use so follow-up `SendMessage` notifications
  // settle the original spawn.
  const toolUseOfTask = new Map<string, string>(initialBindings);

  interface OrderedUserMessage {
    readonly content: unknown;
    readonly resultBlocks: ReadonlyArray<UnknownRecord>;
    readonly structured: UnknownRecord | undefined;
    readonly at: number | null;
    readonly sortTime: number;
    readonly listIndex: number;
    readonly msgIndex: number;
  }

  const orderedUserMessages: OrderedUserMessage[] = [];
  messageLists.forEach((messages, listIndex) => {
    let lastTimestamp: number | undefined;
    messages.forEach((message, msgIndex) => {
      if (message.type !== 'user' || !isRecord(message.message)) return;
      const raw = message as unknown as UnknownRecord;
      const ts = storedTimestampMs(message);
      if (ts !== undefined) lastTimestamp = ts;
      const at = ts ?? null;
      const content = message.message['content'];
      const resultBlocks = blocksOf(content).filter((block) => block['type'] === 'tool_result');
      const structured =
        resultBlocks.length === 1
          ? isRecord(raw['toolUseResult'])
            ? raw['toolUseResult']
            : isRecord(raw['tool_use_result'])
              ? raw['tool_use_result']
              : undefined
          : undefined;
      for (const block of resultBlocks) {
        const answered = stringField(block, 'tool_use_id');
        if (answered === undefined) continue;
        const resultText = blockText(block);
        const toolName = callNameById.get(answered);
        if (toolName === 'Bash') {
          const bgTaskId = bashBackgroundTaskIdFromResult(resultText, structured);
          if (bgTaskId !== undefined && !toolUseOfTask.has(bgTaskId)) {
            toolUseOfTask.set(bgTaskId, answered);
          }
        } else if (toolName === 'Agent' || toolName === 'Task') {
          const launched = /^agentId: ([\w-]+)/m.exec(resultText);
          if (launched?.[1] !== undefined && !toolUseOfTask.has(launched[1])) {
            toolUseOfTask.set(launched[1], answered);
          }
        }
      }
      const text = blockText({ content });
      if (text.includes('<task-notification>')) {
        const taskId = tagText(text, 'task-id');
        const named = tagText(text, 'tool-use-id');
        if (taskId !== undefined && named !== undefined && !toolUseOfTask.has(taskId)) {
          toolUseOfTask.set(taskId, named);
        }
      }
      orderedUserMessages.push({
        content,
        resultBlocks,
        structured,
        at,
        sortTime: ts ?? lastTimestamp ?? Number.MAX_SAFE_INTEGER,
        listIndex,
        msgIndex,
      });
    });
  });

  // Apply resumption and completion reports in chronological order across main and sub-agent
  // transcripts so older sub-agent reports never overwrite newer main-chain resumptions (or vice
  // versa), keeping each list's own order when timestamps are missing or equal.
  orderedUserMessages.sort(
    (a, b) => a.sortTime - b.sortTime || a.listIndex - b.listIndex || a.msgIndex - b.msgIndex,
  );

  for (const { content, resultBlocks, structured, at } of orderedUserMessages) {
    for (const block of resultBlocks) {
      const answered = stringField(block, 'tool_use_id');
      if (answered === undefined) continue;
      const resultText = blockText(block);
      const resumedId = resumedAgentIdFromResult(resultText, structured);
      if (resumedId !== undefined) {
        const resumedToolUse = toolUseOfTask.get(resumedId);
        if (resumedToolUse !== undefined) {
          report(resumedToolUse, 'stopped', { _tag: 'Resumed', at });
        }
      }
    }
    const text = blockText({ content });
    if (!text.includes('<task-notification>')) continue;
    const taskId = tagText(text, 'task-id');
    const named = tagText(text, 'tool-use-id');
    const existingToolUse = taskId === undefined ? undefined : toolUseOfTask.get(taskId);
    const toolUseId = existingToolUse ?? named;
    const status = tagText(text, 'status');
    if (toolUseId === undefined || status === undefined) continue;
    if (tagText(text, 'note')?.includes('background work of its own still running')) {
      report(toolUseId, 'stopped', { _tag: 'StillWorking', at });
      continue;
    }
    const durationMs = Number(/<duration_ms>\s*(\d+)\s*<\/duration_ms>/.exec(text)?.[1]);
    report(toolUseId, settledTaskStatus(status, tagText(text, 'summary')), {
      _tag: 'Finished',
      at,
      durationMs: Number.isNaN(durationMs) ? null : durationMs,
    });
  }
  return { settled, toolUseOfTask };
};

export const historyWithSpawns = (
  mainMessages: ReadonlyArray<SessionMessage>,
  subagents: ReadonlyArray<{
    readonly agentId: string;
    readonly messages: ReadonlyArray<SessionMessage>;
    readonly run?: ClaudeSubagentRun | null | undefined;
  }>,
  options?: {
    readonly rowKinds?: ReadonlyMap<string, ClaudeRowKind> | undefined;
    readonly compactionsByUuid?: ReadonlyMap<string, CompactionEntry> | undefined;
  },
): {
  readonly history: ReadonlyArray<LiveSdkEntry>;
  readonly spawns: ReadonlyArray<SpawnRecord>;
  readonly tasks: ClaudeTaskTracker;
  readonly spawnIdByTaskId: ReadonlyMap<string, string>;
} => {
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
  const runOf = new Map(subagents.map(({ agentId, run }) => [agentId, run]));

  const toolMeta = new Map<string, TrackedToolCallMeta>();
  const tasks = makeClaudeTaskTracker();
  const collectedSpawns: SpawnRecord[] = [];
  const rowKinds = options?.rowKinds ?? classifyClaudeSdkMessages(mainMessages);
  const ctx: ProjectionContext = {
    toolMeta,
    spawns: collectedSpawns,
    tasks,
    rowKinds,
    compactionsByUuid: options?.compactionsByUuid,
  };

  const render = (
    messages: ReadonlyArray<SessionMessage>,
    parentToolUseId: string | null,
  ): ReadonlyArray<LiveSdkEntry> =>
    storedMessageEntries(messages, parentToolUseId, ctx).flatMap((entry) =>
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
  const toolCallById = new Map<string, Extract<LiveSdkEntry, { _tag: 'toolCall' }>>();
  const toolResultById = new Map<string, Extract<LiveSdkEntry, { _tag: 'toolResult' }>>();
  for (const e of history) {
    if (e._tag === 'toolCall') toolCallById.set(e.toolUseId, e);
    if (e._tag === 'toolResult') toolResultById.set(e.toolUseId, e);
  }
  /** What a sub-agent's own transcript says about it. */
  const childMetaFor = (
    spawnId: string,
  ): {
    readonly model?: string;
    readonly run?: ClaudeSubagentRun;
    readonly prompt?: string;
  } => {
    const agents = (started.get(spawnId) ?? []).map((agentId) => ({
      messages: messagesOf.get(agentId) ?? [],
      run: runOf.get(agentId) ?? null,
    }));
    const messages = agents.flatMap((agent) => agent.messages);
    const run = agents.findLast((agent) => agent.run !== null)?.run;
    const model =
      run?.model ??
      messages
        .filter((message) => message.type === 'assistant')
        .map((message) => replyModel(message.message))
        .findLast((candidate) => candidate !== null);
    const prompt = messages
      .filter((message) => message.type === 'user' && isRecord(message.message))
      .map((message) => ({
        message,
        text: blockText({ content: (message.message as UnknownRecord)['content'] }).trim(),
      }))
      .find(({ message, text }) => text.length > 0 && !isMetaUserMessage(message, text))?.text;
    return {
      ...(model !== undefined && model !== null ? { model } : {}),
      ...(run !== undefined && run !== null ? { run } : {}),
      ...(prompt !== undefined ? { prompt } : {}),
    };
  };
  const callNameById = new Map(calls.map((call) => [call.toolUseId, call.name]));
  const { settled, toolUseOfTask } = settledBackgroundTasks(
    lists.map((list) => list.messages),
    callNameById,
    anchors,
  );
  // Reconstruct Bash calls that were promoted to background shells without `run_in_background: true`.
  const collectedSpawnIds = new Set(collectedSpawns.map((s) => s.id));
  const promotedShellIds = new Set<string>([...settled.keys(), ...toolUseOfTask.values()]);
  for (const toolUseId of promotedShellIds) {
    if (collectedSpawnIds.has(toolUseId)) continue;
    const meta = toolMeta.get(toolUseId);
    if (meta?.name !== 'Bash') continue;
    const callEntry = toolCallById.get(toolUseId);
    collectedSpawns.push(
      buildShellSpawn({
        id: toolUseId,
        command: asString(meta.rawInput['command']) ?? null,
        title: asString(meta.rawInput['description']),
        parentToolUseId: callEntry?.parentToolUseId ?? null,
        toolUseId,
        status: 'stopped',
        stretches: beginWork(callEntry?.startedAt ?? null),
        canStop: true,
      }),
    );
    collectedSpawnIds.add(toolUseId);
  }
  const spawns = collectedSpawns
    .filter((s) => s.kind !== 'workflow') // Workflows are restored with full disk state by restoreClaudeWorkflows
    .map((rawSpawn): SpawnRecord => {
      let s = rawSpawn;
      if (s.kind === 'subagent') {
        const child = childMetaFor(s.id);
        const prompt = s.prompt ?? child.prompt;
        s = {
          ...s,
          ...(child.model !== undefined ? { model: child.model } : {}),
          ...(child.run !== undefined ? { effort: child.run.effort ?? undefined } : {}),
          ...(prompt !== undefined ? { prompt } : {}),
        };
      }
      const final = settled.get(s.id);
      if (final !== undefined && (s.kind === 'shell' || s.kind === 'subagent')) {
        return {
          ...s,
          status: final.status,
          stretches: storedTaskStretches(s.stretches[0]?.startedAt ?? null, final.reports),
        };
      }
      // A background agent or shell's tool result only says it launched. Without a final
      // notification it was still working when its process went away, so it restores as stopped.
      const rawInput = toolMeta.get(s.id)?.rawInput;
      const result = toolResultById.get(s.id);
      const isAsyncSubagent =
        s.kind === 'subagent' &&
        (rawInput?.['run_in_background'] === true ||
          (rawInput?.['run_in_background'] !== false &&
            result !== undefined &&
            isAsyncAgentLaunchText(result.content)));
      if (s.kind === 'shell' || isAsyncSubagent) {
        return { ...s, status: 'stopped', stretches: cutOffWork(s.stretches, null) };
      }
      if (s.status === 'running') {
        return {
          ...s,
          status: result !== undefined ? 'completed' : 'stopped',
          stretches: endWork(s.stretches, result?.finishedAt ?? null),
        };
      }
      return s;
    });

  const spawnIds = new Set(spawns.map((s) => s.id));
  const spawnIdByTaskId = new Map<string, string>();
  for (const [agentId, anchor] of anchors) {
    if (spawnIds.has(anchor)) spawnIdByTaskId.set(agentId, anchor);
  }
  for (const [taskId, toolUseId] of toolUseOfTask) {
    if (!spawnIdByTaskId.has(taskId) && spawnIds.has(toolUseId)) {
      spawnIdByTaskId.set(taskId, toolUseId);
    }
  }

  return { history, spawns, tasks, spawnIdByTaskId };
};

export const historyEntries = (
  mainMessages: ReadonlyArray<SessionMessage>,
  subagents: ReadonlyArray<{
    readonly agentId: string;
    readonly messages: ReadonlyArray<SessionMessage>;
  }>,
): ReadonlyArray<LiveSdkEntry> => historyWithSpawns(mainMessages, subagents).history;
