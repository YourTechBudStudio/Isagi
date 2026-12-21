import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { DURATION, easeExpoOut } from '../../../lib/motion.js';
import {
  between,
  centredOn,
  centreOf,
  clampView,
  fitScale,
  fitView,
  MAX_SCALE,
  overflows,
  type Point,
  type Size,
  type View,
  ZOOM_STEP,
  zoomAt,
} from './view.js';

/** Controls readout; updates React state only when a displayed value changes, never per frame. */
export interface Readout {
  readonly percent: number;
  readonly atFit: boolean;
  readonly atMax: boolean;
  readonly overflow: boolean;
}

/** Starting position for a viewer: fitted whole (`null`), or a scale centred on a diagram point. */
export type Start = { readonly scale: number; readonly centre: Point } | null;

export interface DiagramViewOptions {
  readonly viewport: RefObject<HTMLDivElement | null>;
  readonly stage: RefObject<HTMLDivElement | null>;
  readonly content: Size;
  readonly start: Start;
  readonly reducedMotion: boolean;
  /** `page` lets plain wheel scroll the transcript (calling `onPageWheel`); `zoom` zooms directly. */
  readonly wheel: 'page' | 'zoom';
  readonly onPageWheel?: () => void;
  /** Called on every applied frame to drive DOM followers (minimap rect, dot grid). */
  readonly onFrame?: (view: View, box: Size) => void;
}

export interface DiagramView {
  readonly readout: Readout;
  readonly zoomBy: (factor: number) => void;
  readonly fit: () => void;
  readonly centreOn: (point: Point, animate: boolean) => void;
  readonly startHere: () => Start;
}

const PAN_STEP = 64;
const PAN_STEP_LARGE = 240;
/** Pointer travel before a press becomes a drag (keeps double-click from panning). */
const DRAG_SLOP = 3;

const sameReadout = (a: Readout, b: Readout) =>
  a.percent === b.percent &&
  a.atFit === b.atFit &&
  a.atMax === b.atMax &&
  a.overflow === b.overflow;

/**
 * Frame-rate pan/zoom controller for one Mermaid diagram viewport. The transform lives in refs and
 * writes straight to the DOM; React only re-renders when the 4-field `Readout` changes.
 */
export function useDiagramView({
  viewport,
  stage,
  content,
  start,
  reducedMotion,
  wheel,
  onPageWheel,
  onFrame,
}: DiagramViewOptions): DiagramView {
  const [readout, setReadout] = useState<Readout>({
    percent: 100,
    atFit: true,
    atMax: false,
    overflow: false,
  });
  const shownReadout = useRef(readout);
  const view = useRef<View>({ scale: 1, x: 0, y: 0 });
  const box = useRef<Size>({ width: 0, height: 0 });
  const moved = useRef(start !== null);
  const frame = useRef(0);
  const latest = useRef({ reducedMotion, onPageWheel, onFrame });
  useLayoutEffect(() => {
    latest.current = { reducedMotion, onPageWheel, onFrame };
  });

  const apply = useCallback(
    (next: View) => {
      view.current = next;
      const el = stage.current;
      if (el !== null) {
        el.style.transform = `translate(${next.x}px, ${next.y}px) scale(${next.scale})`;
      }
      latest.current.onFrame?.(next, box.current);
      const fit = fitScale(content, box.current);
      const shown: Readout = {
        percent: Math.round(next.scale * 100),
        atFit: next.scale <= fit + 1e-3,
        atMax: next.scale >= MAX_SCALE - 1e-3,
        overflow: overflows(next, content, box.current),
      };
      if (sameReadout(shownReadout.current, shown)) return;
      shownReadout.current = shown;
      setReadout(shown);
    },
    [stage, content],
  );

  const stop = () => {
    cancelAnimationFrame(frame.current);
    frame.current = 0;
  };

  const go = useCallback(
    (target: View, duration: number, anchor?: Point) => {
      stop();
      const from = view.current;
      if (duration === 0 || latest.current.reducedMotion) {
        apply(target);
        return;
      }
      const began = performance.now();
      const step = (now: number) => {
        const progress = Math.min(1, (now - began) / duration);
        apply(between(from, target, easeExpoOut(progress), anchor));
        frame.current = progress < 1 ? requestAnimationFrame(step) : 0;
      };
      frame.current = requestAnimationFrame(step);
    },
    [apply],
  );

  const centre = (): Point => ({ x: box.current.width / 2, y: box.current.height / 2 });
  const ms = (seconds: number) => seconds * 1000;

  const zoomBy = useCallback(
    (factor: number, at?: Point, duration = ms(DURATION.ui)) => {
      moved.current = true;
      const anchor = at ?? centre();
      go(zoomAt(view.current, factor, anchor, content, box.current), duration, anchor);
    },
    [content, go],
  );

  const panBy = useCallback(
    (dx: number, dy: number, duration = 0) => {
      moved.current = true;
      const current = view.current;
      go(
        clampView({ ...current, x: current.x + dx, y: current.y + dy }, content, box.current),
        duration,
      );
    },
    [content, go],
  );

  const fit = useCallback(() => {
    moved.current = false;
    go(fitView(content, box.current), ms(DURATION.surface));
  }, [content, go]);

  const centreOn = useCallback(
    (point: Point, animate: boolean) => {
      moved.current = true;
      go(
        centredOn(point, view.current.scale, content, box.current),
        animate ? ms(DURATION.surface) : 0,
      );
    },
    [content, go],
  );

  const startHere = useCallback(
    (): Start =>
      moved.current
        ? { scale: view.current.scale, centre: centreOf(view.current, box.current) }
        : null,
    [],
  );

  useLayoutEffect(() => {
    const el = viewport.current;
    if (el === null) return;
    const measure = (initial: boolean) => {
      stop();
      box.current = { width: el.clientWidth, height: el.clientHeight };
      if (box.current.width === 0 || box.current.height === 0) return;
      if (initial && start !== null) {
        apply(centredOn(start.centre, start.scale, content, box.current));
      } else if (!moved.current) {
        apply(fitView(content, box.current));
      } else {
        apply(clampView(view.current, content, box.current));
      }
    };
    measure(true);
    const observer = new ResizeObserver(() => measure(false));
    observer.observe(el);
    return () => {
      observer.disconnect();
      stop();
    };
  }, [viewport, content, apply]);

  useEffect(() => {
    const el = viewport.current;
    if (el === null) return;
    const local = (event: { clientX: number; clientY: number }): Point => {
      const rect = el.getBoundingClientRect();
      return { x: event.clientX - rect.left, y: event.clientY - rect.top };
    };

    const pointers = new Map<number, Point>();
    let gesture:
      | { kind: 'pan'; last: Point; travelled: number }
      | { kind: 'pinch'; distance: number; scale: number; point: Point }
      | null = null;

    const begin = () => {
      const [a, b] = [...pointers.values()];
      if (a !== undefined && b !== undefined) {
        const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        const current = view.current;
        gesture = {
          kind: 'pinch',
          distance: Math.hypot(a.x - b.x, a.y - b.y) || 1,
          scale: current.scale,
          point: { x: (mid.x - current.x) / current.scale, y: (mid.y - current.y) / current.scale },
        };
      } else {
        gesture = a !== undefined ? { kind: 'pan', last: a, travelled: 0 } : null;
      }
    };

    const down = (event: PointerEvent) => {
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      if (wheel === 'page' && event.pointerType === 'touch' && pointers.size === 0) {
        pointers.set(event.pointerId, local(event));
        gesture = null;
        return;
      }
      stop();
      el.setPointerCapture?.(event.pointerId);
      pointers.set(event.pointerId, local(event));
      begin();
    };

    const move = (event: PointerEvent) => {
      if (!pointers.has(event.pointerId)) return;
      pointers.set(event.pointerId, local(event));
      if (gesture?.kind === 'pan') {
        const point = local(event);
        const dx = point.x - gesture.last.x;
        const dy = point.y - gesture.last.y;
        gesture.last = point;
        gesture.travelled += Math.abs(dx) + Math.abs(dy);
        if (gesture.travelled < DRAG_SLOP) return;
        el.dataset.dragging = '';
        panBy(dx, dy);
      } else if (gesture?.kind === 'pinch') {
        const [a, b] = [...pointers.values()];
        if (a === undefined || b === undefined) return;
        moved.current = true;
        const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        const scale = gesture.scale * (Math.hypot(a.x - b.x, a.y - b.y) / gesture.distance);
        const bounded = Math.min(MAX_SCALE, Math.max(fitScale(content, box.current), scale));
        apply(
          clampView(
            {
              scale: bounded,
              x: mid.x - gesture.point.x * bounded,
              y: mid.y - gesture.point.y * bounded,
            },
            content,
            box.current,
          ),
        );
      }
    };

    const up = (event: PointerEvent) => {
      if (!pointers.delete(event.pointerId)) return;
      if (pointers.size === 1 && wheel === 'page') gesture = null;
      else begin();
      if (pointers.size === 0) delete el.dataset.dragging;
    };

    const onWheel = (event: WheelEvent) => {
      const zoomKey = event.ctrlKey || event.metaKey;
      if (wheel === 'page' && !zoomKey) {
        latest.current.onPageWheel?.();
        return;
      }
      event.preventDefault();
      stop();
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? box.current.height : 1;
      const dx = event.deltaX * unit;
      const dy = event.deltaY * unit;
      if (zoomKey) zoomBy(Math.exp(-dy * 0.01), local(event), 0);
      else if (Math.abs(dx) > Math.abs(dy)) panBy(-dx, 0);
      else zoomBy(Math.exp(-dy * 0.0022), local(event), 0);
    };

    const onDoubleClick = (event: MouseEvent) => zoomBy(2, local(event), ms(DURATION.ui));

    const onKey = (event: KeyboardEvent) => {
      if (event.target !== el || event.altKey || event.ctrlKey || event.metaKey) return;
      const step = event.shiftKey ? PAN_STEP_LARGE : PAN_STEP;
      const glide = ms(DURATION.micro);
      switch (event.key) {
        case '+':
        case '=':
          zoomBy(ZOOM_STEP);
          break;
        case '-':
        case '_':
          zoomBy(1 / ZOOM_STEP);
          break;
        case '0':
          fit();
          break;
        case 'ArrowLeft':
          panBy(step, 0, glide);
          break;
        case 'ArrowRight':
          panBy(-step, 0, glide);
          break;
        case 'ArrowUp':
          panBy(0, step, glide);
          break;
        case 'ArrowDown':
          panBy(0, -step, glide);
          break;
        default:
          return;
      }
      event.preventDefault();
    };

    el.addEventListener('pointerdown', down);
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
    el.addEventListener('wheel', onWheel, { passive: false });
    el.addEventListener('dblclick', onDoubleClick);
    el.addEventListener('keydown', onKey);
    return () => {
      el.removeEventListener('pointerdown', down);
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('dblclick', onDoubleClick);
      el.removeEventListener('keydown', onKey);
    };
  }, [viewport, wheel, content, apply, zoomBy, panBy, fit]);

  return {
    readout,
    zoomBy: useCallback((factor: number) => zoomBy(factor), [zoomBy]),
    fit,
    centreOn,
    startHere,
  };
}
