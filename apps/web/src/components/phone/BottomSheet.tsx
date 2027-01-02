import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';

import { DURATION, EASE_EXPO, surfaceTransition } from '../../lib/motion.js';
import { useCloseWatcher, usePhoneViewport } from '../../lib/shell/index.js';
import { usePhoneModalLayer } from './focus-trap.js';

const DISMISS_DISTANCE_PX = 80;
const DISMISS_VELOCITY_PX_PER_MS = 0.55;
const DRAG_ENGAGE_PX = 8;

function hasScrolledVerticalAncestor(target: EventTarget | null, boundary: HTMLElement): boolean {
  let node = target instanceof HTMLElement ? target : null;
  while (node && node !== boundary) {
    const style = window.getComputedStyle(node);
    const scrollable = style.overflowY === 'auto' || style.overflowY === 'scroll';
    if (scrollable && node.scrollHeight > node.clientHeight && node.scrollTop > 0) {
      return true;
    }
    node = node.parentElement;
  }
  return false;
}

export interface BottomSheetProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly title?: string | undefined;
  /** Quiet context at the end of the title row. */
  readonly aside?: ReactNode;
  readonly ariaLabel?: string | undefined;
  /** When false, scrim tap, drag-to-close, Escape, and CloseWatcher are held back. */
  readonly dismissible?: boolean | undefined;
  readonly className?: string | undefined;
  readonly children: ReactNode;
}

/**
 * Reusable phone bottom sheet. Slides up from the bottom on the expo-out curve
 * with zero overshoot, traps and restores focus, blocks pane focus while open,
 * closes on scrim tap, drag-down from the handle or scrolled-to-top body
 * (without fighting inner scroll), and Android back via `CloseWatcher`. It stands
 * on the keyboard rather than behind it, so a sheet may hold a text field.
 */
export function BottomSheet({
  open,
  onClose,
  title,
  aside,
  ariaLabel,
  dismissible = true,
  className = '',
  children,
}: BottomSheetProps) {
  const reducedMotion = useReducedMotion() ?? false;
  const viewport = usePhoneViewport();
  const visibleHeight = viewport.height === null ? '100dvh' : `${viewport.height}px`;
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const [dragOffsetY, setDragOffsetY] = useState(0);
  const [dragging, setDragging] = useState(false);

  const onCloseRef = useRef(onClose);
  const dismissibleRef = useRef(dismissible);
  onCloseRef.current = onClose;
  dismissibleRef.current = dismissible;

  const pointerDragRef = useRef<{
    pointerId: number;
    startY: number;
    startX: number;
    startTime: number;
    engaged: boolean;
  } | null>(null);

  usePhoneModalLayer({ open, dismissible, onClose, containerRef: sheetRef });
  useCloseWatcher({ open, onClose, allowClose: dismissible });

  const resetDrag = useCallback(() => {
    pointerDragRef.current = null;
    setDragging(false);
    setDragOffsetY(0);
  }, []);

  useEffect(() => {
    if (!open) resetDrag();
  }, [open, resetDrag]);

  // Native touch listeners handle downward drag-to-close from the scrollable body
  // when at scroll top without triggering Chromium's native-pan `pointercancel`.
  useEffect(() => {
    if (!open) return;
    const sheet = sheetRef.current;
    if (!sheet) return;

    let touchDrag: {
      identifier: number;
      startY: number;
      startX: number;
      startTime: number;
      engaged: boolean;
      target: EventTarget | null;
    } | null = null;

    const findTouch = (list: TouchList, id: number): Touch | null => {
      for (let i = 0; i < list.length; i += 1) {
        const item = list.item(i);
        if (item && item.identifier === id) return item;
      }
      return null;
    };

    const onTouchStart = (event: TouchEvent) => {
      if (!dismissibleRef.current || event.touches.length !== 1) return;
      // Handle drags are already covered by pointer events with `touch-none`.
      if (event.target instanceof Element && event.target.closest('[data-sheet-handle]') !== null) {
        return;
      }
      if (hasScrolledVerticalAncestor(event.target, sheet)) return;
      const touch = event.touches.item(0);
      if (!touch) return;
      touchDrag = {
        identifier: touch.identifier,
        startY: touch.clientY,
        startX: touch.clientX,
        startTime: performance.now(),
        engaged: false,
        target: event.target,
      };
    };

    const onTouchMove = (event: TouchEvent) => {
      if (!touchDrag) return;
      const touch = findTouch(event.touches, touchDrag.identifier);
      if (!touch) return;

      const dy = touch.clientY - touchDrag.startY;
      const dx = touch.clientX - touchDrag.startX;

      if (!touchDrag.engaged) {
        if (dy < -DRAG_ENGAGE_PX) {
          // Scrolling down into content — yield to native scroll.
          touchDrag = null;
          return;
        }
        if (Math.abs(dx) > DRAG_ENGAGE_PX && Math.abs(dx) > Math.abs(dy)) {
          touchDrag = null;
          return;
        }
        if (dy < DRAG_ENGAGE_PX) return;
        if (hasScrolledVerticalAncestor(touchDrag.target, sheet)) {
          touchDrag = null;
          return;
        }
        touchDrag.engaged = true;
        setDragging(true);
      }

      if (touchDrag.engaged) {
        if (event.cancelable) event.preventDefault();
        setDragOffsetY(Math.max(0, dy));
      }
    };

    const onTouchEnd = (event: TouchEvent) => {
      if (!touchDrag) return;
      const touch = findTouch(event.changedTouches, touchDrag.identifier);
      const dy = touch ? Math.max(0, touch.clientY - touchDrag.startY) : 0;
      const elapsed = Math.max(1, performance.now() - touchDrag.startTime);
      const velocity = dy / elapsed;
      const wasEngaged = touchDrag.engaged;
      touchDrag = null;
      setDragging(false);
      setDragOffsetY(0);

      if (wasEngaged && (dy >= DISMISS_DISTANCE_PX || velocity >= DISMISS_VELOCITY_PX_PER_MS)) {
        onCloseRef.current();
      }
    };

    const onTouchCancel = () => {
      if (!touchDrag) return;
      touchDrag = null;
      setDragging(false);
      setDragOffsetY(0);
    };

    sheet.addEventListener('touchstart', onTouchStart, { passive: true });
    sheet.addEventListener('touchmove', onTouchMove, { passive: false });
    sheet.addEventListener('touchend', onTouchEnd, { passive: true });
    sheet.addEventListener('touchcancel', onTouchCancel, { passive: true });
    return () => {
      sheet.removeEventListener('touchstart', onTouchStart);
      sheet.removeEventListener('touchmove', onTouchMove);
      sheet.removeEventListener('touchend', onTouchEnd);
      sheet.removeEventListener('touchcancel', onTouchCancel);
    };
  }, [open]);

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    // React bubbles through portals: a press in a sheet opened from here is not a press on this.
    if (!event.currentTarget.contains(event.target as Node)) return;
    if (!dismissible || (event.pointerType === 'mouse' && event.button !== 0)) return;
    const sheet = sheetRef.current;
    if (!sheet) return;
    const fromHandle =
      event.target instanceof Element && event.target.closest('[data-sheet-handle]') !== null;
    // Touch drags inside the body are handled by the native touch listeners above.
    if (event.pointerType === 'touch' && !fromHandle) return;
    if (!fromHandle && hasScrolledVerticalAncestor(event.target, sheet)) return;

    pointerDragRef.current = {
      pointerId: event.pointerId,
      startY: event.clientY,
      startX: event.clientX,
      startTime: performance.now(),
      engaged: false,
    };
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = pointerDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;

    const dy = event.clientY - drag.startY;
    const dx = event.clientX - drag.startX;

    if (!drag.engaged) {
      if (dy < -DRAG_ENGAGE_PX) {
        pointerDragRef.current = null;
        return;
      }
      if (Math.abs(dx) > DRAG_ENGAGE_PX && Math.abs(dx) > Math.abs(dy)) {
        pointerDragRef.current = null;
        return;
      }
      if (dy < DRAG_ENGAGE_PX) return;

      drag.engaged = true;
      setDragging(true);
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Synthetic pointer events may not support capture.
      }
    }

    if (drag.engaged) {
      setDragOffsetY(Math.max(0, dy));
    }
  };

  const finishDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = pointerDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dy = Math.max(0, event.clientY - drag.startY);
    const elapsed = Math.max(1, performance.now() - drag.startTime);
    const velocity = dy / elapsed;
    const wasEngaged = drag.engaged;
    resetDrag();

    if (wasEngaged && (dy >= DISMISS_DISTANCE_PX || velocity >= DISMISS_VELOCITY_PX_PER_MS)) {
      onClose();
    }
  };

  if (typeof document === 'undefined') return null;

  const transition = reducedMotion ? { duration: 0.01 } : surfaceTransition;

  return createPortal(
    <AnimatePresence>
      {open ? (
        <div
          data-phone-bottom-sheet
          style={{ top: viewport.offsetTop, height: visibleHeight }}
          className="fixed inset-x-0 z-50 flex flex-col justify-end [-webkit-app-region:no-drag]"
        >
          <motion.div
            data-sheet-scrim
            aria-hidden
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: reducedMotion ? 0.01 : DURATION.ui, ease: EASE_EXPO }}
            onClick={() => {
              if (dismissible) onClose();
            }}
            className="fixed inset-0 bg-scrim/60 backdrop-blur-[2px]"
          />

          <motion.div
            initial={reducedMotion ? { opacity: 0 } : { y: '100%' }}
            animate={reducedMotion ? { opacity: 1 } : { y: 0 }}
            exit={reducedMotion ? { opacity: 0 } : { y: '100%' }}
            transition={transition}
            className="relative z-10 w-full"
          >
            <div
              ref={sheetRef}
              role="dialog"
              aria-modal="true"
              aria-label={ariaLabel ?? title}
              tabIndex={-1}
              data-sheet-surface
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={finishDrag}
              onPointerCancel={resetDrag}
              style={{
                maxHeight: viewport.keyboardOpen
                  ? `calc(${visibleHeight} - var(--safe-top))`
                  : `calc(${visibleHeight} * 0.85)`,
                transform: dragOffsetY > 0 ? `translate3d(0, ${dragOffsetY}px, 0)` : undefined,
                transition:
                  dragging || reducedMotion
                    ? 'none'
                    : `transform ${DURATION.ui}s cubic-bezier(${EASE_EXPO.join(',')})`,
              }}
              className={`flex w-full flex-col overflow-hidden rounded-t-lg border-t border-line/28 bg-elevated/95 shadow-lift outline-none backdrop-blur-xl px-safe ${
                viewport.keyboardOpen ? '' : 'pb-safe'
              } ${className}`}
            >
              <div
                data-sheet-handle
                className="flex flex-none touch-none items-center justify-center pt-2.5 pb-2"
              >
                <span aria-hidden className="h-1 w-9 rounded-full bg-line/45" />
              </div>

              {title ? (
                <div
                  data-sheet-handle
                  className="flex flex-none touch-none items-baseline gap-3 border-b border-line/14 px-4 pb-2.5"
                >
                  <h2 className="font-display text-[16px] font-semibold text-fg min-w-0 truncate">
                    {title}
                  </h2>
                  {aside ? (
                    <span className="ml-auto min-w-0 truncate font-mono text-[10.5px] text-fg-subtle">
                      {aside}
                    </span>
                  ) : null}
                </div>
              ) : null}

              <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">{children}</div>
            </div>
          </motion.div>
        </div>
      ) : null}
    </AnimatePresence>,
    document.body,
  );
}
