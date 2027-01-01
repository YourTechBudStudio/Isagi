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
import { useCloseWatcher } from '../../lib/shell/index.js';
import { usePhoneModalLayer } from './focus-trap.js';

const DISMISS_DISTANCE_PX = 80;
const DISMISS_VELOCITY_PX_PER_MS = 0.55;
const DRAG_ENGAGE_PX = 10;

export interface SideDrawerProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly side: 'left' | 'right';
  readonly ariaLabel: string;
  readonly dismissible?: boolean | undefined;
  /** The drawer's width, as a utility class. */
  readonly widthClassName?: string | undefined;
  readonly className?: string | undefined;
  readonly children: ReactNode;
}

/**
 * Reusable phone side drawer (left or right). Slides in on the expo-out curve
 * with zero overshoot, traps and restores focus, blocks pane focus while open,
 * closes on scrim tap, horizontal drag toward its edge (without fighting
 * vertical scrolling), and Android back via `CloseWatcher`.
 */
export function SideDrawer({
  open,
  onClose,
  side,
  ariaLabel,
  dismissible = true,
  widthClassName = 'w-[min(86vw,340px)]',
  className = '',
  children,
}: SideDrawerProps) {
  const reducedMotion = useReducedMotion() ?? false;
  const drawerRef = useRef<HTMLElement | null>(null);
  const [dragOffsetX, setDragOffsetX] = useState(0);
  const [dragging, setDragging] = useState(false);

  const dragStateRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    startTime: number;
    engaged: boolean;
  } | null>(null);

  usePhoneModalLayer({ open, dismissible, onClose, containerRef: drawerRef });
  useCloseWatcher({ open, onClose, allowClose: dismissible });

  const resetDrag = useCallback(() => {
    dragStateRef.current = null;
    setDragging(false);
    setDragOffsetX(0);
  }, []);

  useEffect(() => {
    if (!open) resetDrag();
  }, [open, resetDrag]);

  const onPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    // React bubbles through portals: a press in a sheet opened from here is not a press on this.
    if (!event.currentTarget.contains(event.target as Node)) return;
    if (!dismissible || (event.pointerType === 'mouse' && event.button !== 0)) return;
    dragStateRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startTime: performance.now(),
      engaged: false,
    };
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    const drag = dragStateRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;

    const rawDx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    // Positive `towardEdge` means dragging toward dismissal.
    const towardEdge = side === 'left' ? -rawDx : rawDx;

    if (!drag.engaged) {
      if (Math.abs(dy) > DRAG_ENGAGE_PX && Math.abs(dy) >= Math.abs(rawDx)) {
        // Vertical scroll — release gesture tracking.
        dragStateRef.current = null;
        return;
      }
      if (towardEdge < DRAG_ENGAGE_PX) return;

      drag.engaged = true;
      setDragging(true);
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Synthetic pointer events may not support capture.
      }
    }

    if (drag.engaged) {
      const clamped = Math.max(0, towardEdge);
      setDragOffsetX(side === 'left' ? -clamped : clamped);
    }
  };

  const finishDrag = (event: ReactPointerEvent<HTMLElement>) => {
    const drag = dragStateRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const rawDx = event.clientX - drag.startX;
    const towardEdge = Math.max(0, side === 'left' ? -rawDx : rawDx);
    const elapsed = Math.max(1, performance.now() - drag.startTime);
    const velocity = towardEdge / elapsed;
    const wasEngaged = drag.engaged;
    resetDrag();

    if (
      wasEngaged &&
      (towardEdge >= DISMISS_DISTANCE_PX || velocity >= DISMISS_VELOCITY_PX_PER_MS)
    ) {
      onClose();
    }
  };

  if (typeof document === 'undefined') return null;

  const offscreenX = side === 'left' ? '-100%' : '100%';
  const transition = reducedMotion ? { duration: 0.01 } : surfaceTransition;

  return createPortal(
    <AnimatePresence>
      {open ? (
        <div
          data-phone-side-drawer={side}
          className={`fixed inset-0 z-50 flex [-webkit-app-region:no-drag] ${
            side === 'left' ? 'justify-start' : 'justify-end'
          }`}
        >
          <motion.div
            data-drawer-scrim
            aria-hidden
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: reducedMotion ? 0.01 : DURATION.ui, ease: EASE_EXPO }}
            onClick={() => {
              if (dismissible) onClose();
            }}
            className="absolute inset-0 bg-scrim/60 backdrop-blur-[2px]"
          />

          <motion.div
            initial={reducedMotion ? { opacity: 0 } : { x: offscreenX }}
            animate={reducedMotion ? { opacity: 1 } : { x: 0 }}
            exit={reducedMotion ? { opacity: 0 } : { x: offscreenX }}
            transition={transition}
            className={`relative z-10 flex h-full ${widthClassName}`}
          >
            <aside
              ref={drawerRef}
              role="dialog"
              aria-modal="true"
              aria-label={ariaLabel}
              tabIndex={-1}
              data-drawer-surface
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={finishDrag}
              onPointerCancel={resetDrag}
              style={{
                transform: dragOffsetX !== 0 ? `translate3d(${dragOffsetX}px, 0, 0)` : undefined,
                transition:
                  dragging || reducedMotion
                    ? 'none'
                    : `transform ${DURATION.ui}s cubic-bezier(${EASE_EXPO.join(',')})`,
              }}
              className={`flex h-full w-full touch-pan-y flex-col overflow-hidden bg-elevated/95 shadow-lift outline-none backdrop-blur-xl pt-safe pb-safe ${
                side === 'left'
                  ? 'border-r border-line/28 pl-safe'
                  : 'border-l border-line/28 pr-safe'
              } ${className}`}
            >
              <div className="flex min-h-0 flex-1 touch-pan-y flex-col overflow-y-auto overscroll-contain">
                {children}
              </div>
            </aside>
          </motion.div>
        </div>
      ) : null}
    </AnimatePresence>,
    document.body,
  );
}
