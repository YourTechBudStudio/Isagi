import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { mountIdOf, withMountId } from './render.js';
import {
  between,
  centredOn,
  centreOf,
  clampView,
  fitScale,
  fitView,
  intrinsicSizeOf,
  MAX_SCALE,
  overflows,
  PAD,
  resolveFullViewKeyAction,
  visibleRegion,
  zoomAt,
} from './view.js';

describe('mermaid viewport geometry', () => {
  const content = { width: 800, height: 400 };
  const box = { width: 432, height: 232 }; // 400x200 usable after PAD=16

  test('fitScale fits inside padding without scaling past 1x', () => {
    assert.equal(fitScale(content, box), 0.5);
    assert.equal(fitScale({ width: 200, height: 100 }, box), 1);
  });

  test('fitView centres the fitted diagram and reports no overflow', () => {
    const view = fitView(content, box);
    assert.equal(view.scale, 0.5);
    assert.equal(view.x, PAD);
    assert.equal(view.y, PAD);
    assert.equal(overflows(view, content, box), false);
  });

  test('zoomAt keeps the diagram point under the anchor and clamps scale', () => {
    const start = fitView(content, box);
    const anchor = { x: 116, y: 116 };
    const before = { x: (anchor.x - start.x) / start.scale, y: (anchor.y - start.y) / start.scale };
    const zoomed = zoomAt(start, 2, anchor, content, box);
    assert.equal(zoomed.scale, 1);
    const after = {
      x: (anchor.x - zoomed.x) / zoomed.scale,
      y: (anchor.y - zoomed.y) / zoomed.scale,
    };
    assert.ok(Math.abs(before.x - after.x) < 1e-6);
    assert.ok(Math.abs(before.y - after.y) < 1e-6);
    assert.equal(overflows(zoomed, content, box), true);

    const maxZoom = zoomAt(start, 100, anchor, content, box);
    assert.equal(maxZoom.scale, MAX_SCALE);
  });

  test('centredOn and centreOf round-trip inside bounds', () => {
    const target = { x: 400, y: 200 };
    const view = centredOn(target, 2, content, box);
    const centre = centreOf(view, box);
    assert.ok(Math.abs(centre.x - target.x) < 1e-6);
    assert.ok(Math.abs(centre.y - target.y) < 1e-6);
  });

  test('clampView keeps overflowing diagrams pinned to padding', () => {
    const clamped = clampView({ scale: 1, x: 500, y: -2000 }, content, box);
    assert.equal(clamped.x, PAD);
    assert.equal(clamped.y, box.height - PAD - content.height);
  });

  test('visibleRegion slices to the diagram bounds', () => {
    const view = centredOn({ x: 400, y: 200 }, 2, content, box);
    const region = visibleRegion(view, content, box);
    assert.equal(region.width, box.width / 2);
    assert.equal(region.height, box.height / 2);
  });

  test('between interpolates smoothly from start to end', () => {
    const from = fitView(content, box);
    const to = zoomAt(from, 2, { x: 200, y: 100 }, content, box);
    assert.deepEqual(between(from, to, 0), from);
    assert.equal(between(from, to, 1).scale, to.scale);
  });

  test('intrinsicSizeOf parses viewBox and falls back for missing viewBox', () => {
    assert.deepEqual(intrinsicSizeOf('<svg viewBox="0 0 640 270"></svg>'), {
      width: 640,
      height: 270,
    });
    assert.deepEqual(intrinsicSizeOf('<svg></svg>'), { width: 400, height: 300 });
  });

  test('withMountId scopes render IDs and mountIdOf sanitizes React useId', () => {
    const svg = '<svg id="isagimmd-1"><path marker-end="url(#isagimmd-1_arrow)"/></svg>';
    assert.equal(
      withMountId(svg, 'isagimmd-1', 'isagimmd-r1'),
      '<svg id="isagimmd-r1"><path marker-end="url(#isagimmd-r1_arrow)"/></svg>',
    );
    assert.equal(mountIdOf(':r1:'), 'isagimmd-r1');
  });

  test('resolveFullViewKeyAction handles Escape and Tab only when the command palette is closed', () => {
    assert.equal(resolveFullViewKeyAction('Escape', { paletteOpen: false }), 'close');
    assert.equal(resolveFullViewKeyAction('Tab', { paletteOpen: false }), 'trap-tab');
    assert.equal(resolveFullViewKeyAction('1', { paletteOpen: false }), 'ignore');

    assert.equal(resolveFullViewKeyAction('Escape', { paletteOpen: true }), 'ignore');
    assert.equal(resolveFullViewKeyAction('Tab', { paletteOpen: true }), 'ignore');
  });
});
