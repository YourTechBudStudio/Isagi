import assert from 'node:assert/strict';
import { test } from 'node:test';

import { formatCost, formatMessageTime, formatTokens, formatWindowShare } from './format.js';

test('formatTokens', () => {
  assert.deepEqual([812, 1_234, 6_000, 12_345, 1_000_000, 1_234_567].map(formatTokens), [
    '812',
    '1.2k',
    '6k',
    '12k',
    '1M',
    '1.2M',
  ]);
});

test('formatWindowShare', () => {
  assert.deepEqual(
    [0, 400, 84_000, 250_000].map((tokens) => formatWindowShare(tokens, 200_000)),
    ['0%', '<1%', '42%', '100%'],
  );
});

test('formatCost', () => {
  assert.deepEqual([0, 0.004, 0.42, 12.8].map(formatCost), ['$0.00', '<$0.01', '$0.42', '$12.80']);
});

test('formatMessageTime formats today, yesterday, and earlier dates through the copy layer', () => {
  const now = new Date(2026, 11, 15, 15, 0, 0).getTime();
  const sameDay = new Date(2026, 11, 15, 14, 41, 0).getTime();
  const yesterday = new Date(2026, 11, 14, 18, 1, 0).getTime();
  const earlier = new Date(2026, 11, 10, 9, 15, 0).getTime();

  assert.match(formatMessageTime(sameDay, now), /^today at /);
  assert.match(formatMessageTime(yesterday, now), /^yesterday at /);
  assert.match(formatMessageTime(earlier, now), / at /);
  assert.doesNotMatch(formatMessageTime(earlier, now), /^(today|yesterday) at /);
});
