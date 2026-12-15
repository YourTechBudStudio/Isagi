/**
 * Pure projections of what agy reports into Fluidcast `WorkerEntry`s, shared by the worker's attach (stored
 * history) and `connect` (live turns): ACP tool calls as a `toolCall` and its `toolResult`, `update_steps` as a
 * `status`, and `brain/` subagent transcript steps as entries nested under the call that started the subagent.
 * Conventions follow Isagi's Claude and Codex workers: tool input and output are capped at 4000 characters,
 * thinking is an empty `thinking` marker (never its text), and stored history never has `turnEnd`.
 */
import {
  classifyToolCall,
  extractToolResultDetail,
  normalizeChecklistStepState,
  oneThinkingPerStretch,
  type ChecklistStep,
  type LiveSdkEntry,
  type SpawnRecord,
} from '../../drivers/sdk/index.js';
import type { AgyTranscriptStep } from '../transcript.js';
import type { AcpSessionUpdate, AcpToolCallFields } from './acp-updates.js';
import type { AgySubagentWithSteps } from './brain-watch.js';

export const thinkingMarker = (parentToolUseId: string | null): LiveSdkEntry => ({
  _tag: 'thinking',
  parentToolUseId,
  summary: '',
});

/** The status line for a subagent whose starting call is not in the transcript. */
export const unplacedSubagent =
  "This subagent's history could not be placed under the call that started it.";

// ---------------------------------------------------------------------------------------------------------------
// ACP tool calls
// ---------------------------------------------------------------------------------------------------------------

/** agy's plan tool: shown as a `status` line, not as a call. */
const stepsToolName = 'update_steps';

const isNonEmptyPlainObject = (value: unknown): boolean =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  Object.keys(value as Record<string, unknown>).length > 0;

const isEmptyPlainObject = (value: unknown): boolean =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  Object.keys(value as Record<string, unknown>).length === 0;

/**
 * A tool call's fields so far: a `tool_call_update` leaves absent fields unchanged, and preserves
 * non-empty `known.rawInput` whenever `update.rawInput` is `undefined` or an empty plain object `{}`.
 */
export const mergeToolCall = (
  known: AcpToolCallFields | undefined,
  update: AcpToolCallFields,
): AcpToolCallFields => {
  if (known === undefined) return update;
  const preserveRawInput =
    isNonEmptyPlainObject(known.rawInput) &&
    (update.rawInput === undefined || isEmptyPlainObject(update.rawInput));
  return {
    ...known,
    ...update,
    ...(preserveRawInput ? { rawInput: known.rawInput } : {}),
  };
};

export const isStepsCall = (call: AcpToolCallFields) => call.name === stepsToolName;

export const isTerminalStatus = (status: string | undefined) =>
  status === 'completed' || status === 'failed';

/** The tool's own name (an agy extension), else ACP's title, else its kind. */
const toolName = (call: AcpToolCallFields) => call.name ?? call.title ?? call.kind ?? 'tool';

const stringify = (value: unknown): string => {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value ?? {}) ?? '';
  } catch {
    return '';
  }
};

export const toolCallSpawn = (
  call: AcpToolCallFields,
  parentToolUseId: string | null,
  nowMs = Date.now(),
): SpawnRecord | null => {
  const name = toolName(call);
  const rawInput = recordOf(call.rawInput);
  const classified = classifyToolCall({
    toolUseId: call.toolCallId,
    name,
    rawInput: { ...rawInput },
    kindHint: call.kind ?? null,
    parentToolUseId,
    startedAt: nowMs,
  });
  return classified.spawn;
};

export const toolCallEntry = (
  call: AcpToolCallFields,
  parentToolUseId: string | null,
  nowMs = Date.now(),
): LiveSdkEntry => {
  const name = toolName(call);
  const rawInput = recordOf(call.rawInput);
  const inputText = stringify(call.rawInput ?? {});
  const classified = classifyToolCall({
    toolUseId: call.toolCallId,
    name,
    rawInput: { ...rawInput },
    inputText,
    kindHint: call.kind ?? null,
    parentToolUseId,
    startedAt: nowMs,
  });
  return {
    _tag: 'toolCall',
    parentToolUseId,
    toolUseId: call.toolCallId,
    name,
    input: inputText,
    truncated: false,
    category: classified.category,
    summary: classified.summary,
    startedAt: nowMs,
    ...(classified.spawn ? { spawnId: classified.spawn.id } : {}),
  };
};

const recordOf = (value: unknown): Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** The readable parts of ACP tool content: text blocks, and the paths of diffs. */
const contentText = (content: readonly unknown[] | undefined): string =>
  (content ?? [])
    .flatMap((item) => {
      const record = recordOf(item);
      if (record.type === 'content') {
        const block = recordOf(record.content);
        return block.type === 'text' && typeof block.text === 'string' ? [block.text] : [];
      }
      if (record.type === 'diff' && typeof record.path === 'string')
        return [`diff: ${record.path}`];
      return [];
    })
    .join('\n');

/** A command's exit code from agy's `rawOutput` (`exit_code`, or `exitCode`). */
const exitCode = (output: unknown): number | null => {
  const record = recordOf(output);
  const code = record.exit_code ?? record.exitCode;
  return typeof code === 'number' ? code : null;
};

/** Readable output from an ACP tool call: content blocks first, else stringified `rawOutput`. */
export const toolOutputText = (call: AcpToolCallFields): string => {
  const fromContent = contentText(call.content);
  return fromContent !== '' || call.rawOutput === undefined
    ? fromContent
    : stringify(call.rawOutput);
};

export const toolResultEntry = (
  call: AcpToolCallFields,
  parentToolUseId: string | null,
  nowMs = Date.now(),
): LiveSdkEntry => {
  const text = toolOutputText(call);
  const code = exitCode(call.rawOutput);
  const isError = call.status === 'failed' || (code !== null && code !== 0);
  const name = toolName(call);
  const rawInput = recordOf(call.rawInput);
  const classified = classifyToolCall({
    toolUseId: call.toolCallId,
    name,
    rawInput: { ...rawInput },
    kindHint: call.kind ?? null,
    parentToolUseId,
    startedAt: nowMs,
  });
  const diffItem = (call.content ?? []).find(
    (c) => isNonEmptyPlainObject(c) && recordOf(c)['type'] === 'diff',
  );
  const diffRec = diffItem ? recordOf(diffItem) : null;
  const detail = extractToolResultDetail({
    toolName: name,
    category: classified.category,
    rawInput: { ...rawInput },
    content: text,
    exitCode: code,
    ...(diffRec && typeof diffRec['oldText'] === 'string' ? { before: diffRec['oldText'] } : {}),
    ...(diffRec && typeof diffRec['newText'] === 'string' ? { after: diffRec['newText'] } : {}),
  });
  return {
    _tag: 'toolResult',
    parentToolUseId,
    toolUseId: call.toolCallId,
    content: text,
    truncated: false,
    isError,
    detail,
    finishedAt: nowMs,
  };
};

/** `update_steps`'s steps as a typed `checklist` entry, or null until its input lists them. */
export const stepsStatus = (
  call: AcpToolCallFields,
  parentToolUseId: string | null,
): LiveSdkEntry | null => {
  const rawSteps = recordOf(call.rawInput).steps;
  if (!Array.isArray(rawSteps)) return null;
  const steps = rawSteps.flatMap((step): readonly ChecklistStep[] => {
    const record = recordOf(step);
    return typeof record.title === 'string'
      ? [
          {
            state: normalizeChecklistStepState(
              typeof record.status === 'string' ? record.status : undefined,
            ),
            title: record.title,
          },
        ]
      : [];
  });
  return steps.length === 0 ? null : { _tag: 'checklist', parentToolUseId, steps };
};

// ---------------------------------------------------------------------------------------------------------------
// Subagent transcript steps
// ---------------------------------------------------------------------------------------------------------------

/**
 * The calls a subagent made that still wait for a result, oldest first. agy's transcript records no call IDs: each
 * call gets `<childId>:<stepIndex>:<n>`, and each `GENERIC` result step answers the oldest waiting call.
 */
export interface ChildStepsState {
  readonly waiting: readonly string[];
}

export const initialChildSteps: ChildStepsState = { waiting: [] };

/**
 * One subagent's transcript steps as entries under `parentToolUseId`: a thinking marker, text and tool calls for a
 * planner response, a tool result for a `GENERIC` step, and a `status` for a failure. Prompts, system messages and
 * checkpoints are left out. Never `null` as the parent: a subagent's text must never be read as the main agent's.
 */
export function childStepsToEntries(
  state: ChildStepsState,
  steps: readonly AgyTranscriptStep[],
  child: { readonly conversationId: string; readonly parentToolUseId: string },
): readonly [ChildStepsState, readonly LiveSdkEntry[]] {
  const parentToolUseId = child.parentToolUseId;
  const waiting = [...state.waiting];
  const entries: LiveSdkEntry[] = [];
  for (const step of steps) {
    switch (step.type) {
      case 'PLANNER_RESPONSE': {
        if (step.thinking) entries.push(thinkingMarker(parentToolUseId));
        if (step.content?.trim())
          entries.push({ _tag: 'text', parentToolUseId, text: step.content });
        step.toolCalls.forEach((call, index) => {
          const toolUseId = `${child.conversationId}:${step.stepIndex ?? 'x'}:${index}`;
          const input = stringify(call.args ?? {});
          waiting.push(toolUseId);
          entries.push({
            _tag: 'toolCall',
            parentToolUseId,
            toolUseId,
            name: call.name,
            input,
            truncated: false,
          });
        });
        if (step.status === 'ERROR' && step.error) {
          entries.push({ _tag: 'status', parentToolUseId, text: step.error });
        }
        break;
      }
      case 'GENERIC': {
        const toolUseId = waiting.shift();
        if (toolUseId === undefined) break;
        const content = step.content ?? step.error ?? '';
        entries.push({
          _tag: 'toolResult',
          parentToolUseId,
          toolUseId,
          content,
          truncated: false,
          isError: step.status === 'ERROR' || step.error !== null,
        });
        break;
      }
      case 'ERROR_MESSAGE':
        entries.push({
          _tag: 'status',
          parentToolUseId,
          text: step.error ?? step.content ?? 'The subagent hit an error.',
        });
        break;
      default:
        break;
    }
  }
  return [{ waiting }, entries];
}

/**
 * Where a subagent's entries nest. A direct child of the root nests under the root's call that started it; any other
 * subagent (a grandchild, whose starting call has no ID in its parent's transcript, or a child whose call is
 * unknown) nests under its own conversation ID, and is `placed: false`.
 */
export function subagentAnchor(
  subagent: {
    readonly conversationId: string;
    readonly parentConversationId: string;
    readonly parentToolCallId: string | null;
  },
  rootSessionId: string,
): { readonly parentToolUseId: string; readonly placed: boolean } {
  return subagent.parentConversationId === rootSessionId && subagent.parentToolCallId !== null
    ? { parentToolUseId: subagent.parentToolCallId, placed: true }
    : { parentToolUseId: subagent.conversationId, placed: false };
}

/** Where an unplaced subagent's status line goes: under its parent subagent's anchor, else under its own. */
export function unplacedStatusParent(
  subagent: { readonly conversationId: string; readonly parentConversationId: string },
  anchorOf: (conversationId: string) => string | undefined,
): string {
  return anchorOf(subagent.parentConversationId) ?? subagent.conversationId;
}

// ---------------------------------------------------------------------------------------------------------------
// Stored history
// ---------------------------------------------------------------------------------------------------------------

/**
 * Builds a `kind: 'shell'` spawn record for a non-daemon `execute` command that agy carried into
 * the background after `PromptAnswered`, so the Chat UI can show it in the Overview, promote its
 * transcript row to a clickable `SpawnRow`, and open its details/output in the right sidebar.
 */
export const backgroundCommandSpawn = (
  call: AcpToolCallFields,
  status: SpawnRecord['status'],
  options?: { readonly startedAt?: number; readonly nowMs?: number },
): SpawnRecord | null => {
  if (call.kind !== 'execute') return null;
  const nowMs = options?.nowMs ?? Date.now();
  const startedAt = options?.startedAt ?? nowMs;
  const rawInput = recordOf(call.rawInput);
  const command =
    typeof rawInput.CommandLine === 'string' && rawInput.CommandLine.trim() !== ''
      ? rawInput.CommandLine.trim()
      : (call.title ?? toolName(call));
  const title =
    typeof rawInput.toolSummary === 'string' && rawInput.toolSummary.trim() !== ''
      ? rawInput.toolSummary.trim()
      : command;
  return {
    id: call.toolCallId,
    kind: 'shell',
    title,
    subtitle: command,
    status,
    parentToolUseId: null,
    toolUseId: call.toolCallId,
    startedAt,
    endedAt: status === 'running' ? null : nowMs,
    canReply: false,
    canStop: false,
    outputTail: toolOutputText(call),
  };
};

/** Builds the settled spawn record for a finished or interrupted main-agent call, updating workflow status too. */
export const settledSpawn = (
  call: AcpToolCallFields,
  status: Exclude<SpawnRecord['status'], 'running'>,
  nowMs = Date.now(),
): SpawnRecord | null => {
  const spawn = toolCallSpawn(call, null, nowMs);
  if (spawn === null) return null;
  return {
    ...spawn,
    status,
    endedAt: nowMs,
    ...(spawn.kind === 'shell' ? { outputTail: toolOutputText(call) } : {}),
    ...(spawn.workflow !== undefined
      ? { workflow: { ...spawn.workflow, status, endedAt: nowMs } }
      : {}),
  };
};

/** Every call's fields as finally known across `updates`, so a call shows fields filled in by later updates. */
function mergedToolCalls(updates: readonly AcpSessionUpdate[]): Map<string, AcpToolCallFields> {
  const calls = new Map<string, AcpToolCallFields>();
  for (const update of updates) {
    if (update.kind === 'tool_call' || update.kind === 'tool_call_update') {
      calls.set(
        update.toolCall.toolCallId,
        mergeToolCall(calls.get(update.toolCall.toolCallId), update.toolCall),
      );
    }
  }
  return calls;
}

/** The main agent's stored transcript, as `session/load` replays it, before subagents are nested into it. */
function replayEntries(updates: readonly AcpSessionUpdate[]): LiveSdkEntry[] {
  const calls = mergedToolCalls(updates);
  const entries: LiveSdkEntry[] = [];
  const shown = new Set<string>();
  const answered = new Set<string>();
  /** The message being read: consecutive chunks of one kind are one prompt or one text. */
  const text: { kind: 'prompt' | 'text' | null; value: string } = { kind: null, value: '' };
  const flush = () => {
    if (text.kind !== null && text.value.trim() !== '') {
      entries.push(
        text.kind === 'prompt'
          ? { _tag: 'prompt', parentToolUseId: null, isMeta: false, text: text.value }
          : { _tag: 'text', parentToolUseId: null, text: text.value },
      );
    }
    text.kind = null;
    text.value = '';
  };
  for (const update of updates) {
    switch (update.kind) {
      case 'user_message_chunk':
      case 'agent_message_chunk': {
        if (update.text === null) break;
        const kind = update.kind === 'user_message_chunk' ? 'prompt' : 'text';
        if (text.kind !== kind) flush();
        text.kind = kind;
        text.value += update.text;
        break;
      }
      case 'agent_thought_chunk':
        flush();
        entries.push(thinkingMarker(null));
        break;
      case 'tool_call':
      case 'tool_call_update': {
        flush();
        const id = update.toolCall.toolCallId;
        const call = calls.get(id)!;
        if (isStepsCall(call)) {
          if (shown.has(id)) break;
          shown.add(id);
          const status = stepsStatus(call, null);
          if (status !== null) entries.push(status);
          break;
        }
        if (!shown.has(id)) {
          shown.add(id);
          entries.push(toolCallEntry(call, null));
        }
        if (isTerminalStatus(update.toolCall.status) && !answered.has(id)) {
          answered.add(id);
          entries.push(toolResultEntry(call, null));
        }
        break;
      }
      default:
        break;
    }
  }
  flush();
  return entries;
}

/**
 * The spawns a stored session's main-agent calls started (a `run_workflow` run, a subagent), as the
 * live turn records them: a call that finished is `completed` or `failed`; one without a result was
 * cut off with its process and is `stopped`. Without these a restored call's `spawnId` names no spawn
 * and its row is dropped.
 */
export function replayToSpawns(
  updates: readonly AcpSessionUpdate[],
  nowMs = Date.now(),
): readonly SpawnRecord[] {
  const calls = mergedToolCalls(updates);
  return [...calls.values()].flatMap((call): SpawnRecord[] => {
    if (isStepsCall(call)) return [];
    const status =
      call.status === 'failed' ? 'failed' : call.status === 'completed' ? 'completed' : 'stopped';
    const spawn =
      settledSpawn(call, status, nowMs) ??
      (status === 'stopped' ? backgroundCommandSpawn(call, 'stopped', { nowMs }) : null);
    return spawn === null ? [] : [spawn];
  });
}

/**
 * A stored session as entries: the main agent's replay, with each subagent read from `brain/` inserted right after
 * the call that started it (before that call's result) and nested under it. A grandchild, or a child whose call is
 * not in the replay, follows its parent subagent's entries (the root's: the end) under its own conversation ID,
 * after a status line saying it could not be placed. A subagent whose parent chain loops or leaves the tree is left
 * out. Never ends in `turnEnd`.
 */
export function replayToHistory(input: {
  readonly rootSessionId: string;
  readonly updates: readonly AcpSessionUpdate[];
  readonly subagents: readonly AgySubagentWithSteps[];
}): ReadonlyArray<LiveSdkEntry> {
  const { rootSessionId } = input;
  const main = replayEntries(input.updates);
  const mainCalls = new Set(
    main.flatMap((entry) => (entry._tag === 'toolCall' ? [entry.toolUseId] : [])),
  );
  const byId = new Map(input.subagents.map((subagent) => [subagent.conversationId, subagent]));
  const reachesRoot = (conversationId: string) => {
    const seen = new Set<string>();
    let current = byId.get(conversationId);
    while (current !== undefined && !seen.has(current.conversationId)) {
      seen.add(current.conversationId);
      if (current.parentConversationId === rootSessionId) return true;
      current = byId.get(current.parentConversationId);
    }
    return false;
  };
  const kept = input.subagents.filter((subagent) => reachesRoot(subagent.conversationId));
  const anchors = new Map<string, { parentToolUseId: string; placed: boolean }>();
  for (const subagent of kept) {
    const anchor = subagentAnchor(subagent, rootSessionId);
    anchors.set(
      subagent.conversationId,
      anchor.placed && !mainCalls.has(anchor.parentToolUseId)
        ? { parentToolUseId: subagent.conversationId, placed: false }
        : anchor,
    );
  }
  const childrenOf = (parent: string) =>
    kept.filter((subagent) => subagent.parentConversationId === parent);

  const render = (subagent: AgySubagentWithSteps): LiveSdkEntry[] => {
    const anchor = anchors.get(subagent.conversationId)!;
    const [, entries] = childStepsToEntries(initialChildSteps, subagent.steps, {
      conversationId: subagent.conversationId,
      parentToolUseId: anchor.parentToolUseId,
    });
    const header: LiveSdkEntry[] = anchor.placed
      ? []
      : [
          {
            _tag: 'status',
            parentToolUseId: unplacedStatusParent(
              subagent,
              (id) => anchors.get(id)?.parentToolUseId,
            ),
            text: unplacedSubagent,
          },
        ];
    return [...header, ...entries, ...childrenOf(subagent.conversationId).flatMap(render)];
  };

  const direct = childrenOf(rootSessionId);
  const placedUnder = new Map<string, AgySubagentWithSteps[]>();
  const unplaced: AgySubagentWithSteps[] = [];
  for (const subagent of direct) {
    const anchor = anchors.get(subagent.conversationId)!;
    if (anchor.placed) {
      placedUnder.set(anchor.parentToolUseId, [
        ...(placedUnder.get(anchor.parentToolUseId) ?? []),
        subagent,
      ]);
    } else unplaced.push(subagent);
  }
  const nested = main.flatMap((entry) =>
    entry._tag === 'toolCall'
      ? [entry, ...(placedUnder.get(entry.toolUseId) ?? []).flatMap(render)]
      : [entry],
  );
  return oneThinkingPerStretch([...nested, ...unplaced.flatMap(render)]);
}
