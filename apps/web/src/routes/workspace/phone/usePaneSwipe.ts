import { useReducedMotion } from 'motion/react';
import { useRef, type PointerEvent, type RefObject } from 'react';

import { DURATION, EASE_EXPO } from '../../../lib/motion.js';
import { PANE_SWIPE_OFFSET_VAR } from '../../../lib/workspace/surface-geometry.js';
import { paneSwipeOffset, resolvePaneSwipe, SWIPE_ENGAGE_PX } from './pane-swipe.js';

/**
 * Pointer handling for paging panes from the title.
 *
 * While the finger moves, the offset is written straight onto the pane slots and the name, so no
 * React renders and nothing about the active pane changes; releasing decides once. A cancelled or
 * short drag puts the same elements back.
 */
export function usePaneSwipe(input: {
  readonly index: number;
  readonly count: number;
  readonly panesRef: RefObject<HTMLElement | null>;
  readonly nameRef: RefObject<HTMLElement | null>;
  readonly onPane: (index: number) => void;
  readonly onSidebar: () => void;
}) {
  const reducedMotion = useReducedMotion() ?? false;
  const drag = useRef<{
    readonly pointerId: number;
    readonly startX: number;
    readonly startTime: number;
    engaged: boolean;
  } | null>(null);
  /** A drag ends in a click on whatever it started on; that one is not a tap. */
  const suppressClick = useRef(false);

  const place = (offset: number | null) => {
    const panes = input.panesRef.current;
    const moving = [
      ...(panes?.querySelectorAll<HTMLElement>('[data-pane-slot]') ?? []),
      ...(input.nameRef.current ? [input.nameRef.current] : []),
    ];
    for (const element of moving) {
      if (offset === null) element.style.removeProperty(PANE_SWIPE_OFFSET_VAR);
      else element.style.setProperty(PANE_SWIPE_OFFSET_VAR, `${offset}px`);
    }
    for (const element of [panes, input.nameRef.current]) {
      element?.toggleAttribute('data-pane-swiping', offset !== null);
    }
  };

  const finish = (event: PointerEvent<HTMLElement>, cancelled: boolean) => {
    const current = drag.current;
    if (!current || current.pointerId !== event.pointerId) return;
    drag.current = null;
    if (!current.engaged) return;
    // The drag's click, if there is one, comes before the next task. A touch drag has none, and the
    // flag must not wait for it and swallow a later press of Enter.
    setTimeout(() => {
      suppressClick.current = false;
    });
    place(null);
    if (cancelled) return;
    const dx = event.clientX - current.startX;
    const result = resolvePaneSwipe({
      dx,
      elapsedMs: performance.now() - current.startTime,
      index: input.index,
      count: input.count,
    });
    if (result.kind === 'sidebar') input.onSidebar();
    if (result.kind !== 'pane') return;
    input.onPane(result.index);
    if (!reducedMotion) {
      // The arriving name comes from the side its pane does.
      input.nameRef.current?.animate(
        [
          { transform: `translateX(${dx < 0 ? 24 : -24}px)`, opacity: 0 },
          { transform: 'none', opacity: 1 },
        ],
        { duration: DURATION.surface * 1000, easing: `cubic-bezier(${EASE_EXPO.join(',')})` },
      );
    }
  };

  return {
    onPointerDown: (event: PointerEvent<HTMLElement>) => {
      suppressClick.current = false;
      if (drag.current || (event.pointerType === 'mouse' && event.button !== 0)) return;
      drag.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startTime: performance.now(),
        engaged: false,
      };
    },
    onPointerMove: (event: PointerEvent<HTMLElement>) => {
      const current = drag.current;
      if (!current || current.pointerId !== event.pointerId) return;
      const dx = event.clientX - current.startX;
      if (!current.engaged) {
        if (Math.abs(dx) < SWIPE_ENGAGE_PX) return;
        current.engaged = true;
        suppressClick.current = true;
        event.currentTarget.setPointerCapture(event.pointerId);
      }
      place(paneSwipeOffset(dx, input));
    },
    onPointerUp: (event: PointerEvent<HTMLElement>) => finish(event, false),
    onPointerCancel: (event: PointerEvent<HTMLElement>) => finish(event, true),
    onClickCapture: (event: { preventDefault: () => void; stopPropagation: () => void }) => {
      if (!suppressClick.current) return;
      suppressClick.current = false;
      event.preventDefault();
      event.stopPropagation();
    },
  };
}
