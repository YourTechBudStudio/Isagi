import assert from 'node:assert/strict';
import test from 'node:test';

import { initialWindowBounds, MIN_WINDOW_HEIGHT, MIN_WINDOW_WIDTH } from './window-bounds.js';

test('uses the full display work area when larger than the minimum window size', () => {
  assert.deepEqual(initialWindowBounds({ x: 0, y: 25, width: 1728, height: 1055 }), {
    x: 0,
    y: 25,
    width: 1728,
    height: 1055,
  });
});

test('preserves negative or non-zero display origin coordinates for multi-monitor setups', () => {
  assert.deepEqual(initialWindowBounds({ x: -1920, y: 40, width: 1920, height: 1040 }), {
    x: -1920,
    y: 40,
    width: 1920,
    height: 1040,
  });
});

test('clamps dimensions below the minimum window size up to the supported floor', () => {
  assert.deepEqual(initialWindowBounds({ x: 10, y: 20, width: 800, height: 500 }), {
    x: 10,
    y: 20,
    width: MIN_WINDOW_WIDTH,
    height: MIN_WINDOW_HEIGHT,
  });
});
