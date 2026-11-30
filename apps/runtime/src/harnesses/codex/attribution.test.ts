import assert from 'node:assert/strict';
import test from 'node:test';

import type { Incarnation } from '../incarnation.js';
import { attributeCodexRecords, type SessionStartBoundary } from './attribution.js';
import type { CodexRolloutRecord } from './interrupts.js';

test('a record belongs to the execution of the latest SessionStart at or before it', () => {
  const sessionStarts = [boundary('pty:1', 1), boundary('pty:2', 11)];
  assert.deepEqual(attributed([5, 12], sessionStarts), ['pty:1', 'pty:2']);
});

test('a record before every SessionStart is unattributed', () => {
  assert.deepEqual(attributed([0.5, 5], [boundary('pty:1', 1)]), [null, 'pty:1']);
});

test('a SessionStart with no execution marker attributes its records to nothing', () => {
  assert.deepEqual(attributed([5], [boundary(null, 1)]), [null]);
});

test('a record without a usable timestamp is unattributed', () => {
  const records: CodexRolloutRecord[] = [
    { seq: 0, recordedAt: '', entry: { type: 'event_msg', payload: {} } },
    { seq: 1, recordedAt: 'not a time', entry: { type: 'event_msg', payload: {} } },
  ];
  const result = attributeCodexRecords({ records, sessionStarts: [boundary('pty:1', 1)] });
  assert.deepEqual(
    result.map((record) => record.incarnation),
    [null, null],
  );
});

function attributed(times: readonly number[], sessionStarts: readonly SessionStartBoundary[]) {
  const records = times.map((time, seq) => ({
    seq,
    recordedAt: at(time),
    entry: { type: 'event_msg', payload: {} },
  }));
  return attributeCodexRecords({ records, sessionStarts }).map((record) => record.incarnation);
}

function boundary(incarnation: Incarnation | null, seconds: number): SessionStartBoundary {
  return { incarnation, recordedAt: at(seconds) };
}

function at(seconds: number) {
  return new Date(Date.UTC(2026, 6, 9) + seconds * 1000).toISOString();
}
