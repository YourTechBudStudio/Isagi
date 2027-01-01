import assert from 'node:assert/strict';
import test from 'node:test';

import type { SurfaceLayoutNode } from '@isagi/shared/contracts';

import { paneReadingOrder } from '../surface-geometry.js';

const leaf = (paneId: number): SurfaceLayoutNode => ({
  kind: 'leaf',
  nodeId: `leaf-${paneId}`,
  paneId,
  collapsed: false,
});

test('panes read across and down the split, whatever their ids', () => {
  const layout: SurfaceLayoutNode = {
    kind: 'split',
    nodeId: 'root',
    axis: 'column',
    sizing: 'auto',
    weights: [0.5, 0.5],
    children: [
      {
        kind: 'split',
        nodeId: 'top',
        axis: 'row',
        sizing: 'auto',
        weights: [0.5, 0.5],
        children: [leaf(9), leaf(2)],
      },
      leaf(5),
    ],
  };
  assert.deepEqual(paneReadingOrder(layout), [9, 2, 5]);
  assert.deepEqual(paneReadingOrder(null), []);
});
