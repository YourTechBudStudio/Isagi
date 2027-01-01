/**
 * Coming back to a process whose connection dropped. A terminal that lost only its connection asks
 * the runtime for the same live process again, on its own; the claim names that process
 * (`expectedProcessIncarnation`), so the runtime can never launch one for it or take it from another
 * client (ADR 0006). `attachment-decision.ts` covers the other automatic attach, a session whose
 * process was replaced.
 * The rules are here; `rejoiner.ts` runs them against a clock and `use-terminal-rejoin.ts` ties them
 * to a pane.
 */
import type { TerminalAttachmentSnapshot } from './controller.js';

/**
 * Waits before each claim. The first goes at once and the second follows closely, because the
 * runtime may still be letting go of this page's own old socket. Together they outlast the
 * runtime's 20 s release of a client that vanished without closing.
 */
export const REJOIN_DELAYS_MS = [0, 300, 1_000, 2_000, 4_000, 7_000, 8_000, 7_000] as const;
/** A claim with no answer by now counts as failed; its late answer is ignored. */
export const REJOIN_CLAIM_TIMEOUT_MS = 8_000;
/** No claim starts later than this after the connection was lost; Reconnect takes over. */
export const REJOIN_WINDOW_MS = 30_000;
/** A connection that drops again this soon continues the last run rather than starting a new one. */
const STABLE_AFTER_MS = 10_000;

/** One run of attempts to get back to one process. */
export interface RejoinRun {
  readonly incarnation: string;
  readonly startedAt: number;
  attempts: number;
  /** When a rejoined terminal was last shown, or `null` while none has been. */
  rejoinedAt: number | null;
}

/**
 * The process to rejoin, or `null` when this end is not a lost connection. Every other end keeps
 * its prompt: `moved` and `superseded` mean someone else holds the session, `exited` and a protocol
 * error mean there is nothing to go back to. A claim that succeeded may lose its socket before the
 * runtime has named the process on it, so the run in progress supplies the name then.
 */
export function lostIncarnation(
  presentation: Pick<
    TerminalAttachmentSnapshot,
    'phase' | 'sealReason' | 'notice' | 'processIncarnation'
  >,
  projectedIncarnation: string | null,
  running: RejoinRun | null,
): string | null {
  if (presentation.phase !== 'sealed' || projectedIncarnation === null) return null;
  const lost =
    presentation.sealReason === 'disconnected' ||
    (presentation.sealReason === 'errored' && presentation.notice?.kind === 'transport');
  if (!lost) return null;
  const incarnation = presentation.processIncarnation ?? running?.incarnation ?? null;
  return incarnation === projectedIncarnation ? incarnation : null;
}

export function beginRejoinRun(
  previous: RejoinRun | null,
  incarnation: string,
  now: number,
): RejoinRun {
  if (
    previous?.incarnation === incarnation &&
    (previous.rejoinedAt === null || now - previous.rejoinedAt < STABLE_AFTER_MS)
  ) {
    return previous;
  }
  return { incarnation, startedAt: now, attempts: 0, rejoinedAt: null };
}

/** How long to wait before the next claim, or `null` when the run is over. */
export function nextRejoinDelay(run: RejoinRun, now: number): number | null {
  const delay = REJOIN_DELAYS_MS[run.attempts];
  if (delay === undefined || now + delay - run.startedAt > REJOIN_WINDOW_MS) return null;
  return delay;
}
