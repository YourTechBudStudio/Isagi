import { useEffect, useState } from 'react';

import { chatTranscriptCopy } from '../../copy/index.js';
import { formatDuration, type ComposerStatus } from '../../lib/chat/transcript.js';

const VERB_ROTATE_MS = 2200;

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

function composerStatusLabel(status: ComposerStatus, verbIndex: number): string {
  switch (status.kind) {
    case 'thinking': {
      const verbs = chatTranscriptCopy.thinkingVerbs;
      return verbs[Math.abs(verbIndex) % verbs.length] ?? chatTranscriptCopy.thinking;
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
  const active = status !== null;
  const since = status?.since ?? null;
  const isThinking = status?.kind === 'thinking';

  const [now, setNow] = useState(() => Date.now());
  const [verbIndex, setVerbIndex] = useState(() =>
    since === null
      ? 0
      : Math.floor(since / VERB_ROTATE_MS) % chatTranscriptCopy.thinkingVerbs.length,
  );

  useEffect(() => {
    if (!active || since === null) return undefined;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 100);
    return () => window.clearInterval(timer);
  }, [active, since]);

  useEffect(() => {
    if (!isThinking) return undefined;
    const timer = window.setInterval(() => {
      setVerbIndex((current) => (current + 1) % chatTranscriptCopy.thinkingVerbs.length);
    }, VERB_ROTATE_MS);
    return () => window.clearInterval(timer);
  }, [isThinking]);

  const elapsedMs = since === null ? 0 : Math.max(0, now - since);
  const showElapsed = active && since !== null && elapsedMs >= 400;
  const label = status === null ? '' : composerStatusLabel(status, verbIndex);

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
