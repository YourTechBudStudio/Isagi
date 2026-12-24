/**
 * Zero-token Claude account quota reader (`program-design.md` §4.4).
 *
 * Runs a short-lived zero-turn `query()` (`settingSources: []`, `persistSession: false`) calling
 * `usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true })` and closes
 * immediately. Never reads auth tokens or makes direct vendor HTTP requests.
 */
import { tmpdir } from 'node:os';

import {
  query,
  type Options,
  type SDKControlGetUsageResponse,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { Effect } from 'effect';

import type { HarnessQuotaSnapshot, QuotaBucket, QuotaGroup } from '@isagi/shared/contracts';

import { resolveExecutableOnPath } from '../../platform/process/index.js';
import { QuotaUnavailable } from '../contract.js';
import {
  clampQuotaPercent,
  FIVE_HOUR_WINDOW_MINUTES,
  WEEKLY_WINDOW_MINUTES,
} from '../quota-window.js';
import { spawnDetachedClaudeProcess } from './sdk/connect.js';
import { claudeWorkerEnvironment } from './sdk/sdk.js';

export type ClaudeUsageQueryFunction = (params: {
  readonly prompt: AsyncIterable<SDKUserMessage>;
  readonly options: Options;
}) => {
  readonly usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: (opts?: {
    readonly skipBehaviors?: boolean;
  }) => Promise<SDKControlGetUsageResponse>;
  readonly close: () => void;
};

const noMessages: AsyncIterable<SDKUserMessage> = {
  [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }),
};

function formatPlanLabel(subscriptionType: string | null | undefined): string | null {
  if (!subscriptionType) return null;
  const lower = subscriptionType.trim().toLowerCase();
  if (lower === 'max') return 'Claude Max';
  if (lower === 'pro') return 'Claude Pro';
  if (lower === 'team') return 'Claude Team';
  if (lower === 'enterprise') return 'Claude Enterprise';
  return `Claude ${subscriptionType.trim()}`;
}

function slugify(label: string): string {
  return label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '');
}

export function normalizeClaudeUsageResponse(
  response: SDKControlGetUsageResponse,
  nowIso: string,
): HarnessQuotaSnapshot {
  const planLabel = formatPlanLabel(response.subscription_type);
  if (!response.rate_limits_available || response.rate_limits === null) {
    return {
      harness: 'claude',
      status: 'unavailable',
      planLabel,
      sourceLabel: 'Claude SDK',
      groups: [],
      fetchedAt: nowIso,
      lastAttemptAt: nowIso,
      consecutiveFailures: 0,
      diagnostic: 'Plan rate limits are not available for this Claude account or auth mode.',
    };
  }

  const limits = response.rate_limits;
  const overallBuckets: QuotaBucket[] = [];
  if (limits.five_hour && typeof limits.five_hour.utilization === 'number') {
    overallBuckets.push({
      id: 'five_hour',
      label: '5-hour',
      window: '5h',
      windowMinutes: FIVE_HOUR_WINDOW_MINUTES,
      usedPercent: clampQuotaPercent(limits.five_hour.utilization),
      resetsAt: limits.five_hour.resets_at ?? null,
    });
  }
  if (limits.seven_day && typeof limits.seven_day.utilization === 'number') {
    overallBuckets.push({
      id: 'seven_day',
      label: 'Weekly',
      window: 'weekly',
      windowMinutes: WEEKLY_WINDOW_MINUTES,
      usedPercent: clampQuotaPercent(limits.seven_day.utilization),
      resetsAt: limits.seven_day.resets_at ?? null,
    });
  }

  const groups: QuotaGroup[] = [];
  if (overallBuckets.length > 0) {
    groups.push({ id: 'overall', label: 'All Models', buckets: overallBuckets });
  }

  if (limits.seven_day_opus && typeof limits.seven_day_opus.utilization === 'number') {
    groups.push({
      id: 'opus',
      label: 'Opus',
      buckets: [
        {
          id: 'seven_day_opus',
          label: 'Weekly',
          window: 'weekly',
          windowMinutes: WEEKLY_WINDOW_MINUTES,
          usedPercent: clampQuotaPercent(limits.seven_day_opus.utilization),
          resetsAt: limits.seven_day_opus.resets_at ?? null,
        },
      ],
    });
  }

  if (limits.seven_day_sonnet && typeof limits.seven_day_sonnet.utilization === 'number') {
    groups.push({
      id: 'sonnet',
      label: 'Sonnet',
      buckets: [
        {
          id: 'seven_day_sonnet',
          label: 'Weekly',
          window: 'weekly',
          windowMinutes: WEEKLY_WINDOW_MINUTES,
          usedPercent: clampQuotaPercent(limits.seven_day_sonnet.utilization),
          resetsAt: limits.seven_day_sonnet.resets_at ?? null,
        },
      ],
    });
  }

  if (Array.isArray(limits.model_scoped)) {
    for (const item of limits.model_scoped) {
      if (typeof item.utilization !== 'number') continue;
      const slug = slugify(item.display_name) || 'model';
      groups.push({
        id: `model_${slug}`,
        label: item.display_name,
        buckets: [
          {
            id: `seven_day_${slug}`,
            label: 'Weekly',
            window: 'weekly',
            windowMinutes: WEEKLY_WINDOW_MINUTES,
            usedPercent: clampQuotaPercent(item.utilization),
            resetsAt: item.resets_at ?? null,
          },
        ],
      });
    }
  }

  return {
    harness: 'claude',
    status: 'ok',
    planLabel,
    sourceLabel: 'Claude SDK',
    groups,
    fetchedAt: nowIso,
    lastAttemptAt: nowIso,
    consecutiveFailures: 0,
    diagnostic: null,
  };
}

export const readClaudeQuotaWith =
  (
    queryFn: ClaudeUsageQueryFunction,
    resolveExecutable: (pathEnv?: string) => Effect.Effect<string, unknown>,
  ) =>
  (environment: NodeJS.ProcessEnv): Effect.Effect<HarnessQuotaSnapshot, QuotaUnavailable> =>
    Effect.scoped(
      Effect.gen(function* () {
        const executable = yield* resolveExecutable(environment.PATH).pipe(
          Effect.mapError(
            () =>
              new QuotaUnavailable({
                harness: 'claude',
                reason: 'executable_not_found',
                diagnostic: 'Claude CLI executable not found on PATH.',
              }),
          ),
        );

        const opened = yield* Effect.acquireRelease(
          Effect.try({
            try: () =>
              queryFn({
                prompt: noMessages,
                options: {
                  cwd: tmpdir(),
                  pathToClaudeCodeExecutable: executable,
                  settingSources: [],
                  persistSession: false,
                  spawnClaudeCodeProcess: spawnDetachedClaudeProcess,
                  env: claudeWorkerEnvironment(environment),
                },
              }),
            catch: (error) =>
              new QuotaUnavailable({
                harness: 'claude',
                reason: 'probe_failed',
                diagnostic: error instanceof Error ? error.message : String(error),
              }),
          }),
          (running) => Effect.sync(() => running.close()),
        );

        const response = yield* Effect.tryPromise({
          try: () =>
            opened.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({
              skipBehaviors: true,
            }),
          catch: (error) =>
            new QuotaUnavailable({
              harness: 'claude',
              reason: 'probe_failed',
              diagnostic: error instanceof Error ? error.message : String(error),
            }),
        });

        return normalizeClaudeUsageResponse(response, new Date().toISOString());
      }),
    );

export const readClaudeQuota = readClaudeQuotaWith(
  query as unknown as ClaudeUsageQueryFunction,
  (pathEnv) => resolveExecutableOnPath('claude', pathEnv),
);
