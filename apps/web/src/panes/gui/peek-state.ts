/**
 * Which panel a pane's peek shows. The user opens `/context` and `/usage`; a compaction shows itself
 * from the runtime's own events. Pure, so the hand-off from the panel to the transcript's seam is
 * one derivation: `peekPanel` names the compaction the panel is showing, and only that seam hides.
 */
import type { CompactionRun } from '../../lib/chat/compaction-run.js';

export type PeekView = 'context' | 'usage';

export interface PeekState {
  readonly view: PeekView | null;
  /** The start time of the last run seen, so each run takes over the panel once. */
  readonly runStartedAt: number | null;
  /** The finished compaction whose result is over: held long enough, closed or covered. */
  readonly endedResultId: string | null;
  /** `Compact now` was pressed and the runtime has not reported the start yet. */
  readonly starting: boolean;
}

export const initialPeekState: PeekState = {
  view: null,
  runStartedAt: null,
  endedResultId: null,
  starting: false,
};

export type PeekPanel =
  | { readonly kind: PeekView }
  | { readonly kind: 'compact'; readonly run: CompactionRun };

export function peekPanel(state: PeekState, run: CompactionRun | null): PeekPanel | null {
  if (state.view !== null) return { kind: state.view };
  if (run === null) return null;
  if (run.phase === 'finished' && run.entryId === state.endedResultId) return null;
  return { kind: 'compact', run };
}

/** The same command closes its panel; another one takes it over. */
export function togglePeek(state: PeekState, view: PeekView): PeekState {
  return { ...state, view: state.view === view ? null : view, starting: false };
}

/**
 * Settles the state against the run and what covers the panel, before it is drawn. A run Isagi
 * started takes over whatever is open; any other leaves `/usage` alone, and only turns an open
 * `/context` into the compaction on the same tray. A result nobody can see is over, so its seam
 * shows at once.
 */
export function reconcilePeek(
  state: PeekState,
  run: CompactionRun | null,
  covered: boolean,
): PeekState {
  if (run === null) return state;
  let next = state;
  if (run.startedAt !== state.runStartedAt) {
    const keepsUsage = state.view === 'usage' && run.trigger !== 'manual';
    next = {
      ...next,
      runStartedAt: run.startedAt,
      view: keepsUsage ? 'usage' : null,
      starting: false,
    };
  }
  if (
    run.phase === 'finished' &&
    next.endedResultId !== run.entryId &&
    (covered || next.view !== null)
  ) {
    next = { ...next, endedResultId: run.entryId };
  }
  return next;
}

export function dismissPeek(state: PeekState, run: CompactionRun | null): PeekState {
  if (state.view !== null) return { ...state, view: null, starting: false };
  return run?.phase === 'finished' ? { ...state, endedResultId: run.entryId } : state;
}

/** Esc closes a panel the user can close; a running compaction leaves Esc to the interrupt. */
export function canDismissPeek(panel: PeekPanel | null, covered: boolean): boolean {
  if (panel === null || covered) return false;
  return panel.kind !== 'compact' || panel.run.phase === 'finished';
}
