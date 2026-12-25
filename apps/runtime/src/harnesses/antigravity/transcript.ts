/**
 * agy's per-conversation step log, `brain/<id>/.system_generated/logs/transcript.jsonl`, parsed faithfully: one record
 * per step, in file order. `transcript.jsonl` trims long fields (named in `truncated_fields`); `transcript_full.jsonl`
 * has the same steps whole, so reading hydrates trimmed fields from it. The redundant `logs/chunks/` copies are never
 * read. Shared by the reply reader (`conversation.ts`) and the `brain/` observer (`brain-watch.ts`).
 */
import { readFile } from 'node:fs/promises';

import { Effect } from 'effect';

import { describeOperationalCause } from '../../platform/diagnostics/index.js';
import { agyTranscriptPaths, isAgyConversationId } from './paths.js';

/** One tool call a `PLANNER_RESPONSE` made. agy records no call ID here (ACP and `messages/*.json` carry it). */
export interface AgyToolCall {
  readonly name: string;
  readonly args: unknown;
}

/**
 * One transcript record. `type` is open (`USER_INPUT`, `PLANNER_RESPONSE`, `GENERIC`, `SYSTEM_MESSAGE`,
 * `ERROR_MESSAGE`, `CHECKPOINT`, …) and so is `status` (`DONE`, `RUNNING`, `ERROR`, `CANCELED`, …).
 */
export interface AgyTranscriptStep {
  readonly stepIndex: number | null;
  readonly type: string;
  readonly status: string | null;
  /** `USER_EXPLICIT`, `MODEL`, `SYSTEM`, `SYSTEM_SDK`, … */
  readonly source: string | null;
  /** Epoch ms of the whole-second `created_at`; null when unparseable. */
  readonly createdAt: number | null;
  readonly content: string | null;
  readonly thinking: string | null;
  readonly model?: string | null;
  readonly toolCalls: readonly AgyToolCall[];
  /** A failed step's error text (`GENERIC` tool results, `ERROR_MESSAGE`). */
  readonly error: string | null;
  /** Token usage reported on `PLANNER_RESPONSE` and `CHECKPOINT` steps; null when absent. */
  readonly inputTokens?: number | null | undefined;
  readonly cacheReadTokens?: number | null | undefined;
  readonly outputTokens?: number | null | undefined;
  /** Fields still trimmed after hydration (`content`, `thinking`, `tool_calls`). */
  readonly truncatedFields: readonly string[];
}

/** One transcript line as a step, or null for a blank or malformed line or a record without a string `type`. */
export function parseAgyTranscriptLine(line: string): AgyTranscriptStep | null {
  if (!line.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (typeof record.type !== 'string') return null;
  const createdAt =
    typeof record.created_at === 'string' ? Date.parse(record.created_at) : Number.NaN;
  return {
    stepIndex: typeof record.step_index === 'number' ? record.step_index : null,
    type: record.type,
    status: stringOrNull(record.status),
    source: stringOrNull(record.source),
    createdAt: Number.isNaN(createdAt) ? null : createdAt,
    content: stringOrNull(record.content),
    thinking: stringOrNull(record.thinking),
    model: stringOrNull(record.model),
    toolCalls: toolCallsOf(record.tool_calls),
    error: stringOrNull(record.error),
    inputTokens: numberOrNull(record.input_tokens),
    cacheReadTokens: numberOrNull(record.cache_read_tokens),
    outputTokens: numberOrNull(record.output_tokens),
    truncatedFields: Array.isArray(record.truncated_fields)
      ? record.truncated_fields.filter((field): field is string => typeof field === 'string')
      : [],
  };
}

const completedAtLine = /^(?:Created At:[^\n]*\n)?Completed At:\s*(\S+)/;

/**
 * When a `GENERIC` step's tool finished: only the `Completed At:` line of its content says so, since `created_at` is
 * when the tool started. `null` for a step without one, such as a command handed to the background.
 */
export function toolCompletedAt(step: AgyTranscriptStep): number | null {
  const stamp = step.type === 'GENERIC' ? completedAtLine.exec(step.content ?? '')?.[1] : undefined;
  const at = stamp === undefined ? Number.NaN : Date.parse(stamp);
  return Number.isNaN(at) ? null : at;
}

/** The last moment a step shows its agent at work. */
export const stepLastSeenAt = (step: AgyTranscriptStep): number | null =>
  toolCompletedAt(step) ?? step.createdAt;

/** The steps of a transcript file, in file order, skipping lines `parseAgyTranscriptLine` rejects. */
export function parseAgyTranscript(raw: string): readonly AgyTranscriptStep[] {
  const steps: AgyTranscriptStep[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const step = parseAgyTranscriptLine(line);
    if (step !== null) steps.push(step);
  }
  return steps;
}

/** The fields `hydrateAgySteps` can restore, by their `truncated_fields` name. */
const hydratable = {
  content: (from: AgyTranscriptStep) => from.content !== null && { content: from.content },
  thinking: (from: AgyTranscriptStep) => from.thinking !== null && { thinking: from.thinking },
  tool_calls: (from: AgyTranscriptStep) => ({ toolCalls: from.toolCalls }),
} as const satisfies Record<
  string,
  (from: AgyTranscriptStep) => Partial<AgyTranscriptStep> | false
>;

/** `steps` with each trimmed field replaced from the same `stepIndex` in `full`, where `full` has it untrimmed. */
export function hydrateAgySteps(
  steps: readonly AgyTranscriptStep[],
  full: readonly AgyTranscriptStep[],
): readonly AgyTranscriptStep[] {
  if (!steps.some((step) => step.truncatedFields.length > 0)) return steps;
  const byIndex = new Map<number, AgyTranscriptStep>();
  for (const step of full) if (step.stepIndex !== null) byIndex.set(step.stepIndex, step);
  return steps.map((step) => {
    if (step.truncatedFields.length === 0 || step.stepIndex === null) return step;
    const whole = byIndex.get(step.stepIndex);
    if (whole === undefined) return step;
    let hydrated: AgyTranscriptStep = step;
    const remaining: string[] = [];
    for (const field of step.truncatedFields) {
      const restore = field in hydratable ? hydratable[field as keyof typeof hydratable] : null;
      const patch =
        restore === null || whole.truncatedFields.includes(field) ? false : restore(whole);
      if (patch === false) remaining.push(field);
      else hydrated = { ...hydrated, ...patch };
    }
    return { ...hydrated, truncatedFields: remaining };
  });
}

/** A transcript file's text, or null when it is missing or unreadable (the latter logged with `annotations`). */
export function readAgyTranscriptFile(
  path: string,
  annotations: Readonly<Record<string, unknown>>,
): Effect.Effect<string | null> {
  return Effect.tryPromise({
    try: () => readFile(path, 'utf8'),
    catch: (cause) => cause,
  }).pipe(
    Effect.catch((cause) =>
      isMissing(cause)
        ? Effect.succeed(null)
        : Effect.logWarning('Antigravity transcript could not be read').pipe(
            Effect.annotateLogs({ ...annotations, path, cause: describeOperationalCause(cause) }),
            Effect.as(null),
          ),
    ),
  );
}

/**
 * A conversation's steps, hydrated from `transcript_full.jsonl` where trimmed. Empty for anything but a conversation
 * ID (never joined into a path) and for a missing transcript.
 */
export function readAgyTranscript(input: {
  readonly conversation: string;
  readonly home?: string | undefined;
  /** Identifiers for the warning an unreadable file logs; `conversation` is always included. */
  readonly annotations?: Readonly<Record<string, unknown>> | undefined;
}): Effect.Effect<readonly AgyTranscriptStep[]> {
  return Effect.gen(function* () {
    if (!isAgyConversationId(input.conversation)) return [];
    const annotations = { ...input.annotations, conversation: input.conversation };
    const paths = agyTranscriptPaths(input.conversation, input.home);
    const raw = yield* readAgyTranscriptFile(paths.transcript, annotations);
    if (raw === null) return [];
    const steps = parseAgyTranscript(raw);
    if (!steps.some((step) => step.truncatedFields.length > 0)) return steps;
    const fullRaw = yield* readAgyTranscriptFile(paths.full, annotations);
    return fullRaw === null ? steps : hydrateAgySteps(steps, parseAgyTranscript(fullRaw));
  });
}

function toolCallsOf(value: unknown): readonly AgyToolCall[] {
  if (!Array.isArray(value)) return [];
  const calls: AgyToolCall[] = [];
  for (const item of value) {
    if (typeof item !== 'object' || item === null) continue;
    const record = item as Record<string, unknown>;
    if (typeof record.name === 'string') calls.push({ name: record.name, args: record.args });
  }
  return calls;
}

const stringOrNull = (value: unknown) => (typeof value === 'string' ? value : null);
const numberOrNull = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

export function isMissing(error: unknown) {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { readonly code?: unknown }).code === 'ENOENT'
  );
}

const AGY_MODEL_EFFORT_RE = /^(.+)-(low|medium|high|xhigh|max)$/i;

/**
 * Splits a trailing Antigravity effort suffix (`-low`, `-medium`, `-high`, `-xhigh`, `-max`) from
 * a raw `PLANNER_RESPONSE.model` string (e.g. `"gemini-4-neon-medium"` -> `{ model: "gemini-4-neon", effort: "medium" }`).
 * Non-effort suffixes such as `"-lite"` stay part of `model`.
 */
export function splitAgyModelEffort(rawModel: string): {
  readonly model: string;
  readonly effort: string | null;
} {
  const trimmed = rawModel.trim();
  const match = AGY_MODEL_EFFORT_RE.exec(trimmed);
  if (match?.[1] && match[2]) {
    return { model: match[1], effort: match[2].toLowerCase() };
  }
  return { model: trimmed, effort: null };
}

/**
 * Unwraps Antigravity `transcript.jsonl` `PLANNER_RESPONSE.tool_calls[].args`, where each value is
 * JSON-serialized as a string (e.g. `"\"/abs/path.ts\""`, `"5000"`, `"true"`, `"[...]"`).
 * Plain strings that are not valid JSON fall back to their raw value.
 */
export function unwrapAgyToolArgs(args: unknown): Record<string, unknown> {
  let obj: unknown = args;
  if (typeof obj === 'string') {
    try {
      obj = JSON.parse(obj);
    } catch {
      return {};
    }
  }
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) return {};
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
    if (typeof value === 'string') {
      try {
        result[key] = JSON.parse(value);
      } catch {
        result[key] = value;
      }
    } else {
      result[key] = value;
    }
  }
  return result;
}
