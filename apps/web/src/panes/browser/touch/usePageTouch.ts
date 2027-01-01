import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';

import type { BrowserPageFocus, BrowserStreamClientMessage } from '@isagi/shared/contracts';

import type { Size } from '../../../lib/browser/device.js';
import {
  clampView,
  contains,
  doubleTapView,
  fieldView,
  fitView,
  isAtFit,
  isInView,
  pageAt,
  panView,
  restingSize,
  zoomView,
  type PageFrame,
  type PageView,
  type Point,
} from '../../../lib/browser/touch-view.js';
import { isTextEntryElement, usePhoneViewport } from '../../../lib/shell/index.js';
import { installTyping, type OnScreenKeyboard } from '../../../lib/touch/typing.js';
import { installPageGestures, prefersReducedMotion, type PageGestures } from './page-gestures.js';
import { pageTypingSink, tapOpensKeyboard, type PageTap } from './page-keyboard.js';

const GLIDE_TO_MS = 320;
/** The page often clears focus a moment before it gives it to the next field. */
const FOCUS_GONE_MS = 150;
/** A zoom has settled once nothing has moved for this long. */
const SETTLE_MS = 250;

/** How a page is used with fingers. Given by the phone's adapters, and never changed for a view. */
export interface PageTouchOptions {
  /** The page can be magnified, and has a size of its own. Otherwise it is as large as its view. */
  readonly zoomable: boolean;
  /** Room at the bottom of the view that something floats over. */
  readonly reserve: number;
  /**
   * Offers a button that opens the keyboard, for as long as the page could take text and the keyboard
   * is closed. Call it from a tap: an iPhone opens its keyboard only then.
   */
  readonly onKeyboardOffer: (open: (() => void) | null) => void;
}

export interface PageTouch {
  readonly surfaceRef: RefObject<HTMLDivElement | null>;
  readonly textHostRef: RefObject<HTMLDivElement | null>;
  readonly passwordHostRef: RefObject<HTMLDivElement | null>;
  readonly passwordRef: RefObject<HTMLInputElement | null>;
  /** The size the page is drawn at before the view is applied. */
  readonly drawnSize: Size | null;
  /** The page was clicked by other means than a finger, such as a mouse. */
  readonly noteClick: (point: Point) => void;
  /** A key or a paste went to the page past the phone's keyboard. */
  readonly forgetTyping: () => void;
}

/**
 * A page under a finger: pinch, pan and tap on a picture of it, and the phone's keyboard for its
 * fields. `options` is `null` where there are no fingers, and then this does nothing at all.
 */
export function usePageTouch({
  options,
  container,
  page,
  boxRef,
  canvasRef,
  textRef,
  focus,
  active,
  connected,
  send,
  onClick,
  onBlockedTap,
  onScroll,
  onDetail,
}: {
  readonly options: PageTouchOptions | null;
  /** The view's own box. */
  readonly container: Size | null;
  /** The page's size, once known. */
  readonly page: Size | null;
  /** The page's box, which the view is applied to. */
  readonly boxRef: RefObject<HTMLDivElement | null>;
  readonly canvasRef: RefObject<HTMLCanvasElement | null>;
  readonly textRef: RefObject<HTMLTextAreaElement | null>;
  readonly focus: BrowserPageFocus | null;
  /** The view is the one in use. Leaving it puts its keyboard away. */
  readonly active: boolean;
  readonly connected: boolean;
  readonly send: (message: BrowserStreamClientMessage) => void;
  readonly onClick: (point: Point) => void;
  /** Set while the page is not the user's to touch: they can still look around it, and a tap comes here. */
  readonly onBlockedTap:
    | ((press: { readonly clientX: number; readonly clientY: number }) => void)
    | null;
  readonly onScroll: (at: Point, by: Point) => void;
  /** Whether the page is magnified, once a zoom has settled. */
  readonly onDetail: (magnified: boolean) => void;
}): PageTouch {
  const enabled = options !== null;
  const zoomable = options?.zoomable === true;
  const reserve = options?.reserve ?? 0;
  const { keyboardOpen } = usePhoneViewport();
  /** One of the fields that type into the page has focus. */
  const [typingInto, setTypingInto] = useState(false);

  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const textHostRef = useRef<HTMLDivElement | null>(null);
  const passwordHostRef = useRef<HTMLDivElement | null>(null);
  const passwordRef = useRef<HTMLInputElement | null>(null);
  const gestures = useRef<PageGestures | null>(null);
  const typing = useRef<readonly OnScreenKeyboard[]>([]);

  const view = useRef<PageView | null>(null);
  const frame = useRef<PageFrame | null>(null);
  const resting = useRef<Size | null>(null);
  const animation = useRef<number | null>(null);
  /** Where an animation is heading. */
  const target = useRef<PageView | null>(null);
  const settling = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scrollAt = useRef<Point>({ x: 0, y: 0 });
  /** The view to return to when the keyboard closes, until the user moves the view themselves. */
  const beforeTyping = useRef<PageView | null>(null);
  const lastTap = useRef<PageTap | null>(null);
  /** Where in the focused field the finger went, which a tall field is shown around. */
  const typingNear = useRef<Point | null>(null);

  const latest = useRef({ focus, send, onClick, onBlockedTap, onScroll, onDetail, connected });
  latest.current = { focus, send, onClick, onBlockedTap, onScroll, onDetail, connected };

  const draw = useCallback(
    (next: PageView) => {
      view.current = next;
      const box = boxRef.current;
      if (box) {
        box.style.transform = `translate(${next.x}px, ${next.y}px) scale(${next.zoom})`;
        // Keeps an agent's cursor its own size however small the page is drawn.
        box.style.setProperty('--agent-cursor-scale', String(1 / next.zoom));
      }
      if (canvasRef.current) canvasRef.current.dataset.browserZoom = next.zoom.toFixed(3);
      if (settling.current !== null) clearTimeout(settling.current);
      settling.current = setTimeout(() => {
        settling.current = null;
        const [settledView, settledFrame] = [view.current, frame.current];
        if (settledView && settledFrame)
          latest.current.onDetail(!isAtFit(settledView, settledFrame));
      }, SETTLE_MS);
    },
    [boxRef, canvasRef],
  );
  const stopAnimation = useCallback(() => {
    if (animation.current === null) return false;
    cancelAnimationFrame(animation.current);
    animation.current = null;
    target.current = null;
    return true;
  }, []);
  const moveTo = useCallback(
    (destination: PageView) => {
      stopAnimation();
      const from = view.current;
      if (!from || prefersReducedMotion()) {
        draw(destination);
        return;
      }
      target.current = destination;
      const startedAt = performance.now();
      const step = (now: number) => {
        const progress = Math.min(1, Math.max(0, (now - startedAt) / GLIDE_TO_MS));
        const eased = progress === 1 ? 1 : 1 - 2 ** (-10 * progress);
        const between = (a: number, b: number) => a + (b - a) * eased;
        animation.current = progress === 1 ? null : requestAnimationFrame(step);
        if (progress === 1) target.current = null;
        draw({
          zoom: between(from.zoom, destination.zoom),
          x: between(from.x, destination.x),
          y: between(from.y, destination.y),
        });
      };
      animation.current = requestAnimationFrame(step);
    },
    [draw, stopAnimation],
  );

  const showField = useCallback(() => {
    const { focus: field } = latest.current;
    if (!view.current || !frame.current || !field || beforeTyping.current === null) return;
    moveTo(fieldView(view.current, field, typingNear.current, frame.current));
  }, [moveTo]);

  const holdsKeyboard = useCallback(() => {
    const element = document.activeElement;
    return element !== null && (element === textRef.current || element === passwordRef.current);
  }, [textRef]);
  const keyboardOpenRef = useRef(keyboardOpen);
  keyboardOpenRef.current = keyboardOpen;

  const openKeyboard = useCallback(() => {
    const { focus: field } = latest.current;
    const input = field?.kind === 'field' && field.password ? passwordRef.current : textRef.current;
    if (!input) return;
    if (document.activeElement === input) {
      if (keyboardOpenRef.current) return;
      // The user put the keyboard away, which leaves the field focused. Focusing it again would do nothing.
      input.blur();
    }
    input.focus({ preventScroll: true });
  }, [textRef]);
  const closeKeyboard = useCallback(() => {
    if (holdsKeyboard()) (document.activeElement as HTMLElement).blur();
  }, [holdsKeyboard]);

  const noteClick = useCallback(
    (point: Point) => {
      for (const keyboard of typing.current) keyboard.reset();
      typingNear.current = point;
      const { focus: field } = latest.current;
      // Tapping the field that already has focus changes nothing in the page, so it says nothing.
      if (field?.kind === 'field' && contains(field, point)) {
        lastTap.current = null;
        openKeyboard();
      } else lastTap.current = { point, at: Date.now() };
    },
    [openKeyboard],
  );

  // Fingers on the page.
  useEffect(() => {
    const surface = surfaceRef.current;
    if (!enabled || !surface) return;
    const userMoved = () => {
      beforeTyping.current = null;
    };
    const installed = installPageGestures(surface, {
      zoomable: () => zoomable,
      interrupt: stopAnimation,
      tap: (at) => {
        if (latest.current.onBlockedTap) {
          const { left, top } = surface.getBoundingClientRect();
          return () => latest.current.onBlockedTap?.({ clientX: left + at.x, clientY: top + at.y });
        }
        const [current, bounds] = [view.current, frame.current];
        if (!current || !bounds) return () => {};
        const point = pageAt(current, at);
        if (!contains({ x: 0, y: 0, ...bounds.page }, point)) return closeKeyboard;
        return () => {
          noteClick(point);
          latest.current.onClick(point);
        };
      },
      doubleTap: (at) => {
        if (!view.current || !frame.current) return;
        userMoved();
        moveTo(doubleTapView(view.current, at, frame.current));
      },
      dragStart: (at) => {
        userMoved();
        // The user has gone on to something else, so a late answer to an earlier tap is no longer wanted.
        lastTap.current = null;
        if (view.current) scrollAt.current = pageAt(view.current, at);
      },
      drag: (by, axis) => {
        const [current, bounds] = [view.current, frame.current];
        if (!current || !bounds) return;
        const moved = panView(current, by, bounds);
        draw(moved.view);
        // At rest every drag scrolls, so it keeps to the way it set off.
        const scroll = {
          x: axis === 'x' ? moved.scroll.x : 0,
          y: axis === 'y' || !isAtFit(current, bounds) ? moved.scroll.y : 0,
        };
        if (scroll.x !== 0 || scroll.y !== 0) latest.current.onScroll(scrollAt.current, scroll);
      },
      pinch: ({ ratio, at, by }) => {
        const [current, bounds] = [view.current, frame.current];
        if (!current || !bounds) return;
        userMoved();
        lastTap.current = null;
        const zoomed = zoomView(current, current.zoom * ratio, at, bounds);
        draw(panView(zoomed, by, bounds).view);
      },
    });
    gestures.current = installed;
    return () => {
      installed.dispose();
      gestures.current = null;
      stopAnimation();
      if (settling.current !== null) clearTimeout(settling.current);
    };
  }, [closeKeyboard, draw, enabled, moveTo, noteClick, stopAnimation, zoomable]);

  // The phone's keyboard, typing into the page.
  useEffect(() => {
    if (!enabled) return;
    const sink = pageTypingSink(
      (message) => latest.current.send(message),
      () => latest.current.connected,
    );
    const fields = [
      { host: textHostRef.current, field: textRef.current },
      { host: passwordHostRef.current, field: passwordRef.current },
    ];
    const installed = fields.flatMap(({ host, field }) =>
      host && field ? [installTyping({ host, field, sink })] : [],
    );
    typing.current = installed;
    const onFocus = () => setTypingInto(true);
    const onBlur = () => setTypingInto(false);
    for (const { field } of fields) {
      field?.addEventListener('focus', onFocus);
      field?.addEventListener('blur', onBlur);
    }
    return () => {
      for (const { field } of fields) {
        field?.removeEventListener('focus', onFocus);
        field?.removeEventListener('blur', onBlur);
      }
      for (const keyboard of installed) keyboard.dispose();
      typing.current = [];
    };
  }, [enabled, textRef]);

  // The page or the room for it changed: stay where the user was, or at the starting view.
  const pageWidth = page?.width ?? 0;
  const pageHeight = page?.height ?? 0;
  const roomWidth = container?.width ?? 0;
  const roomHeight = Math.max(0, (container?.height ?? 0) - reserve);
  useLayoutEffect(() => {
    if (!enabled || pageWidth <= 0 || pageHeight <= 0 || roomWidth <= 0 || roomHeight <= 0) return;
    const area = { width: roomWidth, height: roomHeight };
    resting.current = restingSize(
      resting.current,
      area,
      isTextEntryElement(document.activeElement),
    );
    const previous = frame.current;
    const next: PageFrame = {
      page: { width: pageWidth, height: pageHeight },
      area,
      restingArea: resting.current,
      zoomable,
    };
    frame.current = next;
    if (beforeTyping.current !== null) {
      showField();
      return;
    }
    const heading = target.current;
    const current = heading ?? view.current;
    const settled =
      current === null || previous === null || isAtFit(current, previous)
        ? fitView(next)
        : clampView(current, next);
    if (heading) moveTo(settled);
    else draw(settled);
  }, [draw, enabled, moveTo, pageHeight, pageWidth, roomHeight, roomWidth, showField, zoomable]);

  // The keyboard opened for the page, or closed again.
  const focusKind = focus?.kind ?? null;
  const typingNow = active && keyboardOpen && typingInto && focusKind !== null;
  useEffect(() => {
    if (!typingNow || !view.current) return;
    stopAnimation();
    beforeTyping.current = view.current;
    showField();
    return () => {
      const before = beforeTyping.current;
      beforeTyping.current = null;
      if (before && frame.current) moveTo(clampView(before, frame.current));
    };
  }, [moveTo, showField, stopAnimation, typingNow]);

  // What the page says has focus.
  const focusBefore = useRef<BrowserPageFocus | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const before = focusBefore.current;
    focusBefore.current = focus;
    if (focus === null) {
      const timer = setTimeout(closeKeyboard, FOCUS_GONE_MS);
      return () => clearTimeout(timer);
    }
    const takesKeyboard = focus.kind === 'field';
    if (active && tapOpensKeyboard({ tap: lastTap.current, now: Date.now(), before, focus })) {
      lastTap.current = null;
      // The user may be typing elsewhere by now, such as in the address.
      if (holdsKeyboard() || !isTextEntryElement(document.activeElement)) openKeyboard();
    } else if (takesKeyboard && holdsKeyboard()) {
      const right = focus.password ? passwordRef.current : textRef.current;
      // The next field is, or stops being, a password while the keyboard is open.
      if (document.activeElement !== right) right?.focus({ preventScroll: true });
    }
    if (beforeTyping.current && view.current && frame.current) {
      if (!isInView(view.current, focus, frame.current)) showField();
    }
    return undefined;
  }, [active, closeKeyboard, enabled, focus, holdsKeyboard, openKeyboard, showField, textRef]);

  useEffect(() => {
    if (!enabled || active) return;
    gestures.current?.stop();
    lastTap.current = null;
    closeKeyboard();
  }, [active, closeKeyboard, enabled]);

  const onOffer = options?.onKeyboardOffer;
  const offered = enabled && active && focusKind !== null && !keyboardOpen;
  useEffect(() => {
    if (!onOffer) return;
    onOffer(offered ? openKeyboard : null);
    return () => onOffer(null);
  }, [offered, onOffer, openKeyboard]);

  const forgetTyping = useCallback(() => {
    for (const keyboard of typing.current) keyboard.reset();
  }, []);

  const drawnSize = useMemo(
    () => (pageWidth > 0 && pageHeight > 0 ? { width: pageWidth, height: pageHeight } : null),
    [pageHeight, pageWidth],
  );
  return {
    surfaceRef,
    textHostRef,
    passwordHostRef,
    passwordRef,
    drawnSize,
    noteClick,
    forgetTyping,
  };
}
