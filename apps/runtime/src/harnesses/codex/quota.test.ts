import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { Effect, Queue, Stream } from 'effect';

import { normalizeCodexRateLimitsResponse, readCodexQuotaWith } from './quota.js';

describe('Codex quota reader', () => {
  it('normalizes primary, secondary, and distinct rateLimitsByLimitId windows', () => {
    const snap = normalizeCodexRateLimitsResponse(
      {
        rateLimits: {
          planType: 'plus',
          primary: { usedPercent: 34, windowDurationMins: 300, resetsAt: 1_797_200_000 },
          secondary: { usedPercent: 61, windowDurationMins: 10080, resetsAt: 1_797_700_000 },
        },
        rateLimitsByLimitId: {
          codex_other: {
            limitName: 'Codex Spark',
            primary: { usedPercent: 80, windowDurationMins: 300, resetsAt: 1_797_200_000 },
          },
        },
      },
      '2026-12-13T19:00:00.000Z',
    );
    assert.equal(snap.harness, 'codex');
    assert.equal(snap.status, 'ok');
    assert.equal(snap.planLabel, 'ChatGPT Plus');
    assert.equal(snap.sourceLabel, 'Codex App Server');
    assert.equal(snap.groups.length, 2);
    assert.equal(snap.groups[0]?.buckets[0]?.window, '5h');
    assert.equal(snap.groups[0]?.buckets[0]?.usedPercent, 34);
    assert.equal(snap.groups[0]?.buckets[1]?.window, '7d');
    assert.equal(snap.groups[1]?.label, 'Codex Spark');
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
  });
});
