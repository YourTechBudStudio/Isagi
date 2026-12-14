import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { Effect } from 'effect';

import { normalizeAntigravityUsageJson, readAntigravityQuotaWith } from './quota.js';

describe('Antigravity quota reader', () => {
  it('normalizes Gemini Models and Claude and GPT models using (1 - remaining_fraction) * 100', () => {
    const snap = normalizeAntigravityUsageJson(
      {
        command: {
          data: {
            plan: 'Google AI Ultra',
            groups: [
              {
                label: 'Gemini Models',
                buckets: [
                  { window: '5h', remaining_fraction: 0.72, reset_time: '2026-12-13T23:00:00.000Z' },
                  { window: 'weekly', remaining_fraction: 0.4, reset_time: '2026-12-20T00:00:00.000Z' },
                ],
              },
              {
                label: 'Claude and GPT models',
                buckets: [
                  { window: '5h', remaining_fraction: 0.15, reset_time: '2026-12-13T23:00:00.000Z' },
                ],
              },
            ],
          },
        },
      },
      '2026-12-13T19:00:00.000Z',
    );
    assert.equal(snap.harness, 'antigravity');
    assert.equal(snap.status, 'ok');
    assert.equal(snap.planLabel, 'Google AI Ultra');
    assert.equal(snap.sourceLabel, 'Antigravity CLI');
    assert.equal(snap.groups.length, 2);
    assert.equal(snap.groups[0]?.id, 'gemini');
    assert.equal(snap.groups[0]?.buckets[0]?.usedPercent, 28);
    assert.equal(snap.groups[0]?.buckets[1]?.usedPercent, 60);
    assert.equal(snap.groups[1]?.id, 'claude_gpt');
    assert.equal(snap.groups[1]?.buckets[0]?.usedPercent, 85);
  });

  it('executes agy usage --json and parses stdout', async () => {
    const reader = readAntigravityQuotaWith(
      () =>
        Effect.succeed(
          JSON.stringify({
            command: {
              data: {
                groups: [
                  {
                    label: 'Gemini Models',
                    buckets: [{ window: '5h', remaining_fraction: 0.5, reset_time: null }],
                  },
                ],
              },
            },
          }),
        ),
      () => Effect.succeed('/usr/local/bin/agy'),
    );
    const snap = await Effect.runPromise(reader({ PATH: '/usr/local/bin' }));
    assert.equal(snap.status, 'ok');
    assert.equal(snap.groups[0]?.buckets[0]?.usedPercent, 50);
  });
});
