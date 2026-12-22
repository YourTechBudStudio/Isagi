import { useEffect, useRef, useState } from 'react';

import { chatTranscriptCopy } from '../../copy/index.js';
import { formatDuration, type ComposerStatus } from '../../lib/chat/transcript.js';
import {
  VERB_ROTATE_MS,
  initialLiveStatusDisplay,
  reconcileLiveStatusDisplay,
  rotatingVerbIndex,
  type LiveStatusDisplayState,
} from './live-status-model.js';

export interface LiveStatusBarProps {
  readonly status: ComposerStatus | null;
  /**
   * Number of stepped strip tiers docked directly above the composer:
   * 0 = composer only (aligns prism over `❯`),
   * 1 = single strip docked (aligns prism over strip leading dot),
   * 2 = tiered PlanStrip above another strip (aligns prism over top strip dot).
   */
  readonly dockTier: 0 | 1 | 2;
  readonly supportsInterrupt: boolean;
}

function composerStatusLabel(
  status: ComposerStatus,
  since: number | null,
  elapsedMs: number,
  fallbackStep: number,
): string {
  switch (status.kind) {
    case 'thinking': {
      const verbs = chatTranscriptCopy.thinkingVerbs;
      const idx = rotatingVerbIndex(since, elapsedMs, fallbackStep, verbs.length);
      return verbs[idx] ?? chatTranscriptCopy.thinking;
    }
    case 'compacting': {
      const verbs = chatTranscriptCopy.compactingVerbs;
      const idx = rotatingVerbIndex(since, elapsedMs, fallbackStep, verbs.length);
      return verbs[idx] ?? chatTranscriptCopy.compacting;
    }
    case 'reply':
      return chatTranscriptCopy.writingReply;
    case 'tool':
      return chatTranscriptCopy.toolRunning(status.summary);
    case 'background':
      return chatTranscriptCopy.backgroundRunning.label(status);
  }
}

/**
 * Unified live turn status bar rendered above the composer and docked strips, outside `.chat-scroll`.
 * Keeps the transcript strictly monotonic (zero mid-turn bounce) while reporting thinking, active
 * tools, streaming replies, and background work (`Waiting on …`) anchored to `turnStartedAt`.
 */
export function LiveStatusBar({ status, dockTier, supportsInterrupt }: LiveStatusBarProps) {
  const [now, setNow] = useState(() => Date.now());
  const [fallbackStep, setFallbackStep] = useState(0);
  const [display, setDisplay] = useState<LiveStatusDisplayState>(() =>
    initialLiveStatusDisplay(status, Date.now()),
  );
  const latestStatusRef = useRef(status);

  useEffect(() => {
    latestStatusRef.current = status;
    setDisplay((prev) => reconcileLiveStatusDisplay(prev, status, Date.now()));
  }, [status]);

  useEffect(() => {
    if (display.nextCheckAt === null) return undefined;
    const delay = Math.max(0, display.nextCheckAt - Date.now());
    const timer = window.setTimeout(() => {
      setDisplay((prev) => reconcileLiveStatusDisplay(prev, latestStatusRef.current, Date.now()));
    }, delay);
    return () => window.clearTimeout(timer);
  }, [display.nextCheckAt]);

  const shown = display.shown;
  const active = shown !== null;
  const since = shown?.since ?? null;

  useEffect(() => {
    if (!active || since === null) return undefined;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 100);
    return () => window.clearInterval(timer);
  }, [active, since]);

  useEffect(() => {
    if (!active || since !== null) {
      setFallbackStep(0);
      return undefined;
    }
    const timer = window.setInterval(() => {
      setFallbackStep((current) => (current + 1) % chatTranscriptCopy.thinkingVerbs.length);
    }, VERB_ROTATE_MS);
    return () => window.clearInterval(timer);
  }, [active, since]);

  const elapsedMs = since === null ? 0 : Math.max(0, now - since);
  const showElapsed = active && since !== null && elapsedMs >= 400;
  const label = shown === null ? '' : composerStatusLabel(shown, since, elapsedMs, fallbackStep);

  return (
    <div
      className={active ? 'live-bar-wrap' : 'live-bar-wrap is-idle'}
      aria-hidden={!active || undefined}
    >
      <div className="live-bar-inner">
        <div className="live-status-bar" data-dock-tier={dockTier}>
          <span className="prism-bloom" aria-hidden="true">
            <span className="prism-layer p1">·</span>
            <span className="prism-layer p2">◇</span>
            <span className="prism-layer p3">◈</span>
            <span className="prism-layer p4">❖</span>
            <span className="prism-layer p5">✦</span>
          </span>
          <span className="live-status-label" aria-live="polite">
            <span key={label} className="live-verb shimmer">
              {label}
            </span>
          </span>
          <span className="live-meta" aria-hidden="true">
            {showElapsed ? <span className="live-elapsed">{formatDuration(elapsedMs)}</span> : null}
            {showElapsed && supportsInterrupt ? <span className="live-meta-sep">·</span> : null}
            {supportsInterrupt ? (
              <span className="live-interrupt-hint">{chatTranscriptCopy.interruptHint}</span>
            ) : null}
          </span>
        </div>
      </div>
    </div>
  );
}
