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
                  {
                    window: '5h',
                    remaining_fraction: 0.72,
                    reset_time: '2026-12-13T23:00:00.000Z',
                  },
                  {
                    window: 'weekly',
                    remaining_fraction: 0.4,
                    reset_time: '2026-12-20T00:00:00.000Z',
                  },
                ],
              },
              {
                label: 'Claude and GPT models',
                buckets: [
                  {
                    window: '5h',
                    remaining_fraction: 0.15,
                    reset_time: '2026-12-13T23:00:00.000Z',
                  },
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
    assert.ok(Math.abs((snap.groups[0]?.buckets[0]?.usedPercent ?? 0) - 28) < 1e-9);
    assert.equal(snap.groups[0]?.buckets[0]?.windowMinutes, 300);
    assert.ok(Math.abs((snap.groups[0]?.buckets[1]?.usedPercent ?? 0) - 60) < 1e-9);
    assert.equal(snap.groups[0]?.buckets[1]?.windowMinutes, 10_080);
    assert.equal(snap.groups[1]?.id, 'claude_gpt');
    assert.ok(Math.abs((snap.groups[1]?.buckets[0]?.usedPercent ?? 0) - 85) < 1e-9);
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

describe('Antigravity quota bucket order', () => {
  it('orders each group 5-hour before weekly, as the CLI lists weekly first (agy usage --json)', () => {
    const snap = normalizeAntigravityUsageJson(
      {
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                name: 'Gemini Models',
                buckets: [
                  { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.84 },
                  { id: 'gemini-5h', window: '5h', remaining_fraction: 0.99 },
                ],
              },
              {
                name: 'Claude and GPT models',
                buckets: [
                  { id: '3p-weekly', window: 'weekly', remaining_fraction: 0.71 },
                  { id: '3p-5h', window: '5h', remaining_fraction: 1 },
                ],
              },
            ],
          },
        },
      },
      '2026-12-14T17:00:00.000Z',
    );
    assert.deepEqual(
      snap.groups.map((group) => [
        group.id,
        group.buckets.map((b) => [b.window, b.windowMinutes, Math.round(b.usedPercent)]),
      ]),
      [
        [
          'gemini',
          [
            ['5h', 300, 1],
            ['weekly', 10_080, 16],
          ],
        ],
        [
          'claude_gpt',
          [
            ['5h', 300, 0],
            ['weekly', 10_080, 29],
          ],
        ],
      ],
    );
  });

  it('maps unknown window names to other with null windowMinutes and keeps missing reset_time null', () => {
    const snap = normalizeAntigravityUsageJson(
      {
        command: {
          data: {
            groups: [
              {
                name: 'Gemini Models',
                buckets: [
                  { window: 'daily', remaining_fraction: 0.255 },
                  { window: '5h', remaining_fraction: 0.9 },
                ],
              },
            ],
          },
        },
      },
      '2026-12-14T17:00:00.000Z',
    );
    assert.equal(snap.groups[0]?.buckets.length, 2);
    assert.equal(snap.groups[0]?.buckets[0]?.window, '5h');
    assert.equal(snap.groups[0]?.buckets[0]?.resetsAt, null);
    assert.equal(snap.groups[0]?.buckets[1]?.window, 'other');
    assert.equal(snap.groups[0]?.buckets[1]?.windowMinutes, null);
    assert.equal(snap.groups[0]?.buckets[1]?.label, 'daily');
    assert.ok(Math.abs((snap.groups[0]?.buckets[1]?.usedPercent ?? 0) - 74.5) < 1e-9);
  });
});
