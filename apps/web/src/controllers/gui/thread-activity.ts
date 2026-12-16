import { useEffect, useState } from 'react';

import { chatTranscriptCopy } from '../../copy/index.js';
import type { TranscriptActivity } from '../../lib/chat/transcript.js';

/** Delay before showing an inferred in-between thinking line after another active state ends. */
export const INFERRED_THINKING_DEBOUNCE_MS = 250;

export function activityLabel(activity: TranscriptActivity | null): string {
  if (activity === null || activity.kind === 'thinking') return chatTranscriptCopy.thinking;
  if (activity.kind === 'tool') return chatTranscriptCopy.toolRunning(activity.summary);
  return chatTranscriptCopy.backgroundRunning.label(activity);
}

/**
 * Presentation state for `ThinkingLine`: debounced visibility plus the runtime-owned start
 * timestamp (`since`), or `null` when no authoritative timestamp exists. Never fabricates a
 * mount-local `Date.now()` timestamp, so refreshing or revisiting a pane never resets elapsed time.
 *
 * When transitioning from inactive (`null`, e.g. a tool just finished) to an inferred busy-gap
 * thinking state (`kind === 'thinking' && inferred`), waits briefly before opening so sub-250ms
 * gaps between consecutive tools do not flash the slot or shift layout.
 */
export function useThreadActivity(activity: TranscriptActivity | null): {
  readonly visible: boolean;
  readonly since: number | null;
  readonly label: string;
} {
  const active = activity !== null;
  const isInferredThinking = activity?.kind === 'thinking' && activity.inferred;
  const [visible, setVisible] = useState<boolean>(() => active);
  if (!active && visible) {
    setVisible(false);
  } else if (active && !isInferredThinking && !visible) {
    setVisible(true);
  }
  useEffect(() => {
    if (!active || visible || !isInferredThinking) return undefined;
    const timer = window.setTimeout(() => {
      setVisible(true);
    }, INFERRED_THINKING_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [active, visible, isInferredThinking]);
  return {
    visible,
    since: visible ? (activity?.since ?? null) : null,
    label: activityLabel(activity),
  };
}
