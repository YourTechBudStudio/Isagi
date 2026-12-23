import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { SDKControlGetUsageResponse } from '@anthropic-ai/claude-agent-sdk';
import { Effect } from 'effect';

import { normalizeClaudeUsageResponse, readClaudeQuotaWith } from './quota.js';

describe('Claude quota reader', () => {
  it('normalizes 0..100 utilization, skips null five_hour, and maps model_scoped windows', () => {
    const response = {
      session: {
        total_cost_usd: 0,
        total_api_duration_ms: 0,
        total_duration_ms: 0,
        total_lines_added: 0,
        total_lines_removed: 0,
        model_usage: {},
      },
      subscription_type: 'max',
      rate_limits_available: true,
      rate_limits: {
        five_hour: null,
        seven_day: { utilization: 42.4, resets_at: '2026-12-20T00:00:00.000Z' },
        seven_day_opus: { utilization: 18, resets_at: '2026-12-20T00:00:00.000Z' },
        seven_day_sonnet: null,
        model_scoped: [
          { display_name: 'Fable', utilization: 77, resets_at: '2026-12-21T00:00:00.000Z' },
        ],
      },
      behaviors: null,
    } as unknown as SDKControlGetUsageResponse;

    const snap = normalizeClaudeUsageResponse(response, '2026-12-13T19:00:00.000Z');
    assert.equal(snap.harness, 'claude');
    assert.equal(snap.status, 'ok');
    assert.equal(snap.planLabel, 'Claude Max');
    assert.equal(snap.sourceLabel, 'Claude SDK');
    assert.equal(snap.groups.length, 3);
    assert.equal(snap.groups[0]?.buckets.length, 1);
    assert.equal(snap.groups[0]?.buckets[0]?.window, 'weekly');
    assert.equal(snap.groups[0]?.buckets[0]?.windowMinutes, 10_080);
    assert.equal(snap.groups[0]?.buckets[0]?.usedPercent, 42.4);
    assert.equal(snap.groups[1]?.buckets[0]?.window, 'weekly');
    assert.equal(snap.groups[1]?.buckets[0]?.windowMinutes, 10_080);
    assert.equal(snap.groups[2]?.label, 'Fable');
    assert.equal(snap.groups[2]?.buckets[0]?.window, 'weekly');
    assert.equal(snap.groups[2]?.buckets[0]?.windowMinutes, 10_080);
    assert.equal(snap.groups[2]?.buckets[0]?.usedPercent, 77);
  });

  it('calls zero-turn query with settingSources: [] and persistSession: false and closes it', async () => {
    let closed = 0;
    let capturedOptions: Record<string, unknown> | null = null;
    const reader = readClaudeQuotaWith(
      ({ options }) => {
        capturedOptions = options as unknown as Record<string, unknown>;
        return {
          usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () =>
            ({
              session: {
                total_cost_usd: 0,
                total_api_duration_ms: 0,
                total_duration_ms: 0,
                total_lines_added: 0,
                total_lines_removed: 0,
                model_usage: {},
              },
              subscription_type: 'pro',
              rate_limits_available: true,
              rate_limits: {
                five_hour: { utilization: 38, resets_at: '2026-12-13T23:00:00.000Z' },
                seven_day: { utilization: 62, resets_at: '2026-12-20T00:00:00.000Z' },
              },
              behaviors: null,
            }) as unknown as SDKControlGetUsageResponse,
          close: () => {
            closed += 1;
          },
        };
      },
      () => Effect.succeed('/usr/local/bin/claude'),
    );

    const snap = await Effect.runPromise(reader({ PATH: '/usr/local/bin' }));
    assert.equal(closed, 1);
    assert.deepEqual(capturedOptions?.['settingSources'], []);
    assert.equal(capturedOptions?.['persistSession'], false);
    assert.equal(snap.status, 'ok');
    assert.equal(snap.planLabel, 'Claude Pro');
    assert.equal(snap.groups[0]?.buckets[0]?.usedPercent, 38);
  });
});
