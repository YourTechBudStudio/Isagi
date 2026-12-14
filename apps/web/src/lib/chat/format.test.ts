import assert from 'node:assert/strict';
import { test } from 'node:test';

import { formatCost, formatTokens } from './format.js';

test('formatTokens', () => {
  assert.deepEqual([812, 1_234, 12_345, 1_234_567].map(formatTokens), [
    '812',
    '1.2k',
    '12k',
    '1.2M',
  ]);
});

test('formatCost', () => {
  assert.deepEqual([0, 0.004, 0.42, 12.8].map(formatCost), ['$0.00', '<$0.01', '$0.42', '$12.80']);
});
