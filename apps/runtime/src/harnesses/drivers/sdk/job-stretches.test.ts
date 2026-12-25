import assert from 'node:assert/strict';
import test from 'node:test';

import {
  beginWork,
  cutOffWork,
  endWork,
  isWorking,
  resumeWork,
  sameStretches,
} from './job-stretches.js';

test('a job that goes back to work gets a new stretch, so its idle time is never counted', () => {
  const finished = endWork(beginWork(1_000), 2_000);
  const resumed = resumeWork(finished, 9_000);
  assert.equal(isWorking(finished), false);
  assert.equal(isWorking(resumed), true);
  assert.equal(resumeWork(resumed, 9_500), resumed);
  assert.deepEqual(endWork(resumed, 9_100), [
    { state: 'ended', startedAt: 1_000, endedAt: 2_000 },
    { state: 'ended', startedAt: 9_000, endedAt: 9_100 },
  ]);
});

test('the first recorded end stands', () => {
  const finished = endWork(beginWork(1_000), 2_000);
  assert.equal(endWork(finished, 5_000), finished);
  assert.equal(cutOffWork(finished, 5_000), finished);
  const cutOff = cutOffWork(beginWork(1_000), 1_500);
  assert.equal(endWork(cutOff, 5_000), cutOff);
});

test('an end nobody recorded is unknown, never invented', () => {
  assert.deepEqual(endWork(beginWork(1_000), null), [
    { state: 'endUnknown', startedAt: 1_000, lastSeenAt: null },
  ]);
  assert.deepEqual(cutOffWork(beginWork(null), 1_500), [
    { state: 'endUnknown', startedAt: null, lastSeenAt: 1_500 },
  ]);
});

test('stretches are the same only when every state and time is', () => {
  const at = (endedAt: number) => endWork(beginWork(1_000), endedAt);
  assert.equal(sameStretches(at(2_000), at(2_000)), true);
  assert.equal(sameStretches(at(2_000), at(2_001)), false);
  assert.equal(sameStretches(at(2_000), cutOffWork(beginWork(1_000), 2_000)), false);
  assert.equal(sameStretches(at(2_000), resumeWork(at(2_000), 3_000)), false);
});
