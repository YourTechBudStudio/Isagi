import type { ChatState } from '../../lib/chat/reducer.js';

export interface SweepTracker {
  readonly sessionId: number;
  readonly baseline: number | null;
  readonly sweep: number;
}

export interface SweepSample {
  readonly sessionId: number;
  readonly loaded: boolean;
  readonly busy: boolean;
  readonly waiting: boolean;
  readonly count: number;
}

/** How many tool calls the main thread has started: each new one fires a sweep around the deck. */
export function toolStarts(chat: ChatState): number {
  let count = 0;
  for (const entry of chat.session?.history ?? []) {
    if (entry._tag === 'toolCall' && entry.parentToolUseId === null) count += 1;
  }
  return count;
}

export function initialSweepTracker(sample: SweepSample): SweepTracker {
  return {
    sessionId: sample.sessionId,
    baseline: sample.loaded ? sample.count : null,
    sweep: 0,
  };
}

/**
 * Pure transition for the composer's tool-call sweep counter.
 *
 * - Historical tool calls present on mount, session switch, or first snapshot set the baseline
 *   without firing a sweep.
 * - Going idle or waiting on the user resets `sweep` to `0` (cutting off any in-flight sweep)
 *   while preserving `baseline`, so returning to `busy` or resolving an approval never replays
 *   an old sweep.
 * - A live increase in `count` while `busy && !waiting` increments `sweep` by 1.
 */
export function nextSweep(tracker: SweepTracker, sample: SweepSample): SweepTracker {
  if (tracker.sessionId !== sample.sessionId) {
    return initialSweepTracker(sample);
  }
  if (!sample.loaded) {
    return tracker.baseline === null && tracker.sweep === 0
      ? tracker
      : { sessionId: sample.sessionId, baseline: null, sweep: 0 };
  }
  if (tracker.baseline === null) {
    return { sessionId: sample.sessionId, baseline: sample.count, sweep: 0 };
  }
  if (!sample.busy || sample.waiting) {
    return tracker.baseline === sample.count && tracker.sweep === 0
      ? tracker
      : { sessionId: sample.sessionId, baseline: sample.count, sweep: 0 };
  }
  if (sample.count !== tracker.baseline) {
    const sweep = sample.count > tracker.baseline ? tracker.sweep + 1 : tracker.sweep;
    return { sessionId: sample.sessionId, baseline: sample.count, sweep };
  }
  return tracker;
}
