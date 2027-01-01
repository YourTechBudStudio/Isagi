import type { Size } from './device.js';

/**
 * A page looked at through a smaller window: how large it is drawn and where its top left corner is,
 * in the window's pixels. Only the drawing changes; the page keeps its size.
 */
export interface PageView {
  readonly zoom: number;
  readonly x: number;
  readonly y: number;
}

export interface PageFrame {
  readonly page: Size;
  /** The room the page can be seen in now. */
  readonly area: Size;
  /** The same room with the keyboard closed, which the starting view is fitted to. */
  readonly restingArea: Size;
  /** Whether the page can be magnified beyond the starting view. */
  readonly zoomable: boolean;
}

export interface PageBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface Point {
  readonly x: number;
  readonly y: number;
}

const MAX_ZOOM = 2;
/** Large enough to read body text, and to see what is being typed. */
const READING_ZOOM = 0.8;
const TYPING_ZOOM = 0.72;
const FIT_TOLERANCE = 1.03;
const FIELD_MARGIN = 16;

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

/** The whole page, never enlarged. */
export function fitZoom({ page, restingArea }: PageFrame): number {
  return Math.min(1, restingArea.width / page.width, restingArea.height / page.height);
}

const maxZoom = (frame: PageFrame) => (frame.zoomable ? MAX_ZOOM : fitZoom(frame));

export const isAtFit = (view: PageView, frame: PageFrame) =>
  view.zoom < fitZoom(frame) * FIT_TOLERANCE;

/** Along one axis, the page covers the window, or sits in the middle of it. */
const clampOffset = (offset: number, drawn: number, room: number) =>
  drawn <= room ? (room - drawn) / 2 : clamp(offset, room - drawn, 0);

export function clampView(view: PageView, frame: PageFrame): PageView {
  const zoom = clamp(view.zoom, fitZoom(frame), maxZoom(frame));
  return {
    zoom,
    x: clampOffset(view.x, frame.page.width * zoom, frame.area.width),
    y: clampOffset(view.y, frame.page.height * zoom, frame.area.height),
  };
}

export const fitView = (frame: PageFrame): PageView => clampView({ zoom: 0, x: 0, y: 0 }, frame);

/** Moves the view with a finger. What the page's edges did not allow is left over, in page pixels to scroll. */
export function panView(
  view: PageView,
  by: Point,
  frame: PageFrame,
): { readonly view: PageView; readonly scroll: Point } {
  const wanted = { zoom: view.zoom, x: view.x + by.x, y: view.y + by.y };
  const next = clampView(wanted, frame);
  const from = clampView(view, frame);
  return {
    view: next,
    scroll: {
      // `+ 0` so that no movement is never a negative zero.
      x: (next.x - from.x - by.x) / next.zoom + 0,
      y: (next.y - from.y - by.y) / next.zoom + 0,
    },
  };
}

/** Zooms so that what is under `at` stays under it. */
export function zoomView(view: PageView, zoom: number, at: Point, frame: PageFrame): PageView {
  const next = clamp(zoom, fitZoom(frame), maxZoom(frame));
  const ratio = next / view.zoom;
  return clampView(
    { zoom: next, x: at.x - (at.x - view.x) * ratio, y: at.y - (at.y - view.y) * ratio },
    frame,
  );
}

/** The view with one point of the page in the middle of the window. */
function centredOn(point: Point, zoom: number, frame: PageFrame): PageView {
  return clampView(
    {
      zoom,
      x: frame.area.width / 2 - point.x * zoom,
      y: frame.area.height / 2 - point.y * zoom,
    },
    frame,
  );
}

/** Double-tap: closer to the spot that was tapped, or back to the whole page. */
export function doubleTapView(view: PageView, at: Point, frame: PageFrame): PageView {
  if (!isAtFit(view, frame)) return fitView(frame);
  const zoom = Math.min(maxZoom(frame), Math.max(READING_ZOOM, fitZoom(frame) * 2));
  return centredOn(pageAt(view, at), zoom, frame);
}

/** The point of the page under a point of the window. */
export const pageAt = (view: PageView, at: Point): Point => ({
  x: (at.x - view.x) / view.zoom,
  y: (at.y - view.y) / view.zoom,
});

export const contains = (box: PageBox, point: Point) =>
  point.x >= box.x &&
  point.x <= box.x + box.width &&
  point.y >= box.y &&
  point.y <= box.y + box.height;

/**
 * Close enough to a field to read what is typed. A field larger than the window is shown around `near`,
 * the spot that was tapped, or from its start.
 */
export function fieldView(
  view: PageView,
  box: PageBox,
  near: Point | null,
  frame: PageFrame,
): PageView {
  const zoom = clamp(Math.max(view.zoom, TYPING_ZOOM), fitZoom(frame), maxZoom(frame));
  const room = {
    width: frame.area.width / zoom - FIELD_MARGIN * 2,
    height: frame.area.height / zoom - FIELD_MARGIN * 2,
  };
  const spot = near && contains(box, near) ? near : null;
  const centre = (start: number, size: number, available: number, tapped: number | undefined) =>
    size <= available ? start + size / 2 : (tapped ?? start + available / 2);
  return centredOn(
    {
      x: centre(box.x, box.width, room.width, spot?.x),
      y: centre(box.y, box.height, room.height, spot?.y),
    },
    zoom,
    frame,
  );
}

/** Whether all of a box can be seen. */
export function isInView(view: PageView, box: PageBox, { area }: PageFrame): boolean {
  const left = view.x + box.x * view.zoom;
  const top = view.y + box.y * view.zoom;
  return (
    left >= 0 &&
    top >= 0 &&
    left + box.width * view.zoom <= area.width &&
    top + box.height * view.zoom <= area.height
  );
}

/**
 * The room there is with the keyboard closed. A keyboard only takes height, and only while text is being
 * entered, so a shorter area at the same width then does not count.
 */
export function restingSize(previous: Size | null, next: Size, enteringText: boolean): Size {
  const shrunkByKeyboard =
    previous !== null &&
    enteringText &&
    previous.width === next.width &&
    next.height < previous.height;
  return shrunkByKeyboard ? previous : next;
}
