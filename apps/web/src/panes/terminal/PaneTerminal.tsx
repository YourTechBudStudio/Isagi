import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';

import { FLOATING_PANELS_RESERVE_PX } from '../../components/phone/index.js';
import { useRegistry } from '../../lib/state/registry.js';
import {
  programmaticTextFocusAllowed,
  reassertActivePaneFocus,
  usePaneFocusTarget,
} from '../../lib/workspace/activation.js';
import type { TerminalPresentationController } from '../../lib/workspace/terminal-presentation/controller.js';
import { TerminalRevealSlot } from './terminal-reveal/index.js';
import { TerminalTouchControls, type TerminalTouchTarget } from './touch/TerminalTouchControls.js';

/** A phone's keyboard slides in over a few frames; the process is resized once it has. */
const TOUCH_RESIZE_SETTLE_MS = 150;

/** React-owned destination slot for a cache-owned stable terminal host. */
export function PaneTerminal({
  surfaceId,
  paneId,
  focused,
  unattended = false,
  touch,
  presentation,
}: {
  readonly surfaceId: number;
  readonly paneId: number;
  readonly focused: boolean;
  /**
   * The terminal appeared by itself (an automatic rejoin). It takes focus only if nothing else has
   * it, which is the case when the terminal it replaces had it.
   */
  readonly unattended?: boolean | undefined;
  /** Set on a phone: the terminal is operated by touch, through panels floating over it. */
  readonly touch?: TerminalTouchTarget | undefined;
  readonly presentation: TerminalPresentationController;
}) {
  const byTouch = touch !== undefined;
  const [reserve, setReserve] = useState(FLOATING_PANELS_RESERVE_PX);
  const destinationRef = useRef<HTMLDivElement | null>(null);
  const registry = useRegistry();
  const focusTerminal = useCallback(() => {
    if (programmaticTextFocusAllowed(registry)) presentation.focus();
  }, [presentation, registry]);
  const snapshot = useSyncExternalStore(
    presentation.subscribe,
    presentation.getSnapshot,
    presentation.getSnapshot,
  );

  usePaneFocusTarget({
    surfaceId,
    paneId,
    priority: 100,
    enabled: true,
    focus: focusTerminal,
  });

  useEffect(() => {
    const destination = destinationRef.current;
    if (!destination) return;
    return presentation.registerSlot(
      destination,
      byTouch ? { settleMs: TOUCH_RESIZE_SETTLE_MS } : undefined,
    );
  }, [presentation, byTouch]);

  useEffect(() => {
    if (focused && unattended && focusIsElsewhere()) return;
    presentation.setFocused(focused);
    if (focused) reassertActivePaneFocus(registry);
    // `unattended` is a fact about this mount, not a reason to run again.
  }, [focused, presentation, registry]);

  // While covered the host is `inert`, so every focus attempt made before the reveal (the effect
  // above, the activation frame's self-assert, the focus router's deferred call) lands nowhere and
  // keys go to whatever held focus before. Re-assert once the reveal has un-inerted the host;
  // `setFocused` keeps the overlay-ownership gate, so an open palette or drawer keeps focus; the
  // router's request covers a reveal during a pointer press, which it holds until the release.
  const revealed = snapshot.readiness.phase === 'revealed';
  useEffect(() => {
    if (!revealed || !focused || (unattended && focusIsElsewhere())) return;
    presentation.setFocused(true);
    reassertActivePaneFocus(registry);
  }, [revealed, focused, presentation, registry]);

  if (!touch) return <TerminalRevealSlot revealed={revealed} hostRef={destinationRef} />;
  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      <TerminalRevealSlot revealed={revealed} hostRef={destinationRef} reserveBottomPx={reserve} />
      <TerminalTouchControls
        presentation={presentation}
        target={touch}
        paneId={paneId}
        active={focused}
        live={revealed && snapshot.interactive}
        onReserve={setReserve}
      />
    </div>
  );
}

function focusIsElsewhere(): boolean {
  const active = document.activeElement;
  return active !== null && active !== document.body && !active.closest('.isagi-xterm');
}
