/**
 * Codex thread items and stored threads as `LiveSdkEntry`s. Pure.
 *
 * Full structured inputs/outputs flow through `classifier.ts` and `LiveSdkSession` (bounded at
 * 256 KiB in memory); Fluidcast and `sdk-events.jsonl` apply their own 4,000-char caps.
 */
import { basename } from 'node:path';

import {
  classifyToolCall,
  extractToolResultDetail,
  normalizeChecklistStepState,
  oneThinkingPerStretch,
  summarizeToolCall,
  type ChecklistStep,
  type LiveSdkEntry,
  type LiveSdkTurnOutcome,
  type SpawnRecord,
} from '../../drivers/sdk/index.js';
import { errorInfoName, type Item } from './protocol.js';

type NonPromptEntry = Exclude<LiveSdkEntry, { readonly _tag: 'prompt' }>;

/** Items that are a tool call with a result. */
const toolItems: ReadonlySet<string> = new Set([
  'commandExecution',
  'fileChange',
  'mcpToolCall',
  'dynamicToolCall',
  'webSearch',
  'imageView',
  'imageGeneration',
  'collabAgentToolCall',
]);

const isSubagentStart = (item: Item) => item.type === 'subAgentActivity' && item.kind === 'started';

export const isToolItem = (item: Item): boolean =>
  toolItems.has(item.type) || isSubagentStart(item);

export const spawnedThreads = (item: Item): ReadonlyArray<string> => {
  if (item.type === 'collabAgentToolCall' && item.tool === 'spawnAgent') {
    return item.receiverThreadIds ?? [];
  }
  return isSubagentStart(item) && item.agentThreadId ? [item.agentThreadId] : [];
};

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null;

/**
 * The name a Codex tool item's row shows. Codex items carry a protocol type (`commandExecution`, `fileChange`), not a
 * tool name, so each gets the name the same kind of call has in the other harnesses. Sub-agent items keep their type:
 * the classifier intercepts them by it.
 */
export const toolNameOf = (item: Pick<Item, 'type' | 'server' | 'tool'>): string => {
  switch (item.type) {
    case 'commandExecution':
      return 'Shell';
    case 'fileChange':
      return 'Edit';
    case 'mcpToolCall':
      return `mcp:${item.server ?? ''}/${item.tool ?? ''}`;
    case 'dynamicToolCall':
      return item.tool ?? 'Tool';
    case 'webSearch':
      return 'WebSearch';
    case 'imageView':
      return 'ViewImage';
    case 'imageGeneration':
      return 'GenerateImage';
    default:
      return item.type;
  }
};

const callOf = (item: Item): { readonly name: string; readonly input: Record<string, unknown> } => {
  const name = toolNameOf(item);
  switch (item.type) {
    case 'commandExecution':
      return { name, input: { command: item.command, cwd: item.cwd } };
    case 'fileChange':
      return {
        name,
        input: {
          changes: (item.changes ?? []).map((change) => ({
            path: change.path,
            kind: change.kind?.type,
          })),
        },
      };
    case 'mcpToolCall':
      return { name, input: isRecord(item.arguments) ? { ...item.arguments } : {} };
    case 'dynamicToolCall':
      return {
        name,
        input: { namespace: item.namespace, tool: item.tool, arguments: item.arguments },
      };
    case 'webSearch':
      return { name, input: { query: item.query, action: item.action } };
    case 'imageView':
      return { name, input: { path: item.path } };
    case 'imageGeneration':
      return { name, input: { revisedPrompt: item.revisedPrompt } };
    case 'subAgentActivity':
      return {
        name,
        input: { kind: item.kind, agentThreadId: item.agentThreadId, agentPath: item.agentPath },
      };
    default:
      return {
        name,
        input: {
          tool: item.tool,
          receiverThreadIds: item.receiverThreadIds,
          prompt: item.prompt,
          model: item.model,
          reasoningEffort: item.reasoningEffort,
        },
      };
  }
};

/** Codex runs every command through a login shell (`/bin/zsh -lc 'ls -la'`); the row shows the command itself. */
const shellWrapper = /^(?:\S*\/)?(?:ba|z|da|k)?sh\s+-(?:lc|cl|c)\s+([\s\S]+)$/;

export const unwrappedShellCommand = (command: string): string => {
  const inner = shellWrapper.exec(command.trim())?.[1]?.trim();
  if (inner === undefined) return command;
  if (inner.length >= 2 && inner.startsWith("'") && inner.endsWith("'")) {
    return inner.slice(1, -1).replace(/'\\''/g, "'");
  }
  if (inner.length >= 2 && inner.startsWith('"') && inner.endsWith('"')) {
    return inner.slice(1, -1).replace(/\\(["\\$`])/g, '$1');
  }
  return inner;
};

/** A row summary that reads better than the classifier's generic one, for the items that have one. */
const summaryOf = (item: Item, name: string): string | null => {
  switch (item.type) {
    case 'commandExecution':
      return item.command
        ? summarizeToolCall(name, 'cmd', { command: unwrappedShellCommand(item.command) })
        : null;
    case 'fileChange': {
      const files = (item.changes ?? []).map((change) => basename(change.path));
      if (files.length === 0) return null;
      const joined = files.join(', ');
      return joined.length > 96 ? `${joined.slice(0, 93)}...` : joined;
    }
    default:
      return null;
  }
};

const mcpText = (result: unknown): string => {
  if (!isRecord(result)) return '';
  const content = result['content'];
  if (!Array.isArray(content)) return JSON.stringify(result);
  const texts = content.flatMap((block: unknown) =>
    isRecord(block) && block['type'] === 'text' && typeof block['text'] === 'string'
      ? [block['text']]
      : [],
  );
  return texts.length === content.length ? texts.join('\n') : JSON.stringify(content);
};

const failedStatus = (item: Item) => item.status === 'failed' || item.status === 'declined';

const resultOf = (item: Item): { readonly content: string; readonly isError: boolean } => {
  switch (item.type) {
    case 'commandExecution':
      return {
        content: item.aggregatedOutput ?? '',
        isError: failedStatus(item) || (typeof item.exitCode === 'number' && item.exitCode !== 0),
      };
    case 'fileChange':
      return {
        content: (item.changes ?? []).map((change) => change.diff ?? '').join('\n'),
        isError: failedStatus(item),
      };
    case 'mcpToolCall':
      return {
        content: item.error?.message ?? mcpText(item.result),
        isError: failedStatus(item) || (item.error !== undefined && item.error !== null),
      };
    case 'dynamicToolCall':
      return {
        content: (item.contentItems ?? []).flatMap((part) => part.text ?? []).join('\n'),
        isError: failedStatus(item) || item.success === false,
      };
    case 'imageGeneration':
      return {
        content: item.savedPath ?? '',
        isError: failedStatus(item) || (item.failure !== undefined && item.failure !== null),
      };
    case 'collabAgentToolCall':
      return {
        content: Object.entries(item.agentsStates ?? {})
          .flatMap(([thread, state]) =>
            state === undefined
              ? []
              : [`${thread}: ${state.status}${state.message ? `\n${state.message}` : ''}`],
          )
          .join('\n\n'),
        isError: failedStatus(item),
      };
    default:
      return { content: '', isError: failedStatus(item) };
  }
};

/** Synthesizes deterministic `(threadId, turnId, ordinal)` spawn key for Codex subagents. */
export function codexSubagentSpawnKey(threadId: string, turnId: string, ordinal: number): string {
  return `codex:${threadId}:${turnId}:${ordinal}`;
}

/** True only when the Codex item actually spawns a subagent (not `wait`/`sendInput`/`closeAgent`/`listAgents`). */
export const isSubagentSpawnItem = (item: Item): boolean =>
  (item.type === 'collabAgentToolCall' && item.tool === 'spawnAgent') || isSubagentStart(item);

export const toolCall = (
  item: Item,
  parentToolUseId: string | null,
  spawnKey?: string,
  nowMs = Date.now(),
): { readonly entry: NonPromptEntry; readonly spawn: SpawnRecord | null } => {
  const { name, input } = callOf(item);
  const inputText = JSON.stringify(input ?? {});
  const classified = classifyToolCall({
    toolUseId: item.id,
    name,
    rawInput: input,
    inputText,
    parentToolUseId,
    startedAt: nowMs,
  });
  let spawn = classified.spawn;
  if (spawn && spawn.kind === 'subagent') {
    if (!isSubagentSpawnItem(item)) {
      spawn = null;
    } else {
      spawn = {
        ...spawn,
        id: spawnKey ?? spawn.id,
        canReply: false,
        canStop: false,
      };
    }
  }
  return {
    entry: {
      _tag: 'toolCall',
      parentToolUseId,
      toolUseId: item.id,
      name,
      input: inputText,
      truncated: false,
      category: classified.category,
      summary: summaryOf(item, name) ?? classified.summary,
      startedAt: nowMs,
      ...(spawn ? { spawnId: spawn.id } : {}),
    },
    spawn,
  };
};

export const toolResult = (
  item: Item,
  parentToolUseId: string | null,
  nowMs = Date.now(),
): NonPromptEntry => {
  const { name, input } = callOf(item);
  const { content, isError } = resultOf(item);
  const classified = classifyToolCall({
    toolUseId: item.id,
    name,
    rawInput: input,
    parentToolUseId,
    startedAt: nowMs,
  });
  const detail = extractToolResultDetail({
    toolName: name,
    category: classified.category,
    rawInput: input,
    content,
    exitCode: typeof item.exitCode === 'number' ? item.exitCode : null,
  });
  return {
    _tag: 'toolResult',
    parentToolUseId,
    toolUseId: item.id,
    content,
    truncated: false,
    isError,
    detail,
    finishedAt: nowMs,
  };
};

const promptText = (item: Item): string =>
  (item.content ?? [])
    .flatMap((part) =>
      isRecord(part) && part['type'] === 'text' && typeof part['text'] === 'string'
        ? [part['text']]
        : [],
    )
    .join('\n\n');

export function completedEntries(
  item: Item,
  parentToolUseId: string | null,
  history: boolean,
  turnId?: string | undefined,
): ReadonlyArray<LiveSdkEntry> {
  switch (item.type) {
    case 'reasoning':
      return history ? [{ _tag: 'thinking', parentToolUseId, summary: '' }] : [];
    case 'agentMessage':
      return item.text ? [{ _tag: 'text', parentToolUseId, text: item.text }] : [];
    case 'plan':
      return item.text ? [{ _tag: 'status', parentToolUseId, text: item.text }] : [];
    case 'contextCompaction':
      return [{ _tag: 'status', parentToolUseId, text: 'Context compacted.' }];
    case 'userMessage': {
      const text = promptText(item);
      return history && text !== ''
        ? [
            {
              _tag: 'prompt',
              parentToolUseId,
              text,
              isMeta: false,
              ...(turnId !== undefined && turnId.length > 0 ? { id: turnId } : {}),
            },
          ]
        : [];
    }
    default:
      return [];
  }
}

export const planChecklistEntries = (
  explanation: string | undefined,
  plan: ReadonlyArray<{ readonly step: string; readonly status: string }>,
  parentToolUseId: string | null,
): ReadonlyArray<NonPromptEntry> => {
  if (plan.length === 0) return [];
  const trimmed = explanation?.trim();
  return [
    {
      _tag: 'checklist',
      parentToolUseId,
      steps: plan.map(({ step, status }): ChecklistStep => ({
        state: normalizeChecklistStepState(status),
        title: step,
      })),
      ...(trimmed && trimmed.length > 0 ? { explanation: trimmed } : {}),
    },
  ];
};

export const turnEnd = (
  status: string,
  errorInfo: unknown,
  resetsAt: number | undefined,
): NonPromptEntry => {
  if (status === 'completed') return { _tag: 'turnEnd', parentToolUseId: null, outcome: 'success' };
  if (status === 'interrupted') {
    return { _tag: 'turnEnd', parentToolUseId: null, outcome: 'interrupted' };
  }
  const rawName = errorInfoName(errorInfo);
  if (rawName === 'usageLimitExceeded') {
    return resetsAt !== undefined
      ? { _tag: 'turnEnd', parentToolUseId: null, outcome: 'usage_limit', resetsAt }
      : { _tag: 'turnEnd', parentToolUseId: null, outcome: 'usage_limit' };
  }
  const outcome: LiveSdkTurnOutcome = 'error';
  return {
    _tag: 'turnEnd',
    parentToolUseId: null,
    outcome,
    ...(rawName ? { message: rawName } : {}),
  };
};

export const historyWithSpawns = (
  mainThreadId: string,
  threads: ReadonlyMap<string, ReadonlyArray<Item>>,
  turnIdsByItemId?: ReadonlyMap<string, string>,
): {
  readonly history: ReadonlyArray<LiveSdkEntry>;
  readonly spawns: ReadonlyArray<SpawnRecord>;
} => {
  const rendered = new Set<string>();
  const spawns: SpawnRecord[] = [];
  const ordinalByTurn = new Map<string, number>();
  const seenTurnOpener = new Set<string>();

  const render = (
    threadId: string,
    parentToolUseId: string | null,
  ): ReadonlyArray<LiveSdkEntry> => {
    if (rendered.has(threadId)) return [];
    rendered.add(threadId);
    return (threads.get(threadId) ?? []).flatMap((item): ReadonlyArray<LiveSdkEntry> => {
      if (!isToolItem(item)) {
        let promptTurnId: string | undefined;
        if (item.type === 'userMessage' && parentToolUseId === null) {
          const turnId = turnIdsByItemId?.get(item.id);
          if (turnId !== undefined && !seenTurnOpener.has(turnId)) {
            seenTurnOpener.add(turnId);
            promptTurnId = turnId;
          }
        }
        return completedEntries(item, parentToolUseId, true, promptTurnId);
      }
      let key: string | undefined;
      if (isSubagentSpawnItem(item)) {
        const turnId = turnIdsByItemId?.get(item.id) ?? 'history';
        const bucket = `${threadId}:${turnId}`;
        const nextOrd = ordinalByTurn.get(bucket) ?? 0;
        ordinalByTurn.set(bucket, nextOrd + 1);
        key = codexSubagentSpawnKey(threadId, turnId, nextOrd);
      }
      const mapped = toolCall(item, parentToolUseId, key);
      if (mapped.spawn) {
        const failed = item.status === 'failed' || item.status === 'declined';
        spawns.push({ ...mapped.spawn, status: failed ? 'failed' : 'completed' });
      }
      return [
        mapped.entry,
        ...spawnedThreads(item).flatMap((child) => render(child, item.id)),
        toolResult(item, parentToolUseId),
      ];
    });
  };
  return { history: oneThinkingPerStretch(render(mainThreadId, null)), spawns };
};

export const historyEntries = (
  mainThreadId: string,
  threads: ReadonlyMap<string, ReadonlyArray<Item>>,
): ReadonlyArray<LiveSdkEntry> => historyWithSpawns(mainThreadId, threads).history;
