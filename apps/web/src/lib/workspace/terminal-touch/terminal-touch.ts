/**
 * Fingers on a terminal. xterm handles wheels and mice; this adds what a touch screen needs and
 * nothing else: a vertical drag scrolls and glides, a long-press selects, and a tap is left to the
 * browser, whose mouse events xterm already turns into focus (and, for a program that tracks the
 * mouse, into a click).
 */
import type { Terminal } from '@xterm/xterm';

import { glide, GLIDE_MS, releaseVelocity, type DragSample } from '../../touch/glide.js';
import { createRowAccumulator, PROGRAM_GLIDE_MS } from './scroll-motion.js';
import { selectArguments, spanning, wordAt, type Cell, type CellRange } from './selection.js';

const DRAG_SLOP_PX = 8;
const LONG_PRESS_MS = 450;
/** One frame never asks a program for more steps than this, however hard the flick. */
const MAX_PROGRAM_ROWS_PER_FRAME = 6;

export interface TerminalTouch {
  /** Ends a glide or a gesture in progress; the next touch starts afresh. */
  readonly stop: () => void;
  readonly dispose: () => void;
}

export function installTerminalTouch(input: {
  readonly host: HTMLElement;
  readonly terminal: Terminal;
  /**
   * Set where text can be selected: called with the selection's top as it moves with the output, and
   * with `null` while it is out of view or once it is gone.
   */
  readonly onSelection?: ((anchor: { readonly y: number } | null) => void) | undefined;
  /** A tap that may bring the keyboard up, before xterm focuses itself. */
  readonly onTap?: (() => void) | undefined;
}): TerminalTouch {
  const { host, terminal } = input;
  type Gesture =
    | {
        readonly kind: 'pending';
        readonly x: number;
        readonly y: number;
        readonly stopped: boolean;
      }
    | { readonly kind: 'scroll'; lastY: number; readonly samples: DragSample[] }
    | { readonly kind: 'select'; readonly anchor: CellRange }
    | { readonly kind: 'ignored' };
  let gesture: Gesture | null = null;
  let longPress: ReturnType<typeof setTimeout> | null = null;
  let glideFrame: number | null = null;
  let rows = createRowAccumulator();
  let lastPoint = { x: 0, y: 0 };

  const cancelLongPress = () => {
    if (longPress !== null) clearTimeout(longPress);
    longPress = null;
  };
  const stopGlide = (): boolean => {
    if (glideFrame === null) return false;
    cancelAnimationFrame(glideFrame);
    glideFrame = null;
    return true;
  };
  const screen = () => terminal.element?.querySelector<HTMLElement>('.xterm-screen') ?? null;
  const rowHeight = () => (screen()?.clientHeight ?? 0) / Math.max(1, terminal.rows);

  /** Programs that own the screen or the mouse scroll themselves, as they do for a wheel. */
  const programScrolls = () =>
    terminal.buffer.active.type === 'alternate' || terminal.modes.mouseTrackingMode !== 'none';

  /** Returns whether there is anything left to scroll that way, as far as this can tell. */
  const scrollBy = (pixels: number, limit = Number.POSITIVE_INFINITY): boolean => {
    const wanted = rows.add(pixels, rowHeight());
    if (wanted === 0) return true;
    if (!programScrolls()) {
      // Asked first: xterm moves its viewport a moment after the call.
      const { viewportY, baseY } = terminal.buffer.active;
      if (wanted < 0 ? viewportY === 0 : viewportY >= baseY) return false;
      terminal.scrollLines(wanted);
      return true;
    }
    const target = screen();
    const count = Math.min(Math.abs(wanted), limit);
    for (let step = 0; step < count; step += 1) {
      // One line-sized wheel event per row: xterm turns each into one arrow or one wheel report.
      target?.dispatchEvent(
        new WheelEvent('wheel', {
          deltaMode: WheelEvent.DOM_DELTA_LINE,
          deltaY: Math.sign(wanted),
          clientX: lastPoint.x,
          clientY: lastPoint.y,
          bubbles: true,
          cancelable: true,
        }),
      );
    }
    return true;
  };

  const startGlide = (initial: number) => {
    let velocity = initial;
    let previous = performance.now();
    const frame = (now: number) => {
      const step = glide(
        velocity,
        Math.min(64, Math.max(0, now - previous)),
        programScrolls() ? PROGRAM_GLIDE_MS : GLIDE_MS,
      );
      previous = now;
      velocity = step.velocity;
      // A glide that hit the end is over, so the next tap is a tap and not a stop.
      const moving = scrollBy(step.pixels, MAX_PROGRAM_ROWS_PER_FRAME);
      glideFrame = velocity === 0 || !moving ? null : requestAnimationFrame(frame);
    };
    glideFrame = requestAnimationFrame(frame);
  };

  const cellAt = (x: number, y: number): Cell | null => {
    const rect = screen()?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return null;
    const clamp = (value: number, count: number) => Math.max(0, Math.min(count - 1, value));
    return {
      column: clamp(Math.floor(((x - rect.left) / rect.width) * terminal.cols), terminal.cols),
      row:
        terminal.buffer.active.viewportY +
        clamp(Math.floor(((y - rect.top) / rect.height) * terminal.rows), terminal.rows),
    };
  };
  const wordRange = (cell: Cell): CellRange => {
    const line = terminal.buffer.active.getLine(cell.row);
    const cells = Array.from({ length: terminal.cols }, (_, column) => {
      const found = line?.getCell(column);
      // A never-written cell is a gap; only the tail of a wide character has no width.
      return found?.getWidth() === 0 ? '' : found?.getChars() || ' ';
    });
    const word = wordAt(cells, cell.column);
    return {
      start: { row: cell.row, column: word.start },
      end: { row: cell.row, column: word.end },
    };
  };
  const select = (range: CellRange) => {
    const args = selectArguments(range, terminal.cols);
    terminal.select(args.column, args.row, args.length);
  };
  const showSelection = () => {
    const range = terminal.getSelectionPosition();
    if (!range) return;
    const top = range.start.y - terminal.buffer.active.viewportY;
    const bottom = range.end.y - terminal.buffer.active.viewportY;
    const visible = bottom >= 0 && top < terminal.rows;
    input.onSelection?.(visible ? { y: Math.max(0, top) * rowHeight() } : null);
  };

  const onStart = (event: TouchEvent) => {
    const touch = event.touches[0];
    const stopped = stopGlide();
    cancelLongPress();
    if (!touch || event.touches.length > 1) {
      gesture = { kind: 'ignored' };
      return;
    }
    rows = createRowAccumulator();
    lastPoint = { x: touch.clientX, y: touch.clientY };
    gesture = { kind: 'pending', ...lastPoint, stopped };
    if (!input.onSelection) return;
    longPress = setTimeout(() => {
      longPress = null;
      if (gesture?.kind !== 'pending') return;
      const cell = cellAt(gesture.x, gesture.y);
      if (!cell) return;
      const anchor = wordRange(cell);
      gesture = { kind: 'select', anchor };
      select(anchor);
      navigator.vibrate?.(10);
    }, LONG_PRESS_MS);
  };

  const onMove = (event: TouchEvent) => {
    const touch = event.touches[0];
    if (!touch || gesture === null) return;
    // Nothing else may act on this finger: not the page, not pull-to-refresh.
    if (event.cancelable) event.preventDefault();
    if (gesture.kind === 'pending') {
      const dx = touch.clientX - gesture.x;
      const dy = touch.clientY - gesture.y;
      if (Math.hypot(dx, dy) < DRAG_SLOP_PX) return;
      cancelLongPress();
      gesture =
        Math.abs(dy) >= Math.abs(dx)
          ? { kind: 'scroll', lastY: gesture.y, samples: [{ y: gesture.y, at: event.timeStamp }] }
          : { kind: 'ignored' };
    }
    if (gesture.kind === 'scroll') {
      lastPoint = { x: touch.clientX, y: touch.clientY };
      const pixels = gesture.lastY - touch.clientY;
      gesture.lastY = touch.clientY;
      gesture.samples.push({ y: touch.clientY, at: event.timeStamp });
      if (gesture.samples.length > 32) gesture.samples.shift();
      scrollBy(pixels);
    } else if (gesture.kind === 'select') {
      const cell = cellAt(touch.clientX, touch.clientY);
      if (cell) select(spanning(gesture.anchor, wordRange(cell)));
    }
  };

  const onEnd = (event: TouchEvent) => {
    cancelLongPress();
    const ended = gesture;
    if (event.touches.length > 0) {
      gesture = { kind: 'ignored' };
      return;
    }
    gesture = null;
    if (ended === null) return;
    if (ended.kind === 'pending') {
      const dismisses = input.onSelection !== undefined && terminal.hasSelection();
      if (!ended.stopped && !dismisses) {
        // A plain tap: the browser's own mouse events follow, and xterm takes focus from them.
        input.onTap?.();
        return;
      }
      if (dismisses) terminal.clearSelection();
    } else if (ended.kind === 'scroll') {
      const velocity = releaseVelocity(ended.samples, event.timeStamp);
      if (velocity !== 0) startGlide(velocity);
    } else if (ended.kind === 'select') {
      showSelection();
    }
    // No mouse events after a gesture: a drag must never focus the terminal or click in it.
    if (event.cancelable) event.preventDefault();
  };

  const onCancel = () => {
    const selected = gesture?.kind === 'select';
    stop();
    if (selected) showSelection();
  };
  const stop = () => {
    stopGlide();
    cancelLongPress();
    gesture = null;
  };
  // A long-press raises this on Android. xterm's handler for it moves its hidden text field under the
  // finger and selects it, which can raise the keyboard.
  const onContextMenu = (event: Event) => {
    event.preventDefault();
    event.stopPropagation();
  };

  const options = { capture: true, passive: false } as const;
  host.addEventListener('touchstart', onStart, options);
  host.addEventListener('touchmove', onMove, options);
  host.addEventListener('touchend', onEnd, options);
  host.addEventListener('touchcancel', onCancel, options);
  host.addEventListener('contextmenu', onContextMenu, true);
  const touchAction = host.style.touchAction;
  host.style.touchAction = 'none';
  const selectionGone = terminal.onSelectionChange(() => {
    if (!terminal.hasSelection()) input.onSelection?.(null);
  });
  // Scrolling and new output both move the selected text, and both draw.
  const drawn = terminal.onRender(() => {
    if (input.onSelection && gesture?.kind !== 'select' && terminal.hasSelection()) showSelection();
  });

  return {
    stop,
    dispose: () => {
      stop();
      host.style.touchAction = touchAction;
      host.removeEventListener('touchstart', onStart, options);
      host.removeEventListener('touchmove', onMove, options);
      host.removeEventListener('touchend', onEnd, options);
      host.removeEventListener('touchcancel', onCancel, options);
      host.removeEventListener('contextmenu', onContextMenu, true);
      selectionGone.dispose();
      drawn.dispose();
    },
  };
}
