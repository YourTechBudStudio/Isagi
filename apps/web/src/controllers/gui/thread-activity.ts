import { useState } from 'react';

import { chatTranscriptCopy } from '../../copy/index.js';
import type { TranscriptActivity } from '../../lib/chat/transcript.js';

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
 */
export function useActivitySince(activity: TranscriptActivity | null): number | null {
  const explicit = activity?.kind === 'thinking' ? activity.since : null;
  const active = activity !== null;
  const [inferredSince, setInferredSince] = useState<number | null>(() =>
    explicit === null && active ? Date.now() : null,
  );
  if (explicit !== null || !active) {
    if (inferredSince !== null) setInferredSince(null);
  } else if (inferredSince === null) {
    setInferredSince(Date.now());
  }
  return explicit ?? inferredSince;
}
