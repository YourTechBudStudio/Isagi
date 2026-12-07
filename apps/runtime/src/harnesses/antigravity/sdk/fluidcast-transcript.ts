/**
 * Pure projections of what agy reports into Fluidcast `TranscriptEntry`s, shared by the worker's `attach` (stored
 * history) and `connect` (live turns): ACP tool calls as a `toolCall` and its `toolResult`, `update_steps` as a
 * `status`, `brain/` subagent transcript steps as entries nested under the call that started the subagent, and the
 * main agent's last answer. Conventions follow Fluidcast's Claude and Codex workers: tool input and output are capped
 * at 4000 characters, thinking is an empty `thinking` marker (never its text), and stored history never has `turnEnd`.
 */
import type { TranscriptEntry } from '@yourtechbudstudio/fluidcast-tool-agent';

import type { AgyTranscriptStep } from '../transcript.js';
import type { AcpSessionUpdate, AcpToolCallFields } from './acp-updates.js';
import type { AgySubagentWithSteps } from './brain-watch.js';

/** Fluidcast's cap on a tool call's input JSON and a tool result's text, in characters (its `content.js`). */
export const maxContentLength = 4000;

/** `text` cut to `maxContentLength`, with `truncated` saying whether the cap applied. */
export const capped = (text: string): { readonly text: string; readonly truncated: boolean } =>
  text.length > maxContentLength
    ? { text: text.slice(0, maxContentLength), truncated: true }
    : { text, truncated: false };

/**
 * Drops a `thinking` entry when the previous entry with the same `parentToolUseId` is also `thinking`, so stored
 * history shows one marker per thinking stretch, as a live worker does.
 */
export function oneThinkingPerStretch(entries: readonly TranscriptEntry[]): TranscriptEntry[] {
  const last = new Map<string | null, TranscriptEntry['_tag']>();
  return entries.filter((entry) => {
    const repeated = entry._tag === 'thinking' && last.get(entry.parentToolUseId) === 'thinking';
    last.set(entry.parentToolUseId, entry._tag);
    return !repeated;
  });
}

export const thinkingMarker = (parentToolUseId: string | null): TranscriptEntry => ({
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

/** A tool call's fields so far: a `tool_call_update` leaves absent fields unchanged. */
export const mergeToolCall = (
  known: AcpToolCallFields | undefined,
  update: AcpToolCallFields,
): AcpToolCallFields => (known === undefined ? update : { ...known, ...update });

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

export const toolCallEntry = (
  call: AcpToolCallFields,
  parentToolUseId: string | null,
): TranscriptEntry => {
  const input = capped(stringify(call.rawInput ?? {}));
  return {
    _tag: 'toolCall',
    parentToolUseId,
    toolUseId: call.toolCallId,
    name: toolName(call),
    input: input.text,
    truncated: input.truncated,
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

export const toolResultEntry = (
  call: AcpToolCallFields,
  parentToolUseId: string | null,
): TranscriptEntry => {
  const fromContent = contentText(call.content);
  const content = capped(
    fromContent !== '' || call.rawOutput === undefined ? fromContent : stringify(call.rawOutput),
  );
  const code = exitCode(call.rawOutput);
  return {
    _tag: 'toolResult',
    parentToolUseId,
    toolUseId: call.toolCallId,
    content: content.text,
    truncated: content.truncated,
    isError: call.status === 'failed' || (code !== null && code !== 0),
  };
};

/** `update_steps`'s steps as `[status] title` lines, or null until its input lists them. */
export const stepsStatus = (
  call: AcpToolCallFields,
  parentToolUseId: string | null,
): TranscriptEntry | null => {
  const steps = recordOf(call.rawInput).steps;
  if (!Array.isArray(steps)) return null;
  const lines = steps.flatMap((step) => {
    const record = recordOf(step);
    return typeof record.title === 'string'
      ? [`[${typeof record.status === 'string' ? record.status : 'pending'}] ${record.title}`]
      : [];
  });
  return { _tag: 'status', parentToolUseId, text: lines.join('\n') };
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
): readonly [ChildStepsState, readonly TranscriptEntry[]] {
  const parentToolUseId = child.parentToolUseId;
  const waiting = [...state.waiting];
  const entries: TranscriptEntry[] = [];
  for (const step of steps) {
    switch (step.type) {
      case 'PLANNER_RESPONSE': {
        if (step.thinking) entries.push(thinkingMarker(parentToolUseId));
        if (step.content?.trim())
          entries.push({ _tag: 'text', parentToolUseId, text: step.content });
        step.toolCalls.forEach((call, index) => {
          const toolUseId = `${child.conversationId}:${step.stepIndex ?? 'x'}:${index}`;
          const input = capped(stringify(call.args ?? {}));
          waiting.push(toolUseId);
          entries.push({
            _tag: 'toolCall',
            parentToolUseId,
            toolUseId,
            name: call.name,
            input: input.text,
            truncated: input.truncated,
          });
        });
        if (step.status === 'ERROR' && step.error) {
          entries.push({ _tag: 'status', parentToolUseId, text: capped(step.error).text });
        }
        break;
      }
      case 'GENERIC': {
        const toolUseId = waiting.shift();
        if (toolUseId === undefined) break;
        const content = capped(step.content ?? step.error ?? '');
        entries.push({
          _tag: 'toolResult',
          parentToolUseId,
          toolUseId,
          content: content.text,
          truncated: content.truncated,
          isError: step.status === 'ERROR' || step.error !== null,
        });
        break;
      }
      case 'ERROR_MESSAGE':
        entries.push({
          _tag: 'status',
          parentToolUseId,
          text: capped(step.error ?? step.content ?? 'The subagent hit an error.').text,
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

/** The main agent's stored transcript, as `session/load` replays it, before subagents are nested into it. */
function replayEntries(updates: readonly AcpSessionUpdate[]): TranscriptEntry[] {
  // Every call's fields as finally known, so a call shows the input a later update filled in.
  const calls = new Map<string, AcpToolCallFields>();
  for (const update of updates) {
    if (update.kind === 'tool_call' || update.kind === 'tool_call_update') {
      calls.set(
        update.toolCall.toolCallId,
        mergeToolCall(calls.get(update.toolCall.toolCallId), update.toolCall),
      );
    }
  }
  const entries: TranscriptEntry[] = [];
  const shown = new Set<string>();
  const answered = new Set<string>();
  /** The message being read: consecutive chunks of one kind are one prompt or one text. */
  const text: { kind: 'prompt' | 'text' | null; value: string } = { kind: null, value: '' };
  const flush = () => {
    if (text.kind !== null && text.value.trim() !== '') {
      entries.push(
        text.kind === 'prompt'
          ? { _tag: 'prompt', parentToolUseId: null, source: 'earlier', text: text.value }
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
}): TranscriptEntry[] {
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

  const render = (subagent: AgySubagentWithSteps): TranscriptEntry[] => {
    const anchor = anchors.get(subagent.conversationId)!;
    const [, entries] = childStepsToEntries(initialChildSteps, subagent.steps, {
      conversationId: subagent.conversationId,
      parentToolUseId: anchor.parentToolUseId,
    });
    const header: TranscriptEntry[] = anchor.placed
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

/**
 * The main agent's last answer: its non-empty texts after the last prompt of the replay, joined with a blank line,
 * or `undefined`. The replay holds the main agent alone, so no subagent's text is ever taken for it.
 */
export function extractLastAnswer(updates: readonly AcpSessionUpdate[]): string | undefined {
  const entries = replayEntries(updates);
  const start = entries.findLastIndex((entry) => entry._tag === 'prompt');
  const answer = entries
    .slice(start + 1)
    .flatMap((entry) => (entry._tag === 'text' && entry.text.trim() !== '' ? [entry.text] : []))
    .join('\n\n');
  return answer === '' ? undefined : answer;
}
