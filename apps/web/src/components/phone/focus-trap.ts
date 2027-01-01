import { useEffect, useId, useRef, type RefObject } from 'react';

import { isTextEntryElement } from '../../lib/shell/index.js';
import { useRegistry } from '../../lib/state/registry.js';
import { enterPhoneOverlay } from '../../lib/workspace/store.js';

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Module-level LIFO stack of currently open phone modal layers so nested layers route Escape to the topmost one. */
const openLayerStack: string[] = [];

function isTopPhoneLayer(layerId: string): boolean {
  return openLayerStack.length > 0 && openLayerStack[openLayerStack.length - 1] === layerId;
}

/**
 * Focus trap, focus restoration, Escape handling, and pane-focus blocking for
 * phone modal containers (`BottomSheet`, `SideDrawer`, `ActionSheet`).
 */
export function usePhoneModalLayer(input: {
  readonly open: boolean;
  readonly dismissible: boolean;
  readonly onClose: () => void;
  readonly containerRef: RefObject<HTMLElement | null>;
}): void {
  const registry = useRegistry();
  const layerId = useId();
  const onCloseRef = useRef(input.onClose);
  const dismissibleRef = useRef(input.dismissible);
  onCloseRef.current = input.onClose;
  dismissibleRef.current = input.dismissible;

  useEffect(() => {
    if (!input.open) return;

    const container = input.containerRef.current;
    const releaseOverlay = enterPhoneOverlay(registry);
    openLayerStack.push(layerId);

    const previouslyFocused =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    // Focus the container itself (non-text landmark) so keyboard/screen-reader
    // focus enters the sheet without ever opening the software keyboard.
    const focusFrame = requestAnimationFrame(() => {
      if (container && !container.contains(document.activeElement)) {
        container.focus({ preventScroll: true });
      }
    });

    const onKeyDown = (event: KeyboardEvent) => {
      if (!isTopPhoneLayer(layerId)) return;

      if (event.key === 'Escape') {
        if (!dismissibleRef.current) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }

      if (event.key === 'Tab') {
        if (!container) return;
        const focusables = Array.from(
          container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
        ).filter((el) => el.offsetParent !== null || el.getClientRects().length > 0);
        if (focusables.length === 0) {
          event.preventDefault();
          container.focus({ preventScroll: true });
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active = document.activeElement;
        if (event.shiftKey) {
          if (active === first || active === container || !container.contains(active)) {
            event.preventDefault();
            last.focus({ preventScroll: true });
          }
        } else if (active === last || !container.contains(active)) {
          event.preventDefault();
          first.focus({ preventScroll: true });
        }
      }
    };

    document.addEventListener('keydown', onKeyDown, true);

    return () => {
      cancelAnimationFrame(focusFrame);
      document.removeEventListener('keydown', onKeyDown, true);
      const index = openLayerStack.lastIndexOf(layerId);
      if (index >= 0) openLayerStack.splice(index, 1);
      releaseOverlay();

      // Whatever this layer opened on its way out (the palette's search box) has already taken
      // focus, and that is newer intent: restore only while focus is still in this layer or
      // nowhere. The target must be mounted and not a text field, so closing never pops the
      // software keyboard.
      const active = document.activeElement;
      const focusIsOurs =
        active === null || active === document.body || (container?.contains(active) ?? false);
      if (
        focusIsOurs &&
        previouslyFocused &&
        previouslyFocused.isConnected &&
        !isTextEntryElement(previouslyFocused)
      ) {
        previouslyFocused.focus({ preventScroll: true });
      }
    };
  }, [input.open, input.containerRef, layerId, registry]);
}
