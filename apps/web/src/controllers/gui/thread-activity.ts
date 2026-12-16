import { useEffect, useState } from 'react';

import { chatTranscriptCopy } from '../../copy/index.js';
import type { TranscriptActivity } from '../../lib/chat/transcript.js';

/** Delay before showing an inferred in-between thinking line after another active state ends. */
export const INFERRED_THINKING_DEBOUNCE_MS = 250;

export function activityLabel(activity: TranscriptActivity | null): string {
  if (activity === null || activity.kind === 'thinking') return chatTranscriptCopy.thinking;
  if (activity.kind === 'tool') return chatTranscriptCopy.toolRunning(activity.summary);
  if (activity.title !== null) return chatTranscriptCopy.backgroundRunning.one(activity.title);
  return activity.count > 1
    ? chatTranscriptCopy.backgroundRunning.many(activity.count)
    : chatTranscriptCopy.backgroundRunning.fallback;
}

/**
 * Returns the timestamp to show on `ThinkingLine`: the runtime's explicit `since` when present,
 * else a local timestamp captured while `activity` is active, and `null` once idle.
 *
 * When transitioning from inactive (`null`, e.g. a tool just finished) to an inferred busy-gap
 * thinking state (`kind === 'thinking' && since === null`), waits briefly before opening so
 * sub-250ms gaps between consecutive tools do not flash the slot or shift layout.
 */
export function useActivitySince(activity: TranscriptActivity | null): number | null {
  const explicit = activity?.kind === 'thinking' ? activity.since : null;
  const active = activity !== null;
  const isInferredThinking = activity?.kind === 'thinking' && activity.since === null;
  const [inferredSince, setInferredSince] = useState<number | null>(() =>
    active ? (explicit ?? Date.now()) : null,
  );
  if (!active && inferredSince !== null) {
    setInferredSince(null);
  } else if (explicit !== null && inferredSince !== explicit) {
    setInferredSince(explicit);
  }
  useEffect(() => {
    if (!active || explicit !== null) return undefined;
    if (inferredSince !== null) return undefined;
    if (!isInferredThinking) {
      setInferredSince(Date.now());
      return undefined;
    }
    const timer = window.setTimeout(() => {
      setInferredSince(Date.now());
    }, INFERRED_THINKING_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [active, explicit, inferredSince, isInferredThinking]);
  return explicit ?? inferredSince;
}
