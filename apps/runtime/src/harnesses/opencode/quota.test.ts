import assert from 'node:assert/strict';
import test from 'node:test';

import { Effect, Exit } from 'effect';

import { QuotaUnavailable } from '../contract.js';
import { normalizeOpenCodeUsageLimits, readOpenCodeQuotaWith } from './quota.js';

const NOW = '2026-12-18T10:00:00.000Z';

test('normalizeOpenCodeUsageLimits maps Go (5h/weekly/monthly) and positive budgets', () => {
  const snap = normalizeOpenCodeUsageLimits(
    {
      location: { directory: '/work' },
      data: {
        workspace: { id: 'wrk_1', name: 'Default', usageURL: 'https://example.invalid' },
        go: {
          rolling: { percent: 42.4, limited: false, resetsAt: 1798761600000 },
          weekly: { percent: 78.6, limited: false, resetsAt: 1799000000000 },
          monthly: { percent: 15, limited: false, resetsAt: 1800000000000 },
        },
        budgets: [
          {
            id: 'rule_1',
            limit: 100,
            spent: 25.4,
            coverage: 'all',
            models: [],
            vendors: [],
            resetsAt: 1798761600000,
          },
          {
            id: 'rule_zero',
            limit: 0,
            spent: 10,
            coverage: 'all',
            models: [],
            vendors: [],
            resetsAt: 1798761600000,
          },
        ],
      },
    },
    NOW,
  );

  assert.equal(snap.harness, 'opencode');
  assert.equal(snap.status, 'ok');
  assert.equal(snap.planLabel, 'Go');
  assert.equal(snap.sourceLabel, 'OpenCode CLI');
  assert.equal(snap.groups.length, 2);
  assert.equal(snap.groups[0]?.id, 'opencode_go');
  assert.deepEqual(
    snap.groups[0]?.buckets.map((b) => [b.window, b.windowMinutes, b.usedPercent]),
    [
      ['5h', 300, 42.4],
      ['weekly', 10_080, 78.6],
      ['monthly', 31 * 1_440, 15],
    ],
  );
  assert.equal(snap.groups[1]?.id, 'opencode_budgets');
  assert.equal(snap.groups[1]?.buckets.length, 1);
  assert.equal(snap.groups[1]?.buckets[0]?.window, 'other');
  assert.equal(snap.groups[1]?.buckets[0]?.windowMinutes, null);
  assert.equal(snap.groups[1]?.buckets[0]?.usedPercent, 25.4);
});

test('normalizeOpenCodeUsageLimits returns unavailable for data: null or empty meters', () => {
  const nullData = normalizeOpenCodeUsageLimits({ data: null }, NOW);
  assert.equal(nullData.status, 'unavailable');
  assert.equal(nullData.sourceLabel, 'OpenCode CLI');
  assert.deepEqual(nullData.groups, []);

  const emptyMeters = normalizeOpenCodeUsageLimits(
    { data: { workspace: { id: 'wrk_1', name: 'Default' }, budgets: [] } },
    NOW,
  );
  assert.equal(emptyMeters.status, 'unavailable');
  assert.equal(emptyMeters.planLabel, null);
  assert.deepEqual(emptyMeters.groups, []);

  // Workspace budgets without Go do not turn the workspace name into a plan label.
  const workspaceOnly = normalizeOpenCodeUsageLimits(
    {
      data: {
        workspace: { id: 'wrk_1', name: 'Default' },
        budgets: [{ id: 'rule_1', limit: 100, spent: 0, coverage: 'all', models: [], vendors: [] }],
      },
    },
    NOW,
  );
  assert.equal(workspaceOnly.status, 'ok');
  assert.equal(workspaceOnly.planLabel, null);
  assert.equal(workspaceOnly.groups[0]?.buckets[0]?.label, 'Workspace budget');
});

test('readOpenCodeQuotaWith handles executable_not_found, parse_failed, and probe_failed', async () => {
  const missing = readOpenCodeQuotaWith(
    () => Effect.succeed('{}'),
    () => Effect.fail(new Error('ENOENT')),
  );
  const missingExit = await Effect.runPromiseExit(missing({ PATH: '/bin' }));
  assert.ok(Exit.isFailure(missingExit));
  const missingErr = missingExit.cause.reasons.find((r) => r._tag === 'Fail')
    ?.error as QuotaUnavailable;
  assert.equal(missingErr.reason, 'executable_not_found');

  const badJson = readOpenCodeQuotaWith(
    () => Effect.succeed('{bad'),
    () => Effect.succeed('/usr/local/bin/opencode'),
  );
  const badJsonExit = await Effect.runPromiseExit(badJson({ PATH: '/usr/local/bin' }));
  assert.ok(Exit.isFailure(badJsonExit));
  const badJsonErr = badJsonExit.cause.reasons.find((r) => r._tag === 'Fail')
    ?.error as QuotaUnavailable;
  assert.equal(badJsonErr.reason, 'parse_failed');

  const failedProbe = readOpenCodeQuotaWith(
    () =>
      Effect.fail(
        new QuotaUnavailable({
          harness: 'opencode',
          reason: 'probe_failed',
          diagnostic: 'exit 1',
        }),
      ),
    () => Effect.succeed('/usr/local/bin/opencode'),
  );
  const failedExit = await Effect.runPromiseExit(failedProbe({ PATH: '/usr/local/bin' }));
  assert.ok(Exit.isFailure(failedExit));
  const failedErr = failedExit.cause.reasons.find((r) => r._tag === 'Fail')
    ?.error as QuotaUnavailable;
  assert.equal(failedErr.reason, 'probe_failed');
});
