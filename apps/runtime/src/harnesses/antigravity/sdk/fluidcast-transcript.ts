/**
 * Pure projections of what agy reports into Fluidcast `WorkerEntry`s, shared by the worker's attach (stored
 * history) and `connect` (live turns): ACP tool calls as a `toolCall` and its `toolResult`, `update_steps` as a
 * `status`, and `brain/` subagent transcript steps as entries nested under the call that started the subagent.
 * Conventions follow Isagi's Claude and Codex workers: tool input and output are capped at 4000 characters,
 * thinking is an empty `thinking` marker (never its text), and only swarm agents' threads in stored history have
 * `turnEnd`.
 */
import {
  beginWork,
  classifyToolCall,
  cutOffWork,
  endWork,
  extractToolResultDetail,
  normalizeChecklistStepState,
  oneThinkingPerStretch,
  type ChecklistStep,
  type JobStretches,
  type LiveSdkEntry,
  type SpawnRecord,
  type ToolCategory,
} from '../../drivers/sdk/index.js';
import {
  splitAgyModelEffort,
  stepLastSeenAt,
  toolCompletedAt,
  unwrapAgyToolArgs,
  type AgyTranscriptStep,
} from '../transcript.js';
import type { AcpSessionUpdate, AcpToolCallFields } from './acp-updates.js';
import type {
  AgyBackgroundTaskRecords,
  AgyStartedBackgroundTask,
  AgySubagentNativeStatus,
} from './brain-records.js';
import type { AgySubagentWithSteps } from './brain-watch.js';
import { replayCallTimes, type AgyCallTimes } from './call-times.js';
import {
  alignAntigravityReplayWithSteps,
  renderAlignedAntigravityReplayWithAnchors,
} from './compaction-align.js';
import { backgroundTaskId, isTaskCancelledMessage, isUiOnlyStep } from './swarm.js';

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
const subagentToolNames = new Set(['invoke_subagent']);
const swarmToolNames = new Set(['swarm', 'post_message', 'read_board', 'swarm_wait']);

export interface ParentModelSettings {
  readonly model: string | null;
  readonly effort: string | null;
}

export const isSubagentSpawnCall = (call: AcpToolCallFields): boolean =>
  subagentToolNames.has(toolName(call));

export const isSwarmToolCall = (call: AcpToolCallFields): boolean => toolName(call) === 'swarm';

/** Plain, human-readable category and summary for Antigravity's native swarm tools. */
export function formatAntigravitySwarmToolCall(
  name: string,
  rawInput: Readonly<Record<string, unknown>>,
): { readonly category: ToolCategory; readonly summary: string } | null {
  if (!swarmToolNames.has(name)) return null;
  if (name === 'post_message') {
    const body = typeof rawInput.text === 'string' ? rawInput.text.trim() : '';
    const mention = /^(@[A-Za-z0-9_-]+)/.exec(body)?.[1];
    return {
      category: 'cmd',
      summary: mention ? `Post to ${mention}` : 'Post to swarm board',
    };
  }
  if (name === 'read_board') {
    return { category: 'explore', summary: 'Read swarm board' };
  }
  if (name === 'swarm_wait') {
    return { category: 'explore', summary: 'Wait for swarm' };
  }
  // `swarm` tool: decide by `action`
  const action = typeof rawInput.action === 'string' ? rawInput.action.trim().toLowerCase() : '';
  const targetName = typeof rawInput.name === 'string' ? rawInput.name.trim() : '';
  const title = typeof rawInput.title === 'string' ? rawInput.title.trim() : '';
  switch (action) {
    case 'add': {
      const count =
        Array.isArray(rawInput.tasks) && rawInput.tasks.length > 0
          ? rawInput.tasks.length
          : typeof rawInput.n === 'number' && rawInput.n > 1
            ? rawInput.n
            : 1;
      const summary =
        count > 1 && targetName
          ? `Add ${count} @${targetName} agents`
          : targetName
            ? `Add @${targetName}`
            : 'Add swarm agent';
      return { category: 'cmd', summary };
    }
    case 'title':
      return {
        category: 'cmd',
        summary: title ? `Set swarm title: ${title}` : 'Set swarm title',
      };
    case 'status':
      return { category: 'explore', summary: 'Check swarm status' };
    case 'models':
      return { category: 'explore', summary: 'List swarm models' };
    case 'model':
      return {
        category: 'cmd',
        summary: targetName ? `Switch @${targetName} model` : 'Switch swarm model',
      };
    case 'kill':
      return {
        category: 'cmd',
        summary: targetName ? `Remove @${targetName}` : 'Remove swarm agent',
      };
    default:
      return { category: 'cmd', summary: 'Swarm' };
  }
}

/** First `swarm` tool call ID in replayed ACP updates (the anchor for the swarm row), or null. */
export function firstSwarmAnchorToolUseId(updates: readonly AcpSessionUpdate[]): string | null {
  const calls = mergedToolCalls(updates);
  for (const update of updates) {
    if (update.kind !== 'tool_call' && update.kind !== 'tool_call_update') continue;
    const call = calls.get(update.toolCall.toolCallId);
    if (call !== undefined && isSwarmToolCall(call)) return call.toolCallId;
  }
  return null;
}

/** Latest non-empty `PLANNER_RESPONSE.model` in a subagent's transcript steps, or null. */
export function latestTranscriptModel(steps: readonly AgyTranscriptStep[]): string | null {
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const step = steps[i]!;
    if (step.type === 'PLANNER_RESPONSE' && step.model && step.model.trim() !== '') {
      return step.model.trim();
    }
  }
  return null;
}

/**
 * Resolves a subagent spawn's `model` and `effort` in priority order:
 * 1. Authoritative `PLANNER_RESPONSE.model` from the child's transcript (split via `splitAgyModelEffort`).
 * 2. Explicit `Model` / `model` in the spawning call's input (unless `'inherit'` or omitted).
 * 3. Inherited from the parent's current `settings.model` / `settings.effort`.
 */
export function resolveSubagentModelEffort(input: {
  readonly transcriptModel?: string | null | undefined;
  readonly callRawInput?: unknown;
  readonly parentSettings?: ParentModelSettings | undefined;
}): { readonly model: string | null; readonly effort: string | null } {
  if (typeof input.transcriptModel === 'string' && input.transcriptModel.trim() !== '') {
    return splitAgyModelEffort(input.transcriptModel);
  }
  const raw = recordOf(input.callRawInput);
  const rawModel =
    typeof raw.Model === 'string'
      ? raw.Model.trim()
      : typeof raw.model === 'string'
        ? raw.model.trim()
        : '';
  const explicitEffort =
    typeof raw.effort === 'string' && raw.effort.trim() !== ''
      ? raw.effort.trim()
      : typeof raw.reasoningEffort === 'string' && raw.reasoningEffort.trim() !== ''
        ? raw.reasoningEffort.trim()
        : null;
  if (rawModel !== '' && rawModel !== 'inherit') {
    const split = splitAgyModelEffort(rawModel);
    return { model: split.model, effort: split.effort ?? explicitEffort };
  }
  const parent = input.parentSettings;
  if (parent?.model && parent.model.trim() !== '') {
    const split = splitAgyModelEffort(parent.model);
    return { model: split.model, effort: parent.effort ?? split.effort ?? explicitEffort };
  }
  return { model: null, effort: parent?.effort ?? explicitEffort };
}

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
  startedAt: number | null,
  parentSettings?: ParentModelSettings,
): SpawnRecord | null => {
  const name = toolName(call);
  const rawInput = recordOf(call.rawInput);
  const resolved = isSubagentSpawnCall(call)
    ? resolveSubagentModelEffort({ callRawInput: rawInput, parentSettings })
    : null;
  const classified = classifyToolCall({
    toolUseId: call.toolCallId,
    name,
    rawInput: { ...rawInput },
    kindHint: call.kind ?? null,
    ...(resolved !== null
      ? {
          subagentMeta: {
            ...(resolved.model !== null ? { model: resolved.model } : {}),
            ...(resolved.effort !== null ? { effort: resolved.effort } : {}),
          },
        }
      : {}),
    parentToolUseId,
    startedAt,
  });
  return classified.spawn;
};

export const toolCallEntry = (
  call: AcpToolCallFields,
  parentToolUseId: string | null,
  startedAt: number | null,
): LiveSdkEntry => {
  const name = toolName(call);
  const rawInput = recordOf(call.rawInput);
  const inputText = stringify(call.rawInput ?? {});
  const swarmFormat = formatAntigravitySwarmToolCall(name, rawInput);
  const classified = classifyToolCall({
    toolUseId: call.toolCallId,
    name,
    rawInput: { ...rawInput },
    inputText,
    kindHint: call.kind ?? null,
    parentToolUseId,
    startedAt,
  });
  return {
    _tag: 'toolCall',
    parentToolUseId,
    toolUseId: call.toolCallId,
    name,
    input: inputText,
    truncated: false,
    category: swarmFormat?.category ?? classified.category,
    summary: swarmFormat?.summary ?? classified.summary,
    ...(startedAt !== null ? { startedAt } : {}),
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
export const callExitCode = (output: unknown): number | null => {
  const record = recordOf(output);
  const code = record.exit_code ?? record.exitCode;
  return typeof code === 'number' ? code : null;
};

/** Terminal outcome of a tool/command call: `'failed'` when ACP failed or `exit_code` is non-zero. */
export const commandOutcome = (call: AcpToolCallFields): 'completed' | 'failed' => {
  const code = callExitCode(call.rawOutput);
  return call.status === 'failed' || (code !== null && code !== 0) ? 'failed' : 'completed';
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
  finishedAt: number | null,
): LiveSdkEntry => {
  const text = toolOutputText(call);
  const code = callExitCode(call.rawOutput);
  const isError = commandOutcome(call) === 'failed';
  const name = toolName(call);
  const rawInput = recordOf(call.rawInput);
  const classified = classifyToolCall({
    toolUseId: call.toolCallId,
    name,
    rawInput: { ...rawInput },
    kindHint: call.kind ?? null,
    parentToolUseId,
    startedAt: null,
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
    ...(finishedAt !== null ? { finishedAt } : {}),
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

/** Metadata kept for each pending child tool call so its paired `GENERIC` result can extract typed `detail`. */
export interface WaitingChildCall {
  readonly toolUseId: string;
  readonly name: string;
  readonly category: ToolCategory;
  readonly rawInput: Readonly<Record<string, unknown>>;
  /** True for `update_steps` calls rendered as `checklist`; their `GENERIC` result is consumed silently. */
  readonly skipResult?: boolean;
}

interface HeldChildResult {
  readonly entry: LiveSdkEntry;
  /** The background task it was handed to; `null` for a cancelled call. */
  readonly taskId: string | null;
}

/**
 * The calls a subagent made that still wait for a result, oldest first. agy's transcript records no call IDs: each
 * call gets `<childId>:<stepIndex>:<n>`, and each `GENERIC` result step answers the oldest waiting call. Results
 * directly follow their calls, so any other step means the calls still waiting were cut off (by a Stop or an agy
 * restart) and never get one.
 */
export interface ChildStepsState {
  readonly waiting: readonly WaitingChildCall[];
  /** `swarm_wait` succeeded in the current turn: the turn ends with its last pending result. */
  readonly waited?: boolean | undefined;
  /**
   * Results that may turn out to be a Stop's doing, held until a later step tells: a cancelled call,
   * or a command handed to the background.
   */
  readonly held?: readonly HeldChildResult[] | undefined;
  /** When the newest step was made, kept while calls wait or results are held: a cut-off turn ended here. */
  readonly lastStepAt?: number | undefined;
}

export const initialChildSteps: ChildStepsState = { waiting: [] };

/**
 * One subagent's transcript steps as entries under `parentToolUseId`: a thinking entry, text and classified tool
 * calls for a planner response, a typed tool result for a `GENERIC` step, and a `status` for a failure. Prompts,
 * system messages and checkpoints are left out. Never `null` as the parent: a subagent's text must never be read
 * as the main agent's.
 */
export function childStepsToEntries(
  state: ChildStepsState,
  steps: readonly AgyTranscriptStep[],
  child: {
    readonly conversationId: string;
    readonly parentToolUseId: string;
    /**
     * A swarm agent. The sub-agents it starts are not published, so its calls stay ordinary tool
     * rows, and each of its turns ends in a `turnEnd`, so the time it sleeps is not read as work.
     */
    readonly swarmMember?: boolean | undefined;
  },
): readonly [ChildStepsState, readonly LiveSdkEntry[]] {
  const parentToolUseId = child.parentToolUseId;
  const waiting = [...state.waiting];
  let waited = state.waited === true;
  let held = state.held ?? [];
  let lastStepAt = state.lastStepAt;
  const entries: LiveSdkEntry[] = [];
  const releaseHeld = () => {
    entries.push(...held.map((result) => result.entry));
    held = [];
  };
  /** A swarm agent's turn ends as `isSwarmTurnEnded` reads it: with no calls, or once a wait succeeded. */
  const endTurn = (outcome: 'success' | 'interrupted') => {
    waited = false;
    // An agent that went on or ended by itself got these results; one that was cut off did not.
    if (outcome === 'success') releaseHeld();
    held = [];
    if (child.swarmMember !== true) return;
    entries.push({
      _tag: 'turnEnd',
      parentToolUseId,
      outcome,
      ...(lastStepAt !== undefined ? { createdAt: lastStepAt } : {}),
    });
  };
  for (const step of steps) {
    if (isUiOnlyStep(step)) continue;
    if (step.type !== 'GENERIC') {
      const cutOff =
        waiting.length > 0 ||
        (step.type !== 'PLANNER_RESPONSE' &&
          held.some(({ taskId }) => taskId === null || isTaskCancelledMessage(step, taskId)));
      if (cutOff) {
        waiting.length = 0;
        endTurn('interrupted');
      } else if (step.type === 'PLANNER_RESPONSE') releaseHeld();
    }
    // A message can arrive long after the held turn's last step, before the one that says why.
    if (held.length > 0 && step.type === 'SYSTEM_MESSAGE') continue;
    lastStepAt = stepLastSeenAt(step) ?? lastStepAt;
    switch (step.type) {
      case 'PLANNER_RESPONSE': {
        if (step.thinking) {
          entries.push({
            _tag: 'thinking',
            parentToolUseId,
            summary: step.thinking.trim(),
            ...(step.createdAt !== null ? { startedAt: step.createdAt } : {}),
          });
        }
        if (step.content?.trim()) {
          entries.push({ _tag: 'text', parentToolUseId, text: step.content });
        }
        const startedAt = step.createdAt;
        step.toolCalls.forEach((call, index) => {
          const toolUseId = `${child.conversationId}:${step.stepIndex ?? 'x'}:${index}`;
          const rawInput = unwrapAgyToolArgs(call.args);
          if (call.name === stepsToolName) {
            const status = stepsStatus(
              { toolCallId: toolUseId, name: call.name, rawInput },
              parentToolUseId,
            );
            if (status !== null) entries.push(status);
            waiting.push({
              toolUseId,
              name: call.name,
              category: 'explore',
              rawInput,
              skipResult: true,
            });
            return;
          }
          const input = stringify(rawInput);
          const swarmFormat = formatAntigravitySwarmToolCall(call.name, rawInput);
          const classified = classifyToolCall({
            toolUseId,
            name: call.name,
            rawInput,
            inputText: input,
            parentToolUseId,
            startedAt,
          });
          const category = swarmFormat?.category ?? classified.category;
          const summary = swarmFormat?.summary ?? classified.summary;
          waiting.push({
            toolUseId,
            name: call.name,
            category,
            rawInput,
          });
          entries.push({
            _tag: 'toolCall',
            parentToolUseId,
            toolUseId,
            name: call.name,
            input,
            truncated: false,
            category,
            summary,
            ...(startedAt !== null ? { startedAt } : {}),
            ...(classified.spawn && child.swarmMember !== true
              ? { spawnId: classified.spawn.id }
              : {}),
          });
        });
        if (step.status === 'ERROR' && step.error) {
          entries.push({ _tag: 'status', parentToolUseId, text: step.error });
        }
        waited = false;
        if (step.toolCalls.length === 0) endTurn('success');
        break;
      }
      case 'GENERIC': {
        const pending = waiting.shift();
        if (pending === undefined) break;
        waited ||= pending.name === 'swarm_wait' && step.status === 'DONE';
        const endsTurn = waited && waiting.length === 0;
        if (pending.skipResult) {
          if (endsTurn) endTurn('success');
          break;
        }
        const content = step.content ?? step.error ?? '';
        const wasCancelled = step.status === 'CANCELED';
        const isError = wasCancelled || step.status === 'ERROR' || step.error !== null;
        const detail = extractToolResultDetail({
          toolName: pending.name,
          category: pending.category,
          rawInput: { ...pending.rawInput },
          content,
          exitCode: null,
        });
        const finishedAt = toolCompletedAt(step);
        const entry: LiveSdkEntry = {
          _tag: 'toolResult',
          parentToolUseId,
          toolUseId: pending.toolUseId,
          content,
          truncated: false,
          isError,
          detail,
          ...(finishedAt !== null ? { finishedAt } : {}),
        };
        const taskId = wasCancelled ? null : backgroundTaskId(step);
        if (taskId === undefined) entries.push(entry);
        else held = [...held, { entry, taskId }];
        if (endsTurn) endTurn('success');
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
  return [
    {
      waiting,
      ...(waited ? { waited } : {}),
      ...(held.length > 0 ? { held } : {}),
      ...((waiting.length > 0 || held.length > 0) && lastStepAt !== undefined
        ? { lastStepAt }
        : {}),
    },
    entries,
  ];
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

/** Whether an ACP call is a non-daemon shell command (`execute` or `run_command`). */
export const isCommandCall = (call: AcpToolCallFields): boolean => {
  if (call.kind !== 'execute' && call.name !== 'run_command') return false;
  const input = call.rawInput;
  const daemon =
    typeof input === 'object' &&
    input !== null &&
    (input as { IsDaemon?: unknown }).IsDaemon === true;
  return !daemon;
};

/** Whether a call runs an agy workflow, which agy can hand to the background like a command. */
export const isWorkflowCall = (call: AcpToolCallFields): boolean =>
  toolName(call) === 'run_workflow';

/**
 * Whether a `brain/` background task's `Task Description:` matches an ACP call's `CommandLine`,
 * `toolSummary`, `Description` (a workflow's), or `title`.
 */
export const commandMatchesTaskDescription = (
  call: AcpToolCallFields,
  description: string | null,
): boolean => {
  if (description === null) return false;
  const needle = description.trim();
  if (needle === '') return false;
  const rawInput = recordOf(call.rawInput);
  const candidates = [
    typeof rawInput.CommandLine === 'string' ? rawInput.CommandLine.trim() : '',
    typeof rawInput.toolSummary === 'string' ? rawInput.toolSummary.trim() : '',
    typeof rawInput.Description === 'string' ? rawInput.Description.trim() : '',
    typeof call.title === 'string' ? call.title.trim() : '',
  ];
  return candidates.some((candidate) => candidate !== '' && candidate === needle);
};

/**
 * Shared rule for matching a `brain/` background task to one of `candidates` (ordered by caller
 * preference): exact `Task Description:` match first; if `description` is present and nothing
 * matches, fall back only when there is a single unambiguous candidate; if `description` is null,
 * take the first candidate.
 */
export const matchBackgroundTaskCall = (
  task: Pick<AgyStartedBackgroundTask, 'description'>,
  candidates: readonly AcpToolCallFields[],
): AcpToolCallFields | null => {
  if (candidates.length === 0) return null;
  if (task.description !== null) {
    const matched = candidates.find((call) =>
      commandMatchesTaskDescription(call, task.description),
    );
    if (matched !== undefined) return matched;
    return candidates.length === 1 ? candidates[0]! : null;
  }
  return candidates[0]!;
};

/**
 * Builds the spawn record of a non-daemon command or a workflow that agy carried into the background
 * (either mid-turn after `WaitMsBeforeAsync` or after `PromptAnswered`), so the Chat UI can show it in
 * the Overview, promote its transcript row to a clickable `SpawnRow`, and open its details/output in
 * the right sidebar.
 */
export const backgroundCallSpawn = (
  call: AcpToolCallFields,
  status: SpawnRecord['status'],
  stretches: JobStretches,
  outputTail?: string,
): SpawnRecord | null => {
  if (isWorkflowCall(call)) {
    const spawn = toolCallSpawn(call, null, null);
    return spawn && { ...spawn, status, stretches };
  }
  if (!isCommandCall(call)) return null;
  const rawInput = recordOf(call.rawInput);
  const rawCommand =
    typeof rawInput.CommandLine === 'string' && rawInput.CommandLine.trim() !== ''
      ? rawInput.CommandLine.trim()
      : null;
  const fallbackLabel = call.title ?? toolName(call);
  const title =
    typeof rawInput.toolSummary === 'string' && rawInput.toolSummary.trim() !== ''
      ? rawInput.toolSummary.trim()
      : (rawCommand ?? fallbackLabel);
  return {
    id: call.toolCallId,
    kind: 'shell',
    title,
    subtitle: rawCommand ?? fallbackLabel,
    status,
    parentToolUseId: null,
    toolUseId: call.toolCallId,
    stretches,
    canReply: false,
    canStop: false,
    outputTail: outputTail ?? toolOutputText(call),
    ...(rawCommand !== null ? { command: rawCommand } : {}),
  };
};

/** Builds the settled spawn record for a finished or interrupted main-agent call. */
export const settledSpawn = (
  call: AcpToolCallFields,
  status: Exclude<SpawnRecord['status'], 'running'>,
  stretches: JobStretches,
  parentSettings?: ParentModelSettings,
): SpawnRecord | null => {
  const spawn = toolCallSpawn(call, null, null, parentSettings);
  if (spawn === null) return null;
  return {
    ...spawn,
    status,
    stretches,
    ...(spawn.kind === 'shell' ? { outputTail: toolOutputText(call) } : {}),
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

/** The times agy's root transcript records for the replayed calls, by ACP call ID. */
const callTimesOf = (
  updates: readonly AcpSessionUpdate[],
  rootSteps: readonly AgyTranscriptStep[] | undefined,
): ReadonlyMap<string, AgyCallTimes> =>
  replayCallTimes(
    [...mergedToolCalls(updates).values()].map((call) => ({
      id: call.toolCallId,
      name: toolName(call),
    })),
    rootSteps ?? [],
  );

export interface ReplayTurnAnchor {
  readonly promptId: string;
  readonly lastAgentMessageId: string | null;
}

/**
 * Single-pass replay projection producing both the main agent's stored entries and per-turn
 * rewind anchors (`agy-replay-<n>` + last agent `messageId`) under one grouping rule.
 */
function replayEntriesWithAnchors(
  updates: readonly AcpSessionUpdate[],
  times: ReadonlyMap<string, AgyCallTimes>,
): {
  readonly entries: LiveSdkEntry[];
  readonly anchors: readonly ReplayTurnAnchor[];
} {
  const calls = mergedToolCalls(updates);
  const entries: LiveSdkEntry[] = [];
  const anchors: Array<{ readonly promptId: string; lastAgentMessageId: string | null }> = [];
  const shown = new Set<string>();
  const answered = new Set<string>();
  let promptSeq = 0;
  /** The message being read: each user chunk is one prompt, consecutive agent chunks are one text. */
  const text: { kind: 'prompt' | 'text' | null; value: string } = { kind: null, value: '' };
  /** Agent messageId observed on a non-text chunk while a prompt is still being accumulated. */
  let pendingPromptAgentMessageId: string | null = null;
  const flush = () => {
    if (text.kind !== null && text.value.trim() !== '') {
      if (text.kind === 'prompt') {
        const promptId = `agy-replay-${++promptSeq}`;
        entries.push({
          _tag: 'prompt',
          id: promptId,
          parentToolUseId: null,
          isMeta: false,
          text: text.value,
        });
        anchors.push({ promptId, lastAgentMessageId: pendingPromptAgentMessageId });
        pendingPromptAgentMessageId = null;
      } else {
        entries.push({ _tag: 'text', parentToolUseId: null, text: text.value });
      }
    }
    text.kind = null;
    text.value = '';
  };
  for (const update of updates) {
    switch (update.kind) {
      case 'user_message_chunk':
      case 'agent_message_chunk': {
        if (update.text === null) {
          if (update.kind === 'agent_message_chunk' && update.messageId !== undefined) {
            if (text.kind === 'prompt') {
              pendingPromptAgentMessageId = update.messageId;
            } else if (anchors.length > 0) {
              anchors[anchors.length - 1]!.lastAgentMessageId = update.messageId;
            }
          }
          break;
        }
        const kind = update.kind === 'user_message_chunk' ? 'prompt' : 'text';
        // agy replays each prompt as one text chunk with no marker between prompts, so an unanswered prompt
        // sits right against the next one. Joining them would lose the later prompt as a rewind target.
        if (text.kind !== kind || kind === 'prompt') flush();
        text.kind = kind;
        text.value += update.text;
        if (
          update.kind === 'agent_message_chunk' &&
          update.messageId !== undefined &&
          anchors.length > 0
        ) {
          anchors[anchors.length - 1]!.lastAgentMessageId = update.messageId;
        }
        break;
      }
      case 'agent_thought_chunk':
        flush();
        entries.push(thinkingMarker(null));
        if (update.messageId !== undefined && anchors.length > 0) {
          anchors[anchors.length - 1]!.lastAgentMessageId = update.messageId;
        }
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
          entries.push(toolCallEntry(call, null, times.get(id)?.startedAt ?? null));
        }
        if (isTerminalStatus(update.toolCall.status) && !answered.has(id)) {
          answered.add(id);
          entries.push(toolResultEntry(call, null, times.get(id)?.endedAt ?? null));
        }
        break;
      }
      default:
        break;
    }
  }
  flush();
  return { entries, anchors };
}

function alignedMainReplay(
  updates: readonly AcpSessionUpdate[],
  rootSteps?: readonly AgyTranscriptStep[] | undefined,
): {
  readonly entries: LiveSdkEntry[];
  readonly anchors: readonly ReplayTurnAnchor[];
} {
  const times = callTimesOf(updates, rootSteps);
  if (rootSteps && rootSteps.length > 0) {
    const alignment = alignAntigravityReplayWithSteps(updates, rootSteps);
    if (alignment.status === 'aligned') {
      return renderAlignedAntigravityReplayWithAnchors(
        alignment.segments,
        (batch) => replayEntriesWithAnchors(batch, times).entries,
      );
    }
  }
  return replayEntriesWithAnchors(updates, times);
}

/**
 * Extracts per-turn rewind anchors from `session/load` replay updates, sharing `replayToHistory`'s
 * exact aligned prompt grouping and stable `agy-replay-<n>` IDs.
 */
export function extractReplayTurnAnchors(
  updates: readonly AcpSessionUpdate[],
  rootSteps?: readonly AgyTranscriptStep[] | undefined,
): readonly ReplayTurnAnchor[] {
  return alignedMainReplay(updates, rootSteps).anchors;
}

export interface ReplaySpawnsOptions {
  readonly rootSessionId?: string | undefined;
  readonly subagents?: readonly AgySubagentWithSteps[] | undefined;
  readonly dormantSubagents?: ReadonlyMap<string, number> | undefined;
  readonly parentSettings?: ParentModelSettings | undefined;
  readonly backgroundTasks?: AgyBackgroundTaskRecords | undefined;
  /** The root transcript, which alone records when the replayed calls ran. */
  readonly rootSteps?: readonly AgyTranscriptStep[] | undefined;
}

/**
 * Single session-level status projection for an Antigravity subagent spawn. Shared by attach
 * replay (`replayToSpawns`) and live brain polls (`subagentsChanged`) so `SpawnRecord.status` and
 * `backgroundTasks` never disagree on stopped or dormant subagents.
 */
export function subagentSpawnStatus(
  status: AgySubagentNativeStatus,
  options?: { readonly dormant?: boolean | undefined },
): Exclude<SpawnRecord['status'], 'failed'> {
  if (status === 'running') return options?.dormant === true ? 'stopped' : 'running';
  return status;
}

/** A replayed subagent's stretches: `brain/`'s own where it has the subagent, else only what the call says. */
const replayedSubagentStretches = (
  begun: JobStretches,
  status: SpawnRecord['status'],
  sub: AgySubagentWithSteps | undefined,
  callEndedAt: number | null,
): JobStretches => {
  if (status === 'failed') return endWork(begun, callEndedAt);
  if (sub === undefined) return status === 'running' ? begun : cutOffWork(begun, null);
  // Left unfinished by a process that is gone: it was at work at least until its last step.
  return status === 'running' ? sub.stretches : cutOffWork(sub.stretches, latestStepAt(sub.steps));
};

const latestStepAt = (steps: readonly AgyTranscriptStep[]): number | null =>
  steps.reduce<number | null>((latest, step) => {
    const at = stepLastSeenAt(step);
    return at === null || (latest !== null && latest >= at) ? latest : at;
  }, null);

/**
 * The spawns a stored session's main-agent calls started (a `run_workflow` run, a subagent), as the
 * live turn records them: subagent spawns reflect authoritative `brain/` state (`running`,
 * `completed`, `stopped`) and resolved `model`/`effort`/`prompt`; other calls that finished are
 * `completed` or `failed`, and ones without a result are `stopped`.
 */
export function replayToSpawns(
  updates: readonly AcpSessionUpdate[],
  options?: ReplaySpawnsOptions,
): readonly SpawnRecord[] {
  const calls = mergedToolCalls(updates);
  const times = callTimesOf(updates, options?.rootSteps);
  const subagentByCallId = new Map<string, AgySubagentWithSteps>();
  for (const sub of options?.subagents ?? []) {
    if (
      sub.parentToolCallId !== null &&
      (options?.rootSessionId === undefined || sub.parentConversationId === options.rootSessionId)
    ) {
      subagentByCallId.set(sub.parentToolCallId, sub);
    }
  }
  const commandCalls = [...calls.values()].filter(
    (call) => !isStepsCall(call) && isCommandCall(call),
  );
  const workflowCalls = [...calls.values()].filter(isWorkflowCall);
  const startedByCallId = new Map<string, AgyStartedBackgroundTask>();
  const unmatchedTasks: AgyStartedBackgroundTask[] = [];
  for (const task of options?.backgroundTasks?.started ?? []) {
    const indexed =
      task.commandIndex !== null && task.commandIndex >= 0
        ? commandCalls[task.commandIndex]
        : undefined;
    if (
      indexed !== undefined &&
      !startedByCallId.has(indexed.toolCallId) &&
      (task.description === null || commandMatchesTaskDescription(indexed, task.description))
    ) {
      startedByCallId.set(indexed.toolCallId, task);
      continue;
    }
    const workflow = workflowCalls.find(
      (call) =>
        !startedByCallId.has(call.toolCallId) &&
        commandMatchesTaskDescription(call, task.description),
    );
    if (task.commandIndex === null && workflow !== undefined) {
      startedByCallId.set(workflow.toolCallId, task);
    } else {
      unmatchedTasks.push(task);
    }
  }
  // Fallback when `commandIndex` is absent or replay order drifted: pair latest-first so a
  // repeated command (e.g. an earlier fast `pnpm check` and a later backgrounded one) binds to
  // the later call rather than mis-associating the earlier completed one.
  for (let i = unmatchedTasks.length - 1; i >= 0; i -= 1) {
    const task = unmatchedTasks[i]!;
    const unclaimedLatestFirst = commandCalls
      .filter((call) => !startedByCallId.has(call.toolCallId))
      .reverse();
    const isCompleted = options?.backgroundTasks?.completed.has(task.taskId) === true;
    const preferred = isCompleted
      ? unclaimedLatestFirst
      : unclaimedLatestFirst.filter((call) => !isTerminalStatus(call.status));
    const matched =
      matchBackgroundTaskCall(task, preferred) ??
      (preferred.length !== unclaimedLatestFirst.length
        ? matchBackgroundTaskCall(task, unclaimedLatestFirst)
        : null);
    if (matched !== null) {
      startedByCallId.set(matched.toolCallId, task);
    }
  }
  return [...calls.values()].flatMap((call): SpawnRecord[] => {
    if (isStepsCall(call)) return [];
    const ran = times.get(call.toolCallId);
    if (isSubagentSpawnCall(call)) {
      const sub = subagentByCallId.get(call.toolCallId);
      const status: SpawnRecord['status'] =
        call.status === 'failed'
          ? 'failed'
          : sub !== undefined
            ? subagentSpawnStatus(sub.status, {
                dormant: options?.dormantSubagents?.has(sub.conversationId) === true,
              })
            : options?.subagents === undefined
              ? call.status === 'completed'
                ? 'running'
                : 'stopped'
              : call.status === 'completed'
                ? 'completed'
                : 'stopped';
      const base = toolCallSpawn(call, null, ran?.startedAt ?? null, options?.parentSettings);
      if (base === null) return [];
      const resolved = resolveSubagentModelEffort({
        transcriptModel: sub ? latestTranscriptModel(sub.steps) : null,
        callRawInput: call.rawInput,
        parentSettings: options?.parentSettings,
      });
      return [
        {
          ...base,
          status,
          stretches: replayedSubagentStretches(base.stretches, status, sub, ran?.endedAt ?? null),
          ...(base.title === 'Sub-agent' && sub?.role ? { title: sub.role } : {}),
          ...(base.subtitle === null && sub?.typeName ? { subtitle: sub.typeName } : {}),
          ...(resolved.model !== null ? { model: resolved.model } : {}),
          ...(resolved.effort !== null ? { effort: resolved.effort } : {}),
        },
      ];
    }
    const startedTask = startedByCallId.get(call.toolCallId) ?? null;
    if (startedTask !== null) {
      const completed = options?.backgroundTasks?.completed.get(startedTask.taskId);
      const status: SpawnRecord['status'] =
        completed !== undefined
          ? completed.status
          : isTerminalStatus(call.status)
            ? commandOutcome(call)
            : 'stopped';
      const callOutput = toolOutputText(call);
      const outputTail =
        completed?.output ?? (callOutput !== '' ? callOutput : startedTask.outputTail);
      const begun = beginWork(startedTask.createdAt ?? ran?.startedAt ?? null);
      const cancelledAt =
        status === 'stopped' ? options?.backgroundTasks?.stopped.get(startedTask.taskId) : null;
      const bgSpawn = backgroundCallSpawn(
        call,
        status,
        endWork(begun, completed?.finishedAt ?? ran?.endedAt ?? cancelledAt ?? null),
        outputTail,
      );
      return bgSpawn === null ? [] : [bgSpawn];
    }
    const status = isTerminalStatus(call.status) ? commandOutcome(call) : 'stopped';
    const stretches = endWork(beginWork(ran?.startedAt ?? null), ran?.endedAt ?? null);
    const spawn =
      settledSpawn(call, status, stretches) ??
      (status === 'stopped' ? backgroundCallSpawn(call, 'stopped', stretches) : null);
    return spawn === null ? [] : [spawn];
  });
}

/**
 * A stored session as entries: the main agent's replay, with each subagent read from `brain/` inserted right after
 * the call that started it (before that call's result) and nested under it. A grandchild, or a child whose call is
 * not in the replay, follows its parent subagent's entries (the root's: the end) under its own conversation ID,
 * after a status line saying it could not be placed. A subagent whose parent chain loops or leaves the tree is left
 * out. Swarm agents' threads come last and are the only ones with `turnEnd`.
 */
export function replayToHistory(input: {
  readonly rootSessionId: string;
  readonly updates: readonly AcpSessionUpdate[];
  readonly subagents: readonly AgySubagentWithSteps[];
  readonly rootSteps?: readonly AgyTranscriptStep[] | undefined;
  readonly swarmMembers?:
    | readonly {
        readonly conversationId: string;
        readonly steps: readonly AgyTranscriptStep[];
      }[]
    | undefined;
}): ReadonlyArray<LiveSdkEntry> {
  const { rootSessionId } = input;
  const main = alignedMainReplay(input.updates, input.rootSteps).entries;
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
  const swarmEntries = (input.swarmMembers ?? []).flatMap((member) => {
    const [, entries] = childStepsToEntries(initialChildSteps, member.steps, {
      conversationId: member.conversationId,
      parentToolUseId: member.conversationId,
      swarmMember: true,
    });
    return entries;
  });
  return oneThinkingPerStretch([...nested, ...unplaced.flatMap(render), ...swarmEntries]);
}
