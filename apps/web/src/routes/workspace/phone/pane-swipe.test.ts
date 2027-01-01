import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { paneSwipeOffset, resolvePaneSwipe } from './pane-swipe.js';

const slow = 1_000;

describe('resolvePaneSwipe', () => {
  it('moves one pane in the direction the row is pulled', () => {
    assert.deepEqual(resolvePaneSwipe({ dx: -71, elapsedMs: slow, index: 0, count: 3 }), {
      kind: 'pane',
      index: 1,
    });
    assert.deepEqual(resolvePaneSwipe({ dx: 71, elapsedMs: slow, index: 2, count: 3 }), {
      kind: 'pane',
      index: 1,
    });
  });

  it('stays for a short slow drag and completes a short flick', () => {
    assert.deepEqual(resolvePaneSwipe({ dx: -60, elapsedMs: slow, index: 0, count: 3 }), {
      kind: 'stay',
    });
    assert.deepEqual(resolvePaneSwipe({ dx: -30, elapsedMs: 50, index: 0, count: 3 }), {
      kind: 'pane',
      index: 1,
    });
    assert.deepEqual(resolvePaneSwipe({ dx: -12, elapsedMs: 5, index: 0, count: 3 }), {
      kind: 'stay',
    });
  });

  it('reaches the sidebar from the first pane and stops at the last', () => {
    assert.deepEqual(resolvePaneSwipe({ dx: 90, elapsedMs: slow, index: 0, count: 3 }), {
      kind: 'sidebar',
    });
    assert.deepEqual(resolvePaneSwipe({ dx: -90, elapsedMs: slow, index: 2, count: 3 }), {
      kind: 'stay',
    });
  });

  it('reaches the sidebar with no panes at all', () => {
    assert.deepEqual(resolvePaneSwipe({ dx: 90, elapsedMs: slow, index: 0, count: 0 }), {
      kind: 'sidebar',
    });
  });
});

describe('paneSwipeOffset', () => {
  it('follows the finger toward a neighbour and resists at either end', () => {
    assert.equal(paneSwipeOffset(-40, { index: 0, count: 2 }), -40);
    assert.equal(paneSwipeOffset(-40, { index: 1, count: 2 }), -10);
    assert.equal(paneSwipeOffset(40, { index: 0, count: 2 }), 10);
  });
});
