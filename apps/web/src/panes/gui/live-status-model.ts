import { chatTranscriptCopy } from '../../copy/index.js';
import type { ComposerStatus } from '../../lib/chat/transcript.js';

export const VERB_ROTATE_MS = 14_000;
export const TOOL_SHOW_DELAY_MS = 500;
export const TOOL_MIN_HOLD_MS = 700;

export interface LiveStatusDisplayState {
  readonly shown: ComposerStatus | null;
  readonly toolShownAt: number | null;
  readonly pendingTool: { readonly toolUseId: string; readonly firstSeenAt: number } | null;
  readonly nextCheckAt: number | null;
}

function sameComposerStatus(a: ComposerStatus | null, b: ComposerStatus | null): boolean {
  if (a === b) return true;
  if (a === null || b === null || a.kind !== b.kind || a.since !== b.since) return false;
  switch (a.kind) {
    case 'thinking':
    case 'compacting':
    case 'reply':
      return true;
    case 'tool': {
      const bt = b as Extract<ComposerStatus, { readonly kind: 'tool' }>;
      return (
        a.toolUseId === bt.toolUseId &&
        a.summary === bt.summary &&
        a.category === bt.category &&
        a.toolStartedAt === bt.toolStartedAt
      );
    }
    case 'background': {
      const bb = b as Extract<ComposerStatus, { readonly kind: 'background' }>;
      return (
        a.count === bb.count &&
        a.title === bb.title &&
        a.byKind.shell === bb.byKind.shell &&
        a.byKind.subagent === bb.byKind.subagent &&
        a.byKind.workflow === bb.byKind.workflow &&
        a.byKind.other === bb.byKind.other
      );
    }
  }
}

function sameDisplayState(a: LiveStatusDisplayState, b: LiveStatusDisplayState): boolean {
  return (
    a.toolShownAt === b.toolShownAt &&
    a.nextCheckAt === b.nextCheckAt &&
    a.pendingTool?.toolUseId === b.pendingTool?.toolUseId &&
    a.pendingTool?.firstSeenAt === b.pendingTool?.firstSeenAt &&
    sameComposerStatus(a.shown, b.shown)
  );
}

/**
 * Initial display state on mount/SSR. A tool that has already been running for at least
 * `TOOL_SHOW_DELAY_MS` (e.g. after switching panes or reloading mid-command) shows immediately;
 * brand-new tools wait out the entry delay on the thinking state so fast commands don't flash.
 */
export function initialLiveStatusDisplay(
  status: ComposerStatus | null,
  now: number,
): LiveStatusDisplayState {
  if (status === null || status.kind !== 'tool') {
    return { shown: status, toolShownAt: null, pendingTool: null, nextCheckAt: null };
  }
  if (status.toolStartedAt !== null && now - status.toolStartedAt >= TOOL_SHOW_DELAY_MS) {
    return { shown: status, toolShownAt: now, pendingTool: null, nextCheckAt: null };
  }
  return {
    shown: { kind: 'thinking', since: status.since },
    toolShownAt: null,
    pendingTool: { toolUseId: status.toolUseId, firstSeenAt: now },
    nextCheckAt: now + TOOL_SHOW_DELAY_MS,
  };
}

/**
 * Reconciles live status transitions with tool hysteresis:
 * - Idle, streaming replies, and background waits apply immediately (no exit lag).
 * - Foreground tools must run for `TOOL_SHOW_DELAY_MS` (measured on the local clock) before
 *   replacing the thinking label, so fast commands never flash in the status bar.
 * - Once a tool is shown, it holds for at least `TOOL_MIN_HOLD_MS` before reverting to thinking
 *   or yielding to another tool, preventing brief end-of-tool flickers.
 */
export function reconcileLiveStatusDisplay(
  prev: LiveStatusDisplayState,
  incoming: ComposerStatus | null,
  now: number,
): LiveStatusDisplayState {
  let next: LiveStatusDisplayState;

  if (
    incoming === null ||
    incoming.kind === 'compacting' ||
    incoming.kind === 'reply' ||
    incoming.kind === 'background'
  ) {
    next = { shown: incoming, toolShownAt: null, pendingTool: null, nextCheckAt: null };
  } else if (
    incoming.kind === 'tool' &&
    prev.shown?.kind === 'tool' &&
    prev.shown.toolUseId === incoming.toolUseId
  ) {
    next = {
      shown: incoming,
      toolShownAt: prev.toolShownAt ?? now,
      pendingTool: null,
      nextCheckAt: null,
    };
  } else if (
    prev.shown?.kind === 'tool' &&
    prev.toolShownAt !== null &&
    now - prev.toolShownAt < TOOL_MIN_HOLD_MS
  ) {
    const heldShown =
      prev.shown.since === incoming.since ? prev.shown : { ...prev.shown, since: incoming.since };
    const pendingTool =
      incoming.kind === 'tool'
        ? prev.pendingTool?.toolUseId === incoming.toolUseId
          ? prev.pendingTool
          : { toolUseId: incoming.toolUseId, firstSeenAt: now }
        : null;
    next = {
      shown: heldShown,
      toolShownAt: prev.toolShownAt,
      pendingTool,
      nextCheckAt: prev.toolShownAt + TOOL_MIN_HOLD_MS,
    };
  } else if (incoming.kind === 'thinking') {
    next = { shown: incoming, toolShownAt: null, pendingTool: null, nextCheckAt: null };
  } else {
    const firstSeenAt =
      prev.pendingTool?.toolUseId === incoming.toolUseId ? prev.pendingTool.firstSeenAt : now;
    if (now - firstSeenAt >= TOOL_SHOW_DELAY_MS) {
      next = { shown: incoming, toolShownAt: now, pendingTool: null, nextCheckAt: null };
    } else {
      next = {
        shown: { kind: 'thinking', since: incoming.since },
        toolShownAt: null,
        pendingTool: { toolUseId: incoming.toolUseId, firstSeenAt },
        nextCheckAt: firstSeenAt + TOOL_SHOW_DELAY_MS,
      };
    }
  }

  return sameDisplayState(prev, next) ? prev : next;
}

export function rotatingVerbIndex(
  since: number | null,
  elapsedMs: number,
  fallbackStep: number,
  count: number,
): number {
  if (count <= 0) return 0;
  if (since === null) return Math.abs(fallbackStep) % count;
  const base = Math.floor(since / VERB_ROTATE_MS);
  const steps = Math.floor(Math.max(0, elapsedMs) / VERB_ROTATE_MS);
  return Math.abs(base + steps) % count;
}

export function thinkingVerbIndex(
  since: number | null,
  elapsedMs: number,
  fallbackStep: number,
): number {
  return rotatingVerbIndex(since, elapsedMs, fallbackStep, chatTranscriptCopy.thinkingVerbs.length);
}
