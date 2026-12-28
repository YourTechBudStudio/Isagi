/** Shared helpers for Isagi's host-owned SDK sessions. */
import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';

import type { ToolFault } from '@yourtechbudstudio/fluidcast-harness';
import { type Skill, SkillsUnavailable } from '@yourtechbudstudio/fluidcast-tool-agent/schema';
import { Cause, type Duration, Effect, Schema } from 'effect';

import type {
  BackgroundTaskBreakdown,
  ChecklistStepState,
  ContextGroup,
  LiveSdkEntry,
  LiveSdkEvent,
} from './contract.js';

/** Harness-neutral notice codes for compaction outcomes that do not produce a `compaction` entry. */
export const COMPACTION_NOTICE_CODES = {
  interrupted: 'compaction_interrupted',
  failed: 'compaction_failed',
  nothingToCompact: 'compaction_nothing_to_compact',
} as const;

export type CompactionNoticeCode =
  (typeof COMPACTION_NOTICE_CODES)[keyof typeof COMPACTION_NOTICE_CODES];

export function isCompactionNoticeCode(code: string): code is CompactionNoticeCode {
  return (
    code === COMPACTION_NOTICE_CODES.interrupted ||
    code === COMPACTION_NOTICE_CODES.failed ||
    code === COMPACTION_NOTICE_CODES.nothingToCompact
  );
}

/**
 * Scales non-empty positive `ContextGroup` items proportionally so their integer token counts sum
 * to `targetTokens` exactly, placing any rounding remainder in the largest group. Returns `null`
 * when `targetTokens <= 0` or no positive groups are supplied.
 */
export function scaleContextGroups(
  groups: readonly ContextGroup[],
  targetTokens: number,
): readonly ContextGroup[] | null {
  const target = Math.round(targetTokens);
  if (!Number.isFinite(target) || target <= 0) return null;
  const positive = groups.filter((g) => Number.isFinite(g.tokens) && g.tokens > 0);
  if (positive.length === 0) return null;
  const rawTotal = positive.reduce((sum, g) => sum + g.tokens, 0);
  if (rawTotal <= 0) return null;

  const scaled = positive.map((g) => ({
    kind: g.kind,
    tokens: Math.floor((g.tokens * target) / rawTotal),
    raw: g.tokens,
  }));
  let sum = scaled.reduce((acc, g) => acc + g.tokens, 0);
  const remainder = target - sum;
  if (remainder !== 0) {
    let largestIdx = 0;
    for (let i = 1; i < scaled.length; i += 1) {
      if (scaled[i]!.raw > scaled[largestIdx]!.raw) largestIdx = i;
    }
    scaled[largestIdx]!.tokens += remainder;
    sum += remainder;
  }
  const nonZero = scaled
    .filter((g) => g.tokens > 0)
    .map(({ kind, tokens }): ContextGroup => ({ kind, tokens }));
  if (nonZero.length === 0 || sum !== target) return null;
  return nonZero;
}

/** The cap on a tool call's input JSON and a tool result's text in Fluidcast & sdk-events.jsonl, in characters. */
export const maxContentLength = 4000;

/** The cap on in-memory presentation strings (`toolCall.input`, `toolResult.content`, `detail` fields), in bytes. */
export const maxPresentationBytes = 256 * 1024;

/** The cap on in-memory `SpawnRecord.outputTail`, in bytes. */
export const maxSpawnOutputBytes = 128 * 1024;

/** `text` cut to `maxContentLength`, with `truncated` saying whether the cap applied. */
export const capped = (text: string) =>
  text.length > maxContentLength
    ? { text: text.slice(0, maxContentLength), truncated: true }
    : { text, truncated: false };

/** Bounds a string to `maxBytes` UTF-8 bytes from the start, reporting whether truncation applied. */
export function boundStart(
  text: string,
  maxBytes: number = maxPresentationBytes,
): {
  readonly text: string;
  readonly truncated: boolean;
} {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return { text, truncated: false };
  }
  const buf = Buffer.from(text, 'utf8');
  return { text: buf.subarray(0, maxBytes).toString('utf8'), truncated: true };
}

/** Bounds a streaming tail buffer to the last `maxBytes` UTF-8 bytes. */
export function boundTail(text: string, maxBytes: number = maxSpawnOutputBytes): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const buf = Buffer.from(text, 'utf8');
  return buf.subarray(buf.length - maxBytes).toString('utf8');
}

/**
 * Atomically writes a JSON file via a sibling temp file (`wx`, mode `0o600`) and `renameSync`,
 * unlinking the temp file on failure.
 */
export function writeJsonFileAtomically(path: string, value: unknown): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = resolve(dir, `.${basename(path)}.isagi-${randomUUID()}`);
  const payload = `${JSON.stringify(value, null, 2)}\n`;
  try {
    writeFileSync(temp, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    renameSync(temp, path);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {}
    throw error;
  }
}

/** Normalizes harness-specific step status strings into the shared checklist state union. */
export function normalizeChecklistStepState(raw: string | undefined): ChecklistStepState {
  const value = raw?.trim().toLowerCase();
  switch (value) {
    case 'completed':
    case 'done':
      return 'done';
    case 'in_progress':
    case 'inprogress':
      return 'in_progress';
    case 'skipped':
      return 'skipped';
    case 'failed':
      return 'failed';
    default:
      return 'pending';
  }
}

/**
 * Normalizes and deduplicates harness skills: trims whitespace, strips leading `/`, drops empty
 * names, and keeps the first entry for each case-insensitive name while preserving extra fields.
 */
export function normalizeSkills<T extends Skill>(skills: readonly T[]): readonly T[] {
  const seen = new Set<string>();
  const normalized: T[] = [];
  for (const skill of skills) {
    const name = skill.name.trim().replace(/^\/+/, '');
    if (name === '') continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push({
      ...skill,
      name,
      description: skill.description.trim(),
    });
  }
  return normalized;
}

/**
 * Stored history without repeated thinking markers: keeps one `thinking` entry per stretch of the
 * same `parentToolUseId` (entries of other parents are skipped). When a later `thinking` entry in
 * the same stretch carries a non-empty `summary` after an empty one (e.g. `redacted_thinking`
 * followed by summarized thinking), its summary replaces the empty one.
 */
export const oneThinkingPerStretch = <Entry extends Pick<LiveSdkEntry, '_tag' | 'parentToolUseId'>>(
  entries: ReadonlyArray<Entry>,
): ReadonlyArray<Entry> => {
  const last = new Map<
    string | null,
    { readonly tag: LiveSdkEntry['_tag']; readonly index: number }
  >();
  const out: Entry[] = [];
  for (const entry of entries) {
    const prev = last.get(entry.parentToolUseId);
    if (entry._tag === 'thinking' && prev?.tag === 'thinking') {
      const kept = out[prev.index];
      const keptSummary =
        kept !== undefined && 'summary' in kept && typeof kept.summary === 'string'
          ? kept.summary
          : '';
      const nextSummary =
        'summary' in entry && typeof entry.summary === 'string' ? entry.summary : '';
      if (kept !== undefined && keptSummary.trim().length === 0 && nextSummary.trim().length > 0) {
        out[prev.index] = { ...kept, summary: nextSummary };
      }
      continue;
    }
    const index = out.length;
    out.push(entry);
    last.set(entry.parentToolUseId, { tag: entry._tag, index });
  }
  return out;
};

/**
 * Builds a sparse `BackgroundTaskBreakdown` omitting zero-valued kinds, or returns `undefined`
 * when no categorized background tasks are running.
 */
export function buildBackgroundBreakdown(counts: {
  readonly shell?: number | undefined;
  readonly subagent?: number | undefined;
  readonly workflow?: number | undefined;
}): BackgroundTaskBreakdown | undefined {
  const shell = counts.shell ?? 0;
  const subagent = counts.subagent ?? 0;
  const workflow = counts.workflow ?? 0;
  if (shell === 0 && subagent === 0 && workflow === 0) return undefined;
  return {
    ...(shell > 0 ? { shell } : {}),
    ...(subagent > 0 ? { subagent } : {}),
    ...(workflow > 0 ? { workflow } : {}),
  };
}

/** Structural equality for two optional `BackgroundTaskBreakdown` values. */
export function backgroundBreakdownEqual(
  a: BackgroundTaskBreakdown | undefined,
  b: BackgroundTaskBreakdown | undefined,
): boolean {
  return (
    (a?.shell ?? 0) === (b?.shell ?? 0) &&
    (a?.subagent ?? 0) === (b?.subagent ?? 0) &&
    (a?.workflow ?? 0) === (b?.workflow ?? 0)
  );
}

/** One composed message delivered to an agent connection. `id` is echoed back in `Consumed`. */
export interface InternalMessage {
  readonly id: string;
  readonly text: string;
}

/** A stored session could not be attached when creating a resumed SDK session. */
export class WorkerSetupError extends Schema.TaggedError<WorkerSetupError>()('WorkerSetupError', {
  sessionId: Schema.String,
  reason: Schema.Literals(['SessionNotFound', 'SessionUnreadable']),
}) {}

/** How long a session may take to list its skills. */
const listSkillsTimeout = '10 seconds';

/**
 * A session's skill listing, bounded by its timeout (interrupting it, so its finalizers close what
 * it opened): any failure is logged by `log`, which must not log payloads, then becomes
 * `SkillsUnavailable`.
 */
export const boundedListing = <A, E>(
  listing: Effect.Effect<A, E>,
  log: (error: E | Cause.TimeoutError) => Effect.Effect<void>,
  timeout: Duration.Input = listSkillsTimeout,
): Effect.Effect<A, SkillsUnavailable> =>
  listing.pipe(
    Effect.timeout(timeout),
    Effect.tapError(log),
    Effect.mapError(
      (error) =>
        new SkillsUnavailable({ reason: Cause.isTimeoutError(error) ? 'TimedOut' : 'Failed' }),
    ),
  );

/** Classification of a `ToolFault` returned by `LiveSdkSession.respondToPrompt`. */
export type PromptFaultClassification =
  | { readonly kind: 'stale' }
  | { readonly kind: 'invalid'; readonly detail?: string }
  | { readonly kind: 'fault' };

const invalidInteractionResponsePrefix = 'InvalidInteractionResponse:';

/**
 * Classifies a `ToolFault` from `respondToPrompt` into stale request, invalid response (with
 * optional driver detail), or an unclassified fault. Shared by GUI and Fluidcast controllers so
 * driver reason parsing has one owner.
 */
export function classifyPromptFault(fault: ToolFault): PromptFaultClassification {
  if (fault.reason === 'InteractionNotFound') {
    return { kind: 'stale' };
  }
  if (fault.reason === 'InvalidInteractionResponse') {
    return { kind: 'invalid' };
  }
  if (fault.reason.startsWith(invalidInteractionResponsePrefix)) {
    const detail = fault.reason.slice(invalidInteractionResponsePrefix.length).trim();
    return detail.length > 0 ? { kind: 'invalid', detail } : { kind: 'invalid' };
  }
  return { kind: 'fault' };
}

/**
 * Builds the `LiveSdkEvent` sequence for a rejected/unreadable prompt command.
 *
 * When a real turn is already running (`turnRunning === true`), emits only a `Notice` so we never
 * invent a synthetic `turnEnd`/`Settled` and prematurely close the live turn. When idle
 * (`turnRunning === false`), also emits `turnEnd('error')` and `Settled` so the rejected send
 * settles cleanly.
 */
export function commandRejectionEvents(input: {
  readonly turnRunning: boolean;
  readonly code: string;
  readonly text: string;
  readonly at?: number | undefined;
}): readonly LiveSdkEvent[] {
  const notice: LiveSdkEvent = {
    _tag: 'Notice',
    tone: 'warn',
    code: input.code,
    text: input.text,
    at: input.at ?? Date.now(),
  };
  if (input.turnRunning) return [notice];
  return [
    notice,
    {
      _tag: 'Entry',
      entry: {
        _tag: 'turnEnd',
        parentToolUseId: null,
        outcome: 'error',
        message: input.code,
      },
    },
    { _tag: 'Settled' },
  ];
}
