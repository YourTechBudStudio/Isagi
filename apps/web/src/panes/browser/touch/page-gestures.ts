/**
 * Fingers on a page that is only a picture: one drags, two pinch, and a tap is a click. This turns
 * touches into those, and knows nothing of what they do. A mouse is left to the page's own handlers.
 */
import type { Point } from '../../../lib/browser/touch-view.js';
import { glide, GLIDE_MS, releaseVelocity, type DragSample } from '../../../lib/touch/glide.js';

const DRAG_SLOP_PX = 8;
/** A longer press is not a tap. It does nothing, because nothing was promised. */
const LONGEST_TAP_MS = 500;
const DOUBLE_TAP_MS = 280;
const DOUBLE_TAP_SLOP_PX = 30;
const MAX_SAMPLES = 32;

export type DragAxis = 'x' | 'y';

/** Points are in the surface's own pixels. */
export interface PageGestureHandlers {
  /** Whether two fingers and a double-tap mean anything. Without them, a tap need not wait. */
  readonly zoomable: () => boolean;
  /** Returns what the tap does, decided now and run once it cannot become a double-tap. */
  readonly tap: (at: Point) => () => void;
  readonly doubleTap: (at: Point) => void;
  /** A finger starts to move: everything it does until it lifts belongs to this spot. */
  readonly dragStart: (at: Point) => void;
  /** `axis` is the way the drag set off. Also called for each frame of the glide after it. */
  readonly drag: (by: Point, axis: DragAxis) => void;
  readonly pinch: (change: {
    readonly ratio: number;
    readonly at: Point;
    readonly by: Point;
  }) => void;
  /** A finger came down: whatever is moving stops. Returns whether anything was. */
  readonly interrupt: () => boolean;
}

export interface PageGestures {
  readonly stop: () => void;
  readonly dispose: () => void;
}

type Gesture =
  | {
      readonly kind: 'pending';
      readonly at: Point;
      readonly since: number;
      readonly stopped: boolean;
    }
  | {
      readonly kind: 'drag';
      last: Point;
      readonly axis: DragAxis;
      readonly samples: { readonly x: DragSample[]; readonly y: DragSample[] };
    }
  | { readonly kind: 'pinch'; first: Point; second: Point }
  | { readonly kind: 'ignored' };

export const prefersReducedMotion = () =>
  window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

const middle = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

export function installPageGestures(
  surface: HTMLElement,
  handlers: PageGestureHandlers,
): PageGestures {
  let gesture: Gesture | null = null;
  let glideFrame: number | null = null;
  let waiting: {
    readonly at: Point;
    readonly run: () => void;
    readonly timer: ReturnType<typeof setTimeout>;
  } | null = null;

  const pointOf = (touch: Touch): Point => {
    const rect = surface.getBoundingClientRect();
    return { x: touch.clientX - rect.left, y: touch.clientY - rect.top };
  };
  const stopGlide = () => {
    if (glideFrame === null) return false;
    cancelAnimationFrame(glideFrame);
    glideFrame = null;
    return true;
  };
  const dropWaitingTap = () => {
    if (waiting) clearTimeout(waiting.timer);
    waiting = null;
  };
  const runWaitingTap = () => {
    const tap = waiting;
    dropWaitingTap();
    tap?.run();
  };

  const startGlide = (initial: Point, axis: DragAxis) => {
    let velocity = initial;
    let previous = performance.now();
    const frame = (now: number) => {
      const elapsed = Math.min(64, Math.max(0, now - previous));
      previous = now;
      const x = glide(velocity.x, elapsed, GLIDE_MS);
      const y = glide(velocity.y, elapsed, GLIDE_MS);
      velocity = { x: x.velocity, y: y.velocity };
      glideFrame = velocity.x === 0 && velocity.y === 0 ? null : requestAnimationFrame(frame);
      handlers.drag({ x: -x.pixels, y: -y.pixels }, axis);
    };
    glideFrame = requestAnimationFrame(frame);
  };

  const startDrag = (from: Point, axis: DragAxis, at: number): Gesture => ({
    kind: 'drag',
    last: from,
    axis,
    samples: { x: [{ y: from.x, at }], y: [{ y: from.y, at }] },
  });

  const onStart = (event: TouchEvent) => {
    const moving = handlers.interrupt();
    const stopped = stopGlide() || moving;
    const [first, second] = [event.touches[0], event.touches[1]];
    if (!first) return;
    if (!second) {
      gesture = { kind: 'pending', at: pointOf(first), since: event.timeStamp, stopped };
      return;
    }
    runWaitingTap();
    gesture =
      event.touches.length === 2 && handlers.zoomable()
        ? { kind: 'pinch', first: pointOf(first), second: pointOf(second) }
        : { kind: 'ignored' };
  };

  const onMove = (event: TouchEvent) => {
    // Nothing else may act on these fingers: not the phone's own zoom, not pull-to-refresh.
    if (event.cancelable) event.preventDefault();
    const touch = event.touches[0];
    if (!touch || gesture === null) return;
    const point = pointOf(touch);
    if (gesture.kind === 'pending') {
      if (distance(point, gesture.at) < DRAG_SLOP_PX) return;
      runWaitingTap();
      const { at } = gesture;
      handlers.dragStart(at);
      gesture = startDrag(
        at,
        Math.abs(point.y - at.y) >= Math.abs(point.x - at.x) ? 'y' : 'x',
        event.timeStamp,
      );
    }
    if (gesture.kind === 'drag') {
      const { last, samples, axis } = gesture;
      gesture.last = point;
      samples.x.push({ y: point.x, at: event.timeStamp });
      samples.y.push({ y: point.y, at: event.timeStamp });
      if (samples.x.length > MAX_SAMPLES) {
        samples.x.shift();
        samples.y.shift();
      }
      handlers.drag({ x: point.x - last.x, y: point.y - last.y }, axis);
      return;
    }
    const other = event.touches[1];
    if (gesture.kind !== 'pinch' || !other) return;
    const second = pointOf(other);
    const was = middle(gesture.first, gesture.second);
    const now = middle(point, second);
    handlers.pinch({
      ratio: distance(point, second) / Math.max(1, distance(gesture.first, gesture.second)),
      at: was,
      by: { x: now.x - was.x, y: now.y - was.y },
    });
    gesture.first = point;
    gesture.second = second;
  };

  const onTap = (at: Point) => {
    const first = waiting;
    if (first && distance(first.at, at) <= DOUBLE_TAP_SLOP_PX) {
      dropWaitingTap();
      handlers.doubleTap(at);
      return;
    }
    runWaitingTap();
    const run = handlers.tap(at);
    if (!handlers.zoomable()) {
      run();
      return;
    }
    waiting = { at, run, timer: setTimeout(runWaitingTap, DOUBLE_TAP_MS) };
  };

  const onEnd = (event: TouchEvent) => {
    // No mouse events follow: one would take focus from the field that holds the keyboard open.
    if (event.cancelable) event.preventDefault();
    const ended = gesture;
    const left = event.touches[0];
    if (left) {
      // A finger that stays after a pinch goes on moving the view.
      const from = pointOf(left);
      if (ended?.kind === 'pinch' && event.touches.length === 1) {
        handlers.dragStart(from);
        gesture = startDrag(from, 'y', event.timeStamp);
      } else gesture = { kind: 'ignored' };
      return;
    }
    gesture = null;
    if (ended?.kind === 'pending') {
      if (!ended.stopped && event.timeStamp - ended.since <= LONGEST_TAP_MS) onTap(ended.at);
    } else if (ended?.kind === 'drag' && !prefersReducedMotion()) {
      const velocity = {
        x: releaseVelocity(ended.samples.x, event.timeStamp),
        y: releaseVelocity(ended.samples.y, event.timeStamp),
      };
      if (velocity.x !== 0 || velocity.y !== 0) startGlide(velocity, ended.axis);
    }
  };

  const stop = () => {
    stopGlide();
    dropWaitingTap();
    gesture = null;
  };
  const prevent = (event: Event) => event.preventDefault();

  const options = { passive: false } as const;
  surface.addEventListener('touchstart', onStart, options);
  surface.addEventListener('touchmove', onMove, options);
  surface.addEventListener('touchend', onEnd, options);
  surface.addEventListener('touchcancel', stop);
  surface.addEventListener('contextmenu', prevent);
  // Safari's own pinch, which `touch-action` does not always stop.
  surface.addEventListener('gesturestart', prevent, options);

  return {
    stop,
    dispose: () => {
      stop();
      surface.removeEventListener('touchstart', onStart);
      surface.removeEventListener('touchmove', onMove);
      surface.removeEventListener('touchend', onEnd);
      surface.removeEventListener('touchcancel', stop);
      surface.removeEventListener('contextmenu', prevent);
      surface.removeEventListener('gesturestart', prevent);
    },
  };
}
