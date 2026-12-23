import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { QuotaBucket } from '@isagi/shared/contracts';

import { formatQuotaMoment } from '../../copy/quotas.js';
import { pillWindows, quotaWindowView } from './window-view.js';

const NOW = Date.parse('2026-12-01T10:00:00.000Z');
const HOUR = 3_600_000;
const FETCHED = new Date(NOW).toISOString();

const bucket = (
  window: QuotaBucket['window'],
  usedPercent: number,
  hoursLeft: number | null,
  windowMinutes: number | null = { '5h': 300, weekly: 10_080, monthly: 43_200, other: null }[
    window
  ],
  id: string = window,
): QuotaBucket => ({
  id,
  label: id,
  window,
  windowMinutes,
  usedPercent,
  resetsAt: hoursLeft === null ? null : new Date(NOW + hoursLeft * HOUR).toISOString(),
});
const view = (input: QuotaBucket, stale = false, now = NOW) =>
  quotaWindowView(input, FETCHED, now, { stale });

describe('quota window', () => {
  test('slots follow the kind of window, and only a known length gets a marker', () => {
    assert.deepEqual(view(bucket('5h', 10, 2)).slots, ['1h', '2h', '3h', '4h', '5h']);
    assert.equal(view(bucket('weekly', 10, 60)).slots?.length, 7);
    assert.equal(view(bucket('monthly', 10, 200)).slots?.length, 30);
    assert.equal(view(bucket('monthly', 10, 200, 28 * 1_440)).slots?.length, 28);
    const daily = view(bucket('other', 40, 12, 1_440));
    assert.equal(daily.slots, null);
    assert.equal(daily.elapsed, 0.5);
    assert.match(daily.sentence ?? '', /^Lasts\. Lands around 80%\.$/);
    const budget = view(bucket('other', 40, 12));
    assert.equal(budget.slots, null);
    assert.equal(budget.elapsed, null);
    assert.equal(budget.sentence, null);
  });

  test('the sentence says where it is heading', () => {
    assert.equal(view(bucket('5h', 62, 1.8)).sentence, 'On pace. Lands around 97%.');
    assert.equal(view(bucket('5h', 18, 2.9)).sentence, 'Lasts. Lands around 43%.');
    assert.equal(view(bucket('5h', 0, 2)).sentence, 'Not used yet.');
    assert.equal(view(bucket('5h', 30, 4.9)).sentence, null, 'too early to say');
    assert.equal(
      view(bucket('5h', 100, 0.7)).sentence,
      `Used up. Back ${formatQuotaMoment(NOW + 0.7 * HOUR, NOW)}.`,
    );
    const weekly = view(bucket('weekly', 81, 42.47));
    assert.match(weekly.sentence ?? '', /^Runs out around .+, about 1\dh before the reset\.$/);
    assert.ok(weekly.runsOutAt !== null);
    assert.equal(weekly.tone, 'caution');
  });

  test('above 90% and on pace is amber without claiming it runs out', () => {
    const low = view(bucket('5h', 92, 0.1));
    assert.equal(low.tone, 'caution');
    assert.equal(low.sentence, 'On pace, but only 8% left.');
    assert.equal(low.runsOutAt, null);
    assert.equal(view(bucket('other', 95, null)).sentence, 'Only 5% left.');
  });

  test('an old reading keeps its tone and drops the prediction', () => {
    const stale = view(bucket('weekly', 81, 42.47), true);
    assert.equal(stale.tone, 'caution');
    assert.equal(stale.sentence, null);
    assert.equal(stale.runsOutAt, null);
  });

  test('time moves the marker without another read, and a passed reset says so', () => {
    const input = bucket('5h', 40, 2.5);
    assert.equal(view(input).elapsed, 0.5);
    assert.equal(view(input, false, NOW + HOUR).elapsed, 0.7);
    const passed = view(input, false, NOW + 3 * HOUR);
    assert.equal(passed.sentence, 'Reset since this reading.');
    assert.equal(passed.elapsed, null);
    assert.equal(passed.reset, null);
  });
});

describe('pill windows', () => {
  const ids = (...buckets: QuotaBucket[]) =>
    pillWindows(buckets.map((item) => view(item))).map((window) => window.id);

  test('up to two are all shown', () => {
    assert.deepEqual(ids(bucket('monthly', 37, 300)), ['monthly']);
    assert.deepEqual(ids(bucket('5h', 9, 3), bucket('weekly', 22, 60)), ['5h', 'weekly']);
  });

  test('three or more: the shortest, then the most at risk of the rest', () => {
    assert.deepEqual(
      ids(bucket('5h', 9, 3), bucket('weekly', 22, 60), bucket('monthly', 31, 210)),
      ['5h', 'monthly'],
    );
    // Lower use, but heading past its limit.
    assert.deepEqual(
      ids(bucket('monthly', 60, 100), bucket('weekly', 50, 120), bucket('5h', 9, 3)),
      ['5h', 'weekly'],
    );
  });
});
