/** OpenCode readiness: a root `idle` followed by 3 s with no line (program design §4.5, P2-A2). */
import assert from 'node:assert/strict';
import test from 'node:test';

import { fixtureReports, linesThrough } from '../../capture-fixtures.js';
import type { RecordedReport } from '../../contract.js';
import { ignoreOpenCodeSessionRecord, openCodeReadiness } from './readiness.js';

const settled = { pendingLoss: 0, capturedAt: '2100-01-01T00:00:00.000Z' };

test('cold start (captured): ready at the first report + 3 s', () => {
  const lines = fixtureReports('opencode', 'cold-start');
  assert.equal(lines[0]?.receivedAt, '2026-11-30T22:54:36.818Z');
  assert.deepEqual(openCodeReadiness(lines, settled), { readyAt: '2026-11-30T22:54:39.818Z' });
});

test('resume start with -s (captured): the same rule', () => {
  const lines = fixtureReports('opencode', 'resume-start');
  assert.deepEqual(openCodeReadiness(lines, settled), { readyAt: '2026-11-30T23:43:37.460Z' });
});

test('undecided while the window is open: recheck at its end; a live capture after it settles it', () => {
  const first = linesThrough(fixtureReports('opencode', 'cold-start'), '2026-11-30T22:54:36.818Z');
  assert.deepEqual(
    openCodeReadiness(first, { pendingLoss: 0, capturedAt: '2026-11-30T22:54:38.000Z' }),
    { readyAt: null, recheckAt: '2026-11-30T22:54:39.818Z' },
  );
  assert.deepEqual(
    openCodeReadiness(first, { pendingLoss: 0, capturedAt: '2026-11-30T22:54:39.818Z' }),
    { readyAt: '2026-11-30T22:54:39.818Z' },
  );
  assert.deepEqual(
    openCodeReadiness(first, { pendingLoss: 2, capturedAt: '2026-11-30T22:54:45.000Z' }),
    { readyAt: null, recheckAt: '2026-11-30T22:54:39.818Z' },
  );
  assert.deepEqual(openCodeReadiness([], settled), { readyAt: null });
});

const report = (receivedAt: string, payload: string): RecordedReport => ({
  receivedAt,
  line: { _tag: 'Report', payload },
});

test('synthetic: any line in the window restarts it; per-session reports are never candidates', () => {
  const lines = [
    report('2026-01-01T00:00:00.000Z', 'state=idle:app=opencode'),
    report('2026-01-01T00:00:01.000Z', 'state=idle:id=ses_a:app=opencode'),
    report('2026-01-01T00:00:02.000Z', 'state=working:app=opencode'),
    report('2026-01-01T00:00:02.500Z', 'state=idle:app=opencode'),
  ];
  assert.deepEqual(openCodeReadiness(lines, settled), { readyAt: '2026-01-01T00:00:05.500Z' });
  assert.deepEqual(openCodeReadiness(lines.slice(0, 2), settled), { readyAt: null });
  assert.deepEqual(
    openCodeReadiness(
      [...lines, { receivedAt: '2026-01-01T00:00:04.000Z', line: { _tag: 'Gap', lost: 1 } }],
      settled,
    ),
    { readyAt: null },
  );
});

test('per-session reports (id=) are ignored by the observer', () => {
  assert.equal(ignoreOpenCodeSessionRecord({ state: 'working', id: 'ses_a' }), true);
  assert.equal(ignoreOpenCodeSessionRecord({ state: 'working' }), false);
});
