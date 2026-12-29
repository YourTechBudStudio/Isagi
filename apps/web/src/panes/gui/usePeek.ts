import { useCallback, useEffect, useState } from 'react';

import type { CompactionRun } from '../../lib/chat/compaction-run.js';
import {
  canDismissPeek,
  dismissPeek,
  initialPeekState,
  peekPanel,
  reconcilePeek,
  togglePeek,
  type PeekPanel,
  type PeekView,
} from './peek-state.js';

/** How long a finished compaction stays on the panel before the transcript's seam takes over. */
const RESULT_HOLD_MS = 2_600;

export interface Peek {
  readonly panel: PeekPanel | null;
  readonly visible: boolean;
  readonly dismissible: boolean;
  readonly starting: boolean;
  /** The compaction whose result the panel is showing right now, so its seam waits. */
  readonly shownResultId: string | null;
  readonly toggle: (view: PeekView) => void;
  /** Gives the panel back to whatever compaction is running. */
  readonly closeView: () => void;
  readonly dismiss: () => void;
  readonly setStarting: (starting: boolean) => void;
}

/** One pane's peek: which view is open is client state; everything about a compaction is not. */
export function usePeek({
  run,
  covered,
  sessionKey,
}: {
  readonly run: CompactionRun | null;
  /** A pending question, `/resume` or the slash menu is in front of the panel. */
  readonly covered: boolean;
  /** Changes with the native session, which closes the panel. */
  readonly sessionKey: string;
}): Peek {
  const [held, setHeld] = useState({ sessionKey, state: initialPeekState });
  const current = held.sessionKey === sessionKey ? held.state : initialPeekState;
  const state = reconcilePeek(current, run, covered);
  if (held.sessionKey !== sessionKey || state !== held.state) setHeld({ sessionKey, state });

  const update = useCallback(
    (change: (state: typeof initialPeekState) => typeof initialPeekState) =>
      setHeld((value) => ({ ...value, state: change(value.state) })),
    [],
  );
  const panel = peekPanel(state, run);
  const visible = panel !== null && !covered;
  const shownResultId =
    visible && panel.kind === 'compact' && panel.run.phase === 'finished'
      ? panel.run.entryId
      : null;

  useEffect(() => {
    if (shownResultId === null) return;
    const timer = window.setTimeout(
      () => update((value) => ({ ...value, endedResultId: shownResultId })),
      RESULT_HOLD_MS,
    );
    return () => window.clearTimeout(timer);
  }, [shownResultId, update]);

  return {
    panel,
    visible,
    dismissible: canDismissPeek(panel, covered),
    starting: state.starting,
    shownResultId,
    toggle: useCallback((view) => update((value) => togglePeek(value, view)), [update]),
    closeView: useCallback(
      () => update((value) => ({ ...value, view: null, starting: false })),
      [update],
    ),
    dismiss: useCallback(() => update((value) => dismissPeek(value, run)), [update, run]),
    setStarting: useCallback((starting) => update((value) => ({ ...value, starting })), [update]),
  };
}
