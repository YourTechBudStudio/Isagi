/**
 * What a horizontal drag on the phone's title means, kept apart from the pointer handling.
 *
 * The title pages through the surface's panes in reading order. Dragging right on the first pane
 * reaches the sidebar, which sits to the left of everything; dragging left past the last pane only
 * resists.
 */
const COMPLETE_DISTANCE_PX = 70;
const FLICK_VELOCITY_PX_PER_MS = 0.35;
const FLICK_DISTANCE_PX = 24;
const RESISTANCE = 4;

/** How far a finger moves before the press stops being a tap. */
export const SWIPE_ENGAGE_PX = 8;

export type PaneSwipeResult =
  | { readonly kind: 'stay' }
  | { readonly kind: 'sidebar' }
  | { readonly kind: 'pane'; readonly index: number };

interface PanePosition {
  readonly index: number;
  readonly count: number;
}

function hasNeighbour(dx: number, { index, count }: PanePosition): boolean {
  return dx < 0 ? index < count - 1 : index > 0;
}

/** How far the panes follow a finger that has moved `dx`: all the way, or grudgingly at an end. */
export function paneSwipeOffset(dx: number, position: PanePosition): number {
  return hasNeighbour(dx, position) ? dx : dx / RESISTANCE;
}

export function resolvePaneSwipe(
  input: PanePosition & { readonly dx: number; readonly elapsedMs: number },
): PaneSwipeResult {
  const distance = Math.abs(input.dx);
  const velocity = distance / Math.max(1, input.elapsedMs);
  const completed =
    distance > COMPLETE_DISTANCE_PX ||
    (velocity > FLICK_VELOCITY_PX_PER_MS && distance > FLICK_DISTANCE_PX);
  if (!completed) return { kind: 'stay' };
  if (hasNeighbour(input.dx, input)) {
    return { kind: 'pane', index: input.index + (input.dx < 0 ? 1 : -1) };
  }
  return input.dx > 0 ? { kind: 'sidebar' } : { kind: 'stay' };
}
