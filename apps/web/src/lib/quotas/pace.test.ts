import assert from 'node:assert/strict';
import test from 'node:test';

import { evaluateQuotaPace, formatQuotaDisplayPercent } from './pace.js';

const HOUR = 3_600_000;
const MINUTE = 60_000;

test('formatQuotaDisplayPercent never rounds < 100 up to 100', () => {
  assert.equal(formatQuotaDisplayPercent(0), 0);
  assert.equal(formatQuotaDisplayPercent(12.4), 12);
  assert.equal(formatQuotaDisplayPercent(12.6), 13);
  assert.equal(formatQuotaDisplayPercent(99.1), 99);
  assert.equal(formatQuotaDisplayPercent(99.9), 99);
  assert.equal(formatQuotaDisplayPercent(100), 100);
  assert.equal(formatQuotaDisplayPercent(105), 100);
});

test('evaluateQuotaPace handles 90% and 100% boundaries exactly', () => {
  const start = Date.parse('2026-12-23T10:00:00.000Z');
  const resetsAt = new Date(start + 5 * HOUR).toISOString();
  const fetchedAt = new Date(start + 4.5 * HOUR).toISOString(); // 90% elapsed
  const now = Date.parse(fetchedAt);

  // Exactly 90% at 90% elapsed → projected exactly 100% → normal (not amber)
  const at90 = evaluateQuotaPace({ usedPercent: 90, windowMinutes: 300, resetsAt }, fetchedAt, now);
  assert.equal(at90.tone, 'normal');
  assert.equal(at90.projectedPercentAtReset, 100);
  assert.equal(at90.projectedRunOutAt, null);

  // Strictly above 90% (90.1%) at 95% elapsed (on pace: projected ~94.8%) → amber
  const above90 = evaluateQuotaPace(
    { usedPercent: 90.1, windowMinutes: 300, resetsAt },
    new Date(start + 4.75 * HOUR).toISOString(),
    start + 4.75 * HOUR,
  );
  assert.equal(above90.tone, 'caution');
  assert.equal(above90.projectedRunOutAt, null);

  // 99.6% → caution, displayPercent stays 99
  const almostFull = evaluateQuotaPace(
    { usedPercent: 99.6, windowMinutes: 300, resetsAt },
    fetchedAt,
    now,
  );
  assert.equal(almostFull.tone, 'caution');
  assert.equal(almostFull.displayPercent, 99);

  // 100% → danger (red)
  const full = evaluateQuotaPace(
    { usedPercent: 100, windowMinutes: 300, resetsAt },
    fetchedAt,
    now,
  );
  assert.equal(full.tone, 'danger');
  assert.equal(full.displayPercent, 100);
  assert.equal(full.projectedRunOutAt, null);
});

test('evaluateQuotaPace suppresses projection and pace amber in first tenth, applies at exactly 0.1', () => {
  const start = Date.parse('2026-12-23T10:00:00.000Z');
  const resetsAt = new Date(start + 5 * HOUR).toISOString(); // 300 min

  // 9% elapsed (27 min), 50% used → suppressed
  const early = evaluateQuotaPace(
    { usedPercent: 50, windowMinutes: 300, resetsAt },
    new Date(start + 27 * MINUTE).toISOString(),
    start + 27 * MINUTE,
  );
  assert.equal(early.tone, 'normal');
  assert.equal(early.projectedPercentAtReset, null);
  assert.equal(early.projectedRunOutAt, null);

  // 9% elapsed, 95% used → above-90% amber still applies, no projection
  const earlyHigh = evaluateQuotaPace(
    { usedPercent: 95, windowMinutes: 300, resetsAt },
    new Date(start + 27 * MINUTE).toISOString(),
    start + 27 * MINUTE,
  );
  assert.equal(earlyHigh.tone, 'caution');
  assert.equal(earlyHigh.projectedPercentAtReset, null);

  // Exactly 10% elapsed (30 min), 20% used → projected 200% → caution + run-out around 12:30
  const atTenth = evaluateQuotaPace(
    { usedPercent: 20, windowMinutes: 300, resetsAt },
    new Date(start + 30 * MINUTE).toISOString(),
    start + 30 * MINUTE,
  );
  assert.equal(atTenth.tone, 'caution');
  assert.equal(atTenth.elapsedFraction, 0.1);
  assert.equal(atTenth.projectedPercentAtReset, 200);
  assert.equal(atTenth.projectedRunOutAt, Date.parse('2026-12-23T12:30:00.000Z'));
});

test('evaluateQuotaPace uses fetchedAt (not now) for rate and omits past or post-reset rounded times', () => {
  const start = Date.parse('2026-12-23T10:00:00.000Z');
  const resetsAt = new Date(start + 5 * HOUR).toISOString(); // 15:00
  const fetchedAt = new Date(start + 1 * HOUR).toISOString(); // 11:00 (20% elapsed)

  // At fetchedAt 11:00, 50% used → raw run-out 12:00. Now is 13:00 (stale reading by 2h).
  // Tone stays caution (rate computed at fetchedAt, not now), but rounded run-out 12:00 <= now is omitted.
  const stale = evaluateQuotaPace(
    { usedPercent: 50, windowMinutes: 300, resetsAt },
    fetchedAt,
    start + 3 * HOUR,
  );
  assert.equal(stale.tone, 'caution');
  assert.equal(stale.projectedPercentAtReset, 250);
  assert.equal(stale.projectedRunOutAt, null);

  // Raw run-out 14:50 rounds to 15:00 (=== resetsAt) → omitted, tone stays caution
  const nearReset = evaluateQuotaPace(
    { usedPercent: 50, windowMinutes: 300, resetsAt },
    new Date(start + 145 * MINUTE).toISOString(),
    start + 145 * MINUTE,
  );
  assert.equal(nearReset.tone, 'caution');
  assert.equal(nearReset.projectedRunOutAt, null);
});

test('evaluateQuotaPace handles passed reset, zero percent, missing length/reset, and future window', () => {
  const start = Date.parse('2026-12-23T10:00:00.000Z');
  const resetsAt = new Date(start + 5 * HOUR).toISOString();

  // Passed reset → no projection, no pace color
  const passed = evaluateQuotaPace(
    { usedPercent: 60, windowMinutes: 300, resetsAt },
    new Date(start + 1 * HOUR).toISOString(),
    start + 6 * HOUR,
  );
  assert.equal(passed.resetPassed, true);
  assert.equal(passed.tone, 'normal');
  assert.equal(passed.projectedPercentAtReset, null);

  // Zero percent at 50% elapsed
  const zero = evaluateQuotaPace(
    { usedPercent: 0, windowMinutes: 300, resetsAt },
    new Date(start + 2.5 * HOUR).toISOString(),
    start + 2.5 * HOUR,
  );
  assert.equal(zero.tone, 'normal');
  assert.equal(zero.projectedPercentAtReset, 0);
  assert.equal(zero.projectedRunOutAt, null);

  // Missing windowMinutes
  const unknownLength = evaluateQuotaPace(
    { usedPercent: 75, windowMinutes: null, resetsAt },
    new Date(start + 1 * HOUR).toISOString(),
    start + 1 * HOUR,
  );
  assert.equal(unknownLength.tone, 'normal');
  assert.equal(unknownLength.projectedPercentAtReset, null);

  // Missing resetsAt
  const noReset = evaluateQuotaPace(
    { usedPercent: 75, windowMinutes: 300, resetsAt: null },
    new Date(start + 1 * HOUR).toISOString(),
    start + 1 * HOUR,
  );
  assert.equal(noReset.tone, 'normal');
  assert.equal(noReset.projectedPercentAtReset, null);

  // Reset further away than window length (fetchedAt before windowStart)
  const beforeStart = evaluateQuotaPace(
    { usedPercent: 50, windowMinutes: 300, resetsAt },
    new Date(start - 10 * MINUTE).toISOString(),
    start - 10 * MINUTE,
  );
  assert.equal(beforeStart.tone, 'normal');
  assert.equal(beforeStart.elapsedFraction, 0);
  assert.equal(beforeStart.projectedPercentAtReset, null);
});
