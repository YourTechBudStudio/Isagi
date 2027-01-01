import { createContext, useContext } from 'react';

import type { RailDragValue } from './rail-drag-context.js';

/**
 * The rail held in a drawer and worked by thumb: rows carry a visible actions button instead of a
 * right-click menu and hover controls, and reordering is off so it cannot fight scrolling.
 */
export interface RailTouch {
  /** The user picked something that takes them out of the rail: a surface, or an action. */
  readonly onLeave: () => void;
}

export const RailTouchContext = createContext<RailTouch | null>(null);

export function useRailTouch(): RailTouch | null {
  return useContext(RailTouchContext);
}

/** The drag seam with nothing behind it, for a rail that cannot be reordered. */
export const staticRailDrag: RailDragValue = {
  dragging: false,
  scrollRef: { current: null },
  sourceProps: () => ({}),
  pinnedProps: () => ({}),
  draggedClass: () => '',
  reflowStyle: () => undefined,
};
