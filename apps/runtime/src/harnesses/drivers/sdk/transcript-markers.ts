/**
 * Transcript markers: the notes a GUI transcript shows between history entries (a resolved
 * interaction, an approved plan) and the delivery tags on prompts (`steer`, `queue`, skipped). A
 * native transcript keeps none of them, so `LiveSdkSession` keeps them in memory for its
 * `Snapshot` and appends each one to the agent session's `transcript-markers.jsonl`, keyed by an
 * entry a restored history also has: a tool call or result by its native id, or a prompt by its
 * text. A relaunched session (after a controller switch or a runtime restart) re-places the lines
 * of its native session against the restored history. Pure except for the two file helpers.
 */
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';

import { Schema } from 'effect';

import {
  approvedPlanSchema,
  compactionTriggerSchema,
  contextSizeSchema,
  interactionKindSchema,
  interactionOutcomeSchema,
  promptDeliveryModeSchema,
  type TranscriptMarkerWire,
} from '@isagi/shared/contracts';

import type { CompactionEntry, ContextSize, LiveSdkEntry } from './contract.js';

export type TranscriptMarker = TranscriptMarkerWire;

/** The most markers a session keeps in memory and re-reads from its file. */
export const maxTranscriptMarkers = 500;

/** How much of a prompt's text identifies it when the history is restored. */
const promptKeyChars = 400;

const anchorKeySchema = Schema.Union([
  Schema.Struct({ at: Schema.Literal('start') }),
  Schema.Struct({
    at: Schema.Literal('tool'),
    toolUseId: Schema.String,
    phase: Schema.Literals(['call', 'result']),
  }),
  Schema.Struct({ at: Schema.Literal('prompt'), text: Schema.String }),
  Schema.Struct({ at: Schema.Literal('compaction'), compactionId: Schema.String }),
]);

/** The entry a marker follows, by what a restored history still has. */
type MarkerAnchorKey = typeof anchorKeySchema.Type;

const compactionMarkSchema = Schema.Struct({
  kind: Schema.Literal('compaction'),
  compactionId: Schema.String,
  trigger: Schema.NullOr(compactionTriggerSchema),
  before: Schema.NullOr(contextSizeSchema),
  after: Schema.NullOr(contextSizeSchema),
  durationMs: Schema.NullOr(Schema.Number),
  instructions: Schema.NullOr(Schema.String),
  completedAt: Schema.NullOr(Schema.Number),
});

export type CompactionTranscriptMark = typeof compactionMarkSchema.Type;

const markSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('interactionResolved'),
    interaction: interactionKindSchema,
    outcome: interactionOutcomeSchema,
    summary: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({ kind: Schema.Literal('planApproved'), plan: approvedPlanSchema }),
  Schema.Struct({
    kind: Schema.Literal('promptTag'),
    delivery: promptDeliveryModeSchema,
    skippedPrompt: Schema.Boolean,
  }),
  compactionMarkSchema,
]);

export type TranscriptMark = typeof markSchema.Type;

const markLineSchema = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  nativeSessionId: Schema.String,
  after: anchorKeySchema,
  mark: markSchema,
});

type TranscriptMarkLine = typeof markLineSchema.Type;

const decodeLine = Schema.decodeUnknownOption(markLineSchema);

const promptKey = (text: string) => text.trim().slice(0, promptKeyChars);

const isMainPrompt = (
  entry: LiveSdkEntry,
): entry is Extract<LiveSdkEntry, { readonly _tag: 'prompt' }> =>
  entry._tag === 'prompt' && entry.parentToolUseId === null && !entry.isMeta;

/** The key of the main-thread entry a marker placed after `anchor` entries of `history` follows. */
export function anchorKeyAt(history: readonly LiveSdkEntry[], anchor: number): MarkerAnchorKey {
  for (let index = Math.min(anchor, history.length) - 1; index >= 0; index -= 1) {
    const entry = history[index]!;
    if (entry.parentToolUseId !== null) continue;
    if (entry._tag === 'toolCall' || entry._tag === 'toolResult') {
      return {
        at: 'tool',
        toolUseId: entry.toolUseId,
        phase: entry._tag === 'toolCall' ? 'call' : 'result',
      };
    }
    if (entry._tag === 'prompt' && !entry.isMeta)
      return { at: 'prompt', text: promptKey(entry.text) };
  }
  return { at: 'start' };
}

export function compactionAnchorKey(compactionId: string): MarkerAnchorKey {
  return { at: 'compaction', compactionId };
}

export function compactionMarkOf(entry: CompactionEntry): CompactionTranscriptMark {
  return {
    kind: 'compaction',
    compactionId: entry.id,
    trigger: entry.trigger,
    before: entry.before,
    after: entry.after,
    durationMs: entry.durationMs,
    instructions: entry.instructions,
    completedAt: entry.completedAt,
  };
}

function mergeContextSize(
  harness: ContextSize | null,
  saved: ContextSize | null,
): ContextSize | null {
  if (harness === null) return saved;
  if (saved === null) return harness;
  if (harness.estimated && !saved.estimated) return saved;
  if (harness.groups === null && saved.groups !== null && harness.tokens === saved.tokens) {
    return { ...harness, groups: saved.groups };
  }
  return harness;
}

function mergeCompactionFacts(
  entry: CompactionEntry,
  saved: CompactionTranscriptMark,
): CompactionEntry {
  return {
    ...entry,
    trigger: entry.trigger ?? saved.trigger,
    before: mergeContextSize(entry.before, saved.before),
    after: mergeContextSize(entry.after, saved.after),
    durationMs: entry.durationMs ?? saved.durationMs,
    instructions: entry.instructions ?? saved.instructions,
    completedAt: entry.completedAt ?? saved.completedAt,
  };
}

/**
 * Stateful anchor locator shared by both `restoreTranscriptMarks` and
 * `rewriteTranscriptMarksAfterRewind` so disk retention and live/load restore agree identically
 * on which tool calls and prompts survive.
 */
function makeAnchorLocator(history: readonly LiveSdkEntry[]) {
  let promptCursor = 0;
  return (key: MarkerAnchorKey): number | null => {
    switch (key.at) {
      case 'start':
        return -1;
      case 'tool': {
        const tag = key.phase === 'call' ? 'toolCall' : 'toolResult';
        const index = history.findIndex(
          (entry) =>
            entry._tag === tag &&
            entry.parentToolUseId === null &&
            entry.toolUseId === key.toolUseId,
        );
        return index < 0 ? null : index;
      }
      case 'prompt': {
        for (let index = promptCursor; index < history.length; index += 1) {
          const entry = history[index]!;
          if (
            isMainPrompt(entry) &&
            (entry.text.includes(key.text) || promptKey(entry.text).includes(key.text))
          ) {
            promptCursor = index;
            return index;
          }
        }
        return null;
      }
      case 'compaction': {
        const index = history.findIndex(
          (entry) => entry._tag === 'compaction' && entry.id === key.compactionId,
        );
        return index < 0 ? null : index;
      }
    }
  };
}

/**
 * Re-applies a native session's marks to its restored history: prompt tags go back onto their
 * prompts, compaction marks enrich matching compaction entries (later marks supersede earlier
 * ones, never creating entries or affecting `lastAnchor`), and the other marks become markers.
 */
export function restoreTranscriptMarks(
  history: readonly LiveSdkEntry[],
  lines: readonly TranscriptMarkLine[],
): { readonly history: readonly LiveSdkEntry[]; readonly markers: readonly TranscriptMarker[] } {
  const restored = [...history];
  const markers: TranscriptMarker[] = [];
  const locate = makeAnchorLocator(restored);
  const latestCompactionMarks = new Map<string, CompactionTranscriptMark>();
  let lastAnchor = 0;

  for (const line of lines) {
    const mark = line.mark;
    if (mark.kind === 'compaction') {
      latestCompactionMarks.set(mark.compactionId, mark);
      continue;
    }
    const index = locate(line.after);
    const anchor = index === null ? lastAnchor : index + 1;
    lastAnchor = anchor;
    if (mark.kind === 'promptTag') {
      const entry = index === null ? undefined : restored[index];
      if (entry?._tag === 'prompt') {
        restored[index!] = {
          ...entry,
          delivery: mark.delivery,
          ...(mark.skippedPrompt ? { skippedPrompt: true } : {}),
        };
      }
      continue;
    }
    const marker = markerOf(mark, `m${markers.length}`, anchor);
    if (marker !== null) markers.push(marker);
  }

  if (latestCompactionMarks.size > 0) {
    for (let index = 0; index < restored.length; index += 1) {
      const entry = restored[index]!;
      if (entry._tag !== 'compaction') continue;
      const saved = latestCompactionMarks.get(entry.id);
      if (saved !== undefined) {
        restored[index] = mergeCompactionFacts(entry, saved);
      }
    }
  }

  const kept = markers.slice(-maxTranscriptMarkers).map((marker, index) => ({
    ...marker,
    id: `m${index}`,
  }));
  return { history: restored, markers: kept };
}

/** The marker a mark becomes at `anchor`, or `null` for a prompt tag or compaction mark. */
export function markerOf(
  mark: TranscriptMark,
  id: string,
  anchor: number,
): TranscriptMarker | null {
  switch (mark.kind) {
    case 'interactionResolved':
      return {
        kind: 'interactionResolved',
        id,
        anchor,
        interaction: mark.interaction,
        outcome: mark.outcome,
        summary: mark.summary,
      };
    case 'planApproved':
      return { kind: 'planApproved', id, anchor, plan: mark.plan };
    case 'promptTag':
    case 'compaction':
      return null;
  }
}

/** The valid lines of `path` for one native session, oldest first; a missing or broken file has none. */
export function readTranscriptMarks(
  path: string,
  nativeSessionId: string,
): readonly TranscriptMarkLine[] {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return [];
  }
  const lines: TranscriptMarkLine[] = [];
  for (const text of raw.split('\n')) {
    if (text.trim() === '') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      continue;
    }
    const decoded = decodeLine(parsed);
    if (decoded._tag === 'Some' && decoded.value.nativeSessionId === nativeSessionId) {
      lines.push(decoded.value);
    }
  }
  return lines.slice(-maxTranscriptMarkers * 2);
}

/** Appends one line (mode `0o600`). Throws on a filesystem failure; the caller logs it. */
export function appendTranscriptMark(path: string, line: TranscriptMarkLine): void {
  appendFileSync(path, `${JSON.stringify(line)}\n`, { encoding: 'utf8', mode: 0o600 });
}

/**
 * Rewrites `transcript-markers.jsonl` after a rewind by keeping only original lines whose anchor
 * key (`after`) still matches an entry in `keptHistory` using the same locator as
 * `restoreTranscriptMarks` (preserving `promptTag`, `interactionResolved`, and `planApproved`
 * lines for surviving turns, plus all lines of other native sessions or unknown schema versions).
 * When `cleared` is true (e.g. turn-1 reset), drops all lines for `nativeSessionId`. When
 * `nextSessionId` is provided and differs from `nativeSessionId` (e.g. fork-based rewind),
 * surviving lines and `planApproved` plans are remapped to `nextSessionId`.
 */
export function rewriteTranscriptMarksAfterRewind(
  path: string,
  nativeSessionId: string,
  keptHistory: readonly LiveSdkEntry[],
  cleared: boolean,
  nextSessionId?: string,
): void {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return;
  }

  const locate = makeAnchorLocator(keptHistory);
  const anchorSurvives = (after: MarkerAnchorKey): boolean => {
    if (cleared) return false;
    if (after.at === 'start') return keptHistory.length > 0;
    return locate(after) !== null;
  };

  const keptLines: string[] = [];
  for (const text of raw.split('\n')) {
    if (text.trim() === '') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      keptLines.push(text);
      continue;
    }
    const decoded = decodeLine(parsed);
    if (decoded._tag !== 'Some') {
      keptLines.push(text);
      continue;
    }
    if (decoded.value.nativeSessionId !== nativeSessionId) {
      keptLines.push(JSON.stringify(decoded.value));
      continue;
    }
    if (anchorSurvives(decoded.value.after)) {
      if (nextSessionId !== undefined && nextSessionId !== nativeSessionId) {
        const remappedMark: TranscriptMark =
          decoded.value.mark.kind === 'planApproved'
            ? {
                ...decoded.value.mark,
                plan: { ...decoded.value.mark.plan, nativeSessionId: nextSessionId },
              }
            : decoded.value.mark;
        keptLines.push(
          JSON.stringify({
            ...decoded.value,
            nativeSessionId: nextSessionId,
            mark: remappedMark,
          }),
        );
      } else {
        keptLines.push(JSON.stringify(decoded.value));
      }
    }
  }

  const payload = keptLines.join('\n');
  const tmpPath = `${path}.tmp.${process.pid}.${Date.now()}`;
  mkdirSync(dirname(path), { recursive: true });
  try {
    writeFileSync(tmpPath, payload.length > 0 ? `${payload}\n` : '', {
      encoding: 'utf8',
      mode: 0o600,
    });
    renameSync(tmpPath, path);
  } catch (error) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Best-effort cleanup of temp file.
    }
    throw error;
  }
}
