import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  clampView,
  doubleTapView,
  fieldView,
  fitView,
  fitZoom,
  isAtFit,
  isInView,
  pageAt,
  panView,
  restingSize,
  zoomView,
  type PageFrame,
} from './touch-view.js';

const page = { width: 1_280, height: 800 };
const frameOf = (width: number, height: number, change: Partial<PageFrame> = {}): PageFrame => ({
  page,
  area: { width, height },
  restingArea: { width, height },
  zoomable: true,
  ...change,
});
const portrait = frameOf(390, 700);
const landscape = frameOf(844, 260);
const near = (actual: number, expected: number) =>
  assert.ok(Math.abs(actual - expected) < 0.001, `${actual} is not ${expected}`);

describe('the starting view', () => {
  it('shows the whole page in the middle, either way up', () => {
    const upright = fitView(portrait);
    near(upright.zoom, 390 / 1_280);
    near(upright.x, 0);
    near(upright.y, (700 - 800 * upright.zoom) / 2);
    const sideways = fitView(landscape);
    near(sideways.zoom, 260 / 800);
    near(sideways.y, 0);
    near(sideways.x, (844 - 1_280 * sideways.zoom) / 2);
  });

  it('never enlarges a page that is smaller than the screen', () => {
    assert.equal(fitZoom(frameOf(430, 900, { page: { width: 390, height: 844 } })), 1);
  });

  it('does not shrink for a keyboard', () => {
    const typing = { ...portrait, area: { width: 390, height: 300 } };
    assert.equal(fitZoom(typing), fitZoom(portrait));
  });
});

describe('zooming', () => {
  it('keeps what is under the fingers under them', () => {
    const at = { x: 100, y: 350 };
    const close = zoomView(fitView(portrait), 1, at, portrait);
    const under = pageAt(close, { x: 200, y: 300 });
    const closer = zoomView(close, 1.6, { x: 200, y: 300 }, portrait);
    near(pageAt(closer, { x: 200, y: 300 }).x, under.x);
    near(pageAt(closer, { x: 200, y: 300 }).y, under.y);
  });

  it('stops at twice full size and at the whole page', () => {
    const at = { x: 10, y: 10 };
    assert.equal(zoomView(fitView(portrait), 50, at, portrait).zoom, 2);
    assert.deepEqual(zoomView({ zoom: 1, x: 0, y: 0 }, 0.01, at, portrait), fitView(portrait));
  });

  it('a double-tap goes to the spot, and another goes back', () => {
    const at = { x: 195, y: 350 };
    const close = doubleTapView(fitView(portrait), at, portrait);
    near(close.zoom, 0.8);
    near(pageAt(close, at).x, 640);
    assert.equal(isAtFit(close, portrait), false);
    assert.deepEqual(doubleTapView(close, { x: 0, y: 0 }, portrait), fitView(portrait));
  });

  it('a page that cannot be magnified stays as it is', () => {
    const fixed = frameOf(390, 700, { page: { width: 390, height: 700 }, zoomable: false });
    assert.equal(zoomView(fitView(fixed), 2, { x: 5, y: 5 }, fixed).zoom, 1);
  });
});

describe('dragging', () => {
  it('scrolls the page from the start when all of it is in view', () => {
    const view = fitView(portrait);
    const { view: next, scroll } = panView(view, { x: 0, y: -30 }, portrait);
    assert.deepEqual(next, view);
    near(scroll.y, 30 / view.zoom);
  });

  it('moves the view first, then hands over what is left of the same drag', () => {
    const view = clampView({ zoom: 1, x: -200, y: -95 }, portrait);
    const { view: next, scroll } = panView(view, { x: -10, y: -20 }, portrait);
    assert.deepEqual(next, { zoom: 1, x: -210, y: -100 });
    assert.deepEqual(scroll, { x: 0, y: 15 });
    near(panView(next, { x: 0, y: 40 }, portrait).scroll.y, 0);
  });

  it('scrolls back up from the top edge', () => {
    const view = clampView({ zoom: 2, x: 0, y: 0 }, portrait);
    assert.equal(panView(view, { x: 0, y: 30 }, portrait).scroll.y, -15);
  });

  it('never leaves a gap beside a page larger than the screen, also after rotating', () => {
    const view = clampView({ zoom: 1, x: -890, y: -100 }, portrait);
    assert.deepEqual(clampView(view, landscape), { zoom: 1, x: -436, y: -100 });
  });
});

it('taps land on the same spot of the page at any zoom', () => {
  for (const zoom of [fitZoom(portrait), 0.8, 1.37, 2]) {
    const view = clampView({ zoom, x: -60, y: -40 }, portrait);
    const spot = { x: 200, y: 180 };
    const onScreen = { x: view.x + spot.x * view.zoom, y: view.y + spot.y * view.zoom };
    near(pageAt(view, onScreen).x, spot.x);
    near(pageAt(view, onScreen).y, spot.y);
  }
});

describe('a field being typed into', () => {
  const typing = { ...portrait, area: { width: 390, height: 300 } };

  it('is brought into view above the keyboard at a readable size', () => {
    for (const box of [
      { x: 20, y: 20, width: 200, height: 30 },
      { x: 1_000, y: 760, width: 200, height: 30 },
    ]) {
      const view = fieldView(fitView(portrait), box, null, typing);
      assert.ok(view.zoom >= 0.7);
      assert.ok(isInView(view, box, typing));
    }
  });

  it('is shown around the tap when it is larger than the screen', () => {
    const box = { x: 0, y: 0, width: 1_280, height: 800 };
    const view = fieldView(fitView(portrait), box, { x: 900, y: 600 }, typing);
    near(pageAt(view, { x: 195, y: 150 }).x, 900);
  });
});

it('only a keyboard is ignored when measuring the room for a page', () => {
  const before = { width: 390, height: 700 };
  const shorter = { width: 390, height: 350 };
  assert.equal(restingSize(before, shorter, true), before);
  assert.equal(restingSize(before, shorter, false), shorter);
  const rotated = { width: 844, height: 200 };
  assert.equal(restingSize(before, rotated, true), rotated);
});
