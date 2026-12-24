import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { Effect, Queue, Stream } from 'effect';

import { normalizeCodexRateLimitsResponse, readCodexQuotaWith } from './quota.js';

const NOW = '2026-12-23T19:00:00.000Z';

describe('Codex quota reader', () => {
  it('normalizes primary, secondary, and distinct rateLimitsByLimitId windows', () => {
    const snap = normalizeCodexRateLimitsResponse(
      {
        rateLimits: {
          planType: 'plus',
          primary: { usedPercent: 34.5, windowDurationMins: 300, resetsAt: 1_797_200_000 },
          secondary: { usedPercent: 61.2, windowDurationMins: 10080, resetsAt: 1_797_700_000 },
        },
        rateLimitsByLimitId: {
          codex_other: {
            limitName: 'Codex Spark',
            primary: { usedPercent: 80, windowDurationMins: 300, resetsAt: 1_797_200_000 },
          },
        },
      },
      NOW,
    );
    assert.equal(snap.harness, 'codex');
    assert.equal(snap.status, 'ok');
    assert.equal(snap.planLabel, 'ChatGPT Plus');
    assert.equal(snap.sourceLabel, 'Codex App Server');
    assert.equal(snap.groups.length, 2);
    assert.equal(snap.groups[0]?.buckets[0]?.window, '5h');
    assert.equal(snap.groups[0]?.buckets[0]?.windowMinutes, 300);
    assert.equal(snap.groups[0]?.buckets[0]?.usedPercent, 34.5);
    assert.equal(snap.groups[0]?.buckets[1]?.window, 'weekly');
    assert.equal(snap.groups[0]?.buckets[1]?.windowMinutes, 10_080);
    assert.equal(snap.groups[0]?.buckets[1]?.usedPercent, 61.2);
    assert.equal(snap.groups[1]?.label, 'Codex Spark');
  });

  it('normalizes the captured 43,200-minute (30-day) primary window as Monthly, never 5-hour', () => {
    const snap = normalizeCodexRateLimitsResponse(
      {
        rateLimits: {
          planType: 'free',
          primary: { usedPercent: 3, windowDurationMins: 43_200, resetsAt: 1_799_712_000 },
          secondary: null,
        },
      },
      NOW,
    );
    assert.equal(snap.status, 'ok');
    assert.equal(snap.planLabel, 'free');
    assert.equal(snap.groups.length, 1);
    assert.deepEqual(snap.groups[0]?.buckets, [
      {
        id: 'primary',
        label: 'Monthly',
        window: 'monthly',
        windowMinutes: 43_200,
        usedPercent: 3,
        resetsAt: new Date(1_799_712_000 * 1000).toISOString(),
      },
    ]);
  });

  it('handles 5h-only, 7d-only, 30d-only, swapped slots, unknown length, and missing length', () => {
    // 5h only in secondary slot
    const fiveOnly = normalizeCodexRateLimitsResponse(
      {
        rateLimits: {
          primary: null,
          secondary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1_797_200_000 },
        },
      },
      NOW,
    );
    assert.deepEqual(
      fiveOnly.groups[0]?.buckets.map((b) => [b.window, b.windowMinutes, b.label]),
      [['5h', 300, '5-hour']],
    );

    // 7d only in primary slot
    const weekOnly = normalizeCodexRateLimitsResponse(
      {
        rateLimits: {
          primary: { usedPercent: 45, windowDurationMins: 10_080, resetsAt: 1_797_700_000 },
        },
      },
      NOW,
    );
    assert.deepEqual(
      weekOnly.groups[0]?.buckets.map((b) => [b.window, b.windowMinutes, b.label]),
      [['weekly', 10_080, 'Weekly']],
    );

    // Swapped slots: monthly in primary, 5h in secondary → sorted shortest-to-longest
    const swapped = normalizeCodexRateLimitsResponse(
      {
        rateLimits: {
          primary: { usedPercent: 10, windowDurationMins: 43_200, resetsAt: 1_799_712_000 },
          secondary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1_797_200_000 },
        },
      },
      NOW,
    );
    assert.deepEqual(
      swapped.groups[0]?.buckets.map((b) => [b.window, b.windowMinutes, b.label]),
      [
        ['5h', 300, '5-hour'],
        ['monthly', 43_200, 'Monthly'],
      ],
    );

    // 7d + 30d combination
    const weekAndMonth = normalizeCodexRateLimitsResponse(
      {
        rateLimits: {
          primary: { usedPercent: 50, windowDurationMins: 43_200, resetsAt: 1_799_712_000 },
          secondary: { usedPercent: 20, windowDurationMins: 10_080, resetsAt: 1_797_700_000 },
        },
      },
      NOW,
    );
    assert.deepEqual(
      weekAndMonth.groups[0]?.buckets.map((b) => [b.window, b.windowMinutes, b.label]),
      [
        ['weekly', 10_080, 'Weekly'],
        ['monthly', 43_200, 'Monthly'],
      ],
    );

    // Unknown length (3 days = 4,320m) and missing length → both 'other', sorted with null last
    const customAndMissing = normalizeCodexRateLimitsResponse(
      {
        rateLimits: {
          primary: { usedPercent: 15, resetsAt: null },
          secondary: { usedPercent: 40, windowDurationMins: 4_320, resetsAt: 1_797_500_000 },
        },
      },
      NOW,
    );
    assert.deepEqual(
      customAndMissing.groups[0]?.buckets.map((b) => [b.window, b.windowMinutes, b.label]),
      [
        ['other', 4_320, '3-day'],
        ['other', null, 'Limit'],
      ],
    );
  });

  it('calls zero-thread account/rateLimits/read over a short-lived app-server', async () => {
    const methods: string[] = [];
    const reader = readCodexQuotaWith(() =>
      Effect.succeed(
        Effect.gen(function* () {
          const out = yield* Queue.unbounded<string>();
          return {
            lines: Stream.fromQueue(out),
            write: (line: string) =>
              Effect.gen(function* () {
                const msg = JSON.parse(line) as { id?: number; method: string };
                methods.push(msg.method);
                if (msg.method === 'initialize') {
                  yield* Queue.offer(out, JSON.stringify({ id: msg.id, result: {} }));
                } else if (msg.method === 'account/rateLimits/read') {
                  yield* Queue.offer(
                    out,
                    JSON.stringify({
                      id: msg.id,
                      result: {
                        rateLimits: {
                          planType: 'pro',
                          primary: {
                            usedPercent: 12,
                            windowDurationMins: 300,
                            resetsAt: 1_797_200_000,
                          },
                        },
                      },
                    }),
                  );
                }
              }),
          };
        }),
      ),
    );

    const snap = await Effect.runPromise(reader({}));
    assert.deepEqual(methods, ['initialize', 'initialized', 'account/rateLimits/read']);
    assert.equal(snap.status, 'ok');
    assert.equal(snap.planLabel, 'ChatGPT Pro');
    assert.equal(snap.groups[0]?.buckets[0]?.usedPercent, 12);
    assert.equal(snap.groups[0]?.buckets[0]?.windowMinutes, 300);
  });
});
