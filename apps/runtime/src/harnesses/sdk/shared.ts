/** Shared helpers for Isagi's host-owned SDK workers. */
import {
  SkillsUnavailable,
  type TranscriptEntry,
} from '@yourtechbudstudio/fluidcast-tool-agent/schema';
import { Cause, type Duration, Effect, Schema } from 'effect';

/** The cap on a tool call's input JSON and a tool result's text, in characters. */
export const maxContentLength = 4000;

/** `text` cut to `maxContentLength`, with `truncated` saying whether the cap applied. */
export const capped = (text: string) =>
  text.length > maxContentLength
    ? { text: text.slice(0, maxContentLength), truncated: true }
    : { text, truncated: false };

/**
 * Stored history without repeated thinking markers: drops a `thinking` entry when the previous
 * entry with the same `parentToolUseId` (entries of other parents are skipped) is also `thinking`.
 * Live, one marker starts each thinking stretch and only an entry of the same parent ends it, so
 * this makes a restored session show what a live one would have.
 */
export const oneThinkingPerStretch = <
  Entry extends Pick<TranscriptEntry, '_tag' | 'parentToolUseId'>,
>(
  entries: ReadonlyArray<Entry>,
): ReadonlyArray<Entry> => {
  const last = new Map<string | null, TranscriptEntry['_tag']>();
  return entries.filter((entry) => {
    const repeated = entry._tag === 'thinking' && last.get(entry.parentToolUseId) === 'thinking';
    last.set(entry.parentToolUseId, entry._tag);
    return !repeated;
  });
};

/** One composed message delivered to an agent connection. `id` is echoed back in `Consumed`. */
export interface InternalMessage {
  readonly id: string;
  readonly text: string;
}

/** A stored session could not be attached when creating a resumed worker. */
export class WorkerSetupError extends Schema.TaggedError<WorkerSetupError>()('WorkerSetupError', {
  sessionId: Schema.String,
  reason: Schema.Literals(['SessionNotFound', 'SessionUnreadable']),
}) {}

/** How long a worker may take to list its skills. */
const listSkillsTimeout = '10 seconds';

/**
 * A worker's skill listing, bounded by its timeout (interrupting it, so its finalizers close what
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
