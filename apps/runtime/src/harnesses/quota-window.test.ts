import assert from 'node:assert/strict';
import test from 'node:test';

import type { QuotaBucket } from '@isagi/shared/contracts';

import {
  calendarMonthWindowMinutes,
  clampQuotaPercent,
  classifyQuotaWindowMinutes,
  compareQuotaBucketsByLength,
} from './quota-window.js';

test('classifyQuotaWindowMinutes classifies 5h, weekly, monthly, custom, and missing lengths', () => {
  assert.deepEqual(classifyQuotaWindowMinutes(300), {
    window: '5h',
    windowMinutes: 300,
    label: '5-hour',
  });
  assert.deepEqual(classifyQuotaWindowMinutes(295), {
    window: '5h',
    windowMinutes: 295,
    label: '5-hour',
  });
  assert.deepEqual(classifyQuotaWindowMinutes(10_080), {
    window: 'weekly',
    windowMinutes: 10_080,
    label: 'Weekly',
  });
  assert.deepEqual(classifyQuotaWindowMinutes(43_200), {
    window: 'monthly',
    windowMinutes: 43_200,
    label: 'Monthly',
  });
  assert.deepEqual(classifyQuotaWindowMinutes(28 * 1_440), {
    window: 'monthly',
    windowMinutes: 40_320,
    label: 'Monthly',
  });
  assert.deepEqual(classifyQuotaWindowMinutes(31 * 1_440), {
    window: 'monthly',
    windowMinutes: 44_640,
    label: 'Monthly',
  });
  assert.deepEqual(classifyQuotaWindowMinutes(4_320), {
    window: 'other',
    windowMinutes: 4_320,
    label: '3-day',
  });
  assert.deepEqual(classifyQuotaWindowMinutes(720), {
    window: 'other',
    windowMinutes: 720,
    label: '12-hour',
  });
  assert.deepEqual(classifyQuotaWindowMinutes(45), {
    window: 'other',
    windowMinutes: 45,
    label: '45-minute',
  });
  assert.deepEqual(classifyQuotaWindowMinutes(null), {
    window: 'other',
    windowMinutes: null,
    label: 'Limit',
  });
  assert.deepEqual(classifyQuotaWindowMinutes(0), {
    window: 'other',
    windowMinutes: null,
    label: 'Limit',
  });
  assert.deepEqual(classifyQuotaWindowMinutes(-10), {
    window: 'other',
    windowMinutes: null,
    label: 'Limit',
  });
});

test('calendarMonthWindowMinutes computes exact calendar month length back from resetsAt', () => {
  assert.equal(calendarMonthWindowMinutes('2027-02-01T00:00:00.000Z'), 31 * 1_440);
  assert.equal(calendarMonthWindowMinutes('2027-03-01T00:00:00.000Z'), 28 * 1_440);
  assert.equal(calendarMonthWindowMinutes('2028-03-01T00:00:00.000Z'), 29 * 1_440);
  assert.equal(calendarMonthWindowMinutes('2027-05-01T00:00:00.000Z'), 30 * 1_440);
  assert.equal(calendarMonthWindowMinutes('2027-03-31T12:00:00.000Z'), 31 * 1_440);
  assert.equal(calendarMonthWindowMinutes(null), null);
  assert.equal(calendarMonthWindowMinutes('not-a-date'), null);
});

test('clampQuotaPercent preserves fractional precision within [0, 100]', () => {
  assert.equal(clampQuotaPercent(12.345), 12.345);
  assert.equal(clampQuotaPercent(-5), 0);
  assert.equal(clampQuotaPercent(105.4), 100);
  assert.equal(clampQuotaPercent(Number.NaN), 0);
});

test('compareQuotaBucketsByLength sorts shortest to longest with null last', () => {
  const mk = (
    id: string,
    window: QuotaBucket['window'],
    windowMinutes: number | null,
  ): QuotaBucket => ({
    id,
    label: id,
    window,
    windowMinutes,
    usedPercent: 10,
    resetsAt: null,
  });
  const sorted = [
    mk('unknown', 'other', null),
    mk('monthly', 'monthly', 43_200),
    mk('3d', 'other', 4_320),
    mk('5h', '5h', 300),
    mk('weekly', 'weekly', 10_080),
  ].sort(compareQuotaBucketsByLength);
  assert.deepEqual(
    sorted.map((b) => b.id),
    ['5h', '3d', 'weekly', 'monthly', 'unknown'],
  );
});
