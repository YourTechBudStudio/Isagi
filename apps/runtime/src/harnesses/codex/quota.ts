/**
 * Zero-token Codex account quota reader (`program-design.md` §4.4).
 *
 * Runs a short-lived zero-thread `codex app-server` (`initialize` + `initialized` +
 * `account/rateLimits/read {}`), normalizing `primary`, `secondary`, and `rateLimitsByLimitId`.
 */
import { Effect } from 'effect';

import type { HarnessQuotaSnapshot, QuotaBucket, QuotaGroup } from '@isagi/shared/contracts';

import { resolveExecutableOnPath } from '../../platform/process/index.js';
import { QuotaUnavailable } from '../contract.js';
import {
  clampQuotaPercent,
  classifyQuotaWindowMinutes,
  compareQuotaBucketsByLength,
} from '../quota-window.js';
import { openAppServer, type OpenTransport } from './sdk/process.js';
import { shortLived } from './sdk/rpc.js';

type UnknownRecord = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function epochToIso(value: unknown): string | null {
  if (typeof value === 'string' && value.length > 0) return value;
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const ms = value > 1e12 ? value : value * 1000;
  return new Date(ms).toISOString();
}

function parseBucket(raw: unknown, id: string): QuotaBucket | null {
  if (!isRecord(raw)) return null;
  const used = raw['usedPercent'];
  if (typeof used !== 'number' || !Number.isFinite(used)) return null;
  const rawMins = raw['windowDurationMins'];
  const classified = classifyQuotaWindowMinutes(typeof rawMins === 'number' ? rawMins : null);
  return {
    id,
    label: classified.label,
    window: classified.window,
    windowMinutes: classified.windowMinutes,
    usedPercent: clampQuotaPercent(used),
    resetsAt: epochToIso(raw['resetsAt']),
  };
}

function formatCodexPlanLabel(planType: unknown): string | null {
  if (typeof planType !== 'string' || planType.trim().length === 0) return null;
  const lower = planType.trim().toLowerCase();
  if (lower === 'plus') return 'ChatGPT Plus';
  if (lower === 'pro') return 'ChatGPT Pro';
  if (lower === 'team') return 'ChatGPT Team';
  if (lower === 'enterprise') return 'ChatGPT Enterprise';
  return planType.trim();
}

export function normalizeCodexRateLimitsResponse(
  raw: unknown,
  nowIso: string,
): HarnessQuotaSnapshot {
  const root = isRecord(raw) ? raw : {};
  const rateLimits = isRecord(root['rateLimits']) ? root['rateLimits'] : root;
  const planLabel = formatCodexPlanLabel(rateLimits['planType'] ?? root['planType']);

  const groups: QuotaGroup[] = [];
  const primaryBuckets: QuotaBucket[] = [];
  const primary = parseBucket(rateLimits['primary'], 'primary');
  if (primary) primaryBuckets.push(primary);
  const secondary = parseBucket(rateLimits['secondary'], 'secondary');
  if (secondary) primaryBuckets.push(secondary);
  primaryBuckets.sort(compareQuotaBucketsByLength);

  if (primaryBuckets.length > 0) {
    groups.push({ id: 'overall', label: 'Codex', buckets: primaryBuckets });
  }

  const byLimitId = root['rateLimitsByLimitId'] ?? rateLimits['rateLimitsByLimitId'];
  if (isRecord(byLimitId)) {
    const seenPrimarySig = primaryBuckets
      .map((b) => `${b.window}:${b.windowMinutes}:${b.usedPercent}:${b.resetsAt}`)
      .join('|');
    for (const [limitId, entry] of Object.entries(byLimitId)) {
      if (!isRecord(entry)) continue;
      const buckets: QuotaBucket[] = [];
      const p = parseBucket(entry['primary'], `${limitId}_primary`);
      if (p) buckets.push(p);
      const s = parseBucket(entry['secondary'], `${limitId}_secondary`);
      if (s) buckets.push(s);
      if (buckets.length === 0) continue;
      buckets.sort(compareQuotaBucketsByLength);
      const sig = buckets
        .map((b) => `${b.window}:${b.windowMinutes}:${b.usedPercent}:${b.resetsAt}`)
        .join('|');
      if (sig === seenPrimarySig) continue;
      const label =
        typeof entry['limitName'] === 'string' && entry['limitName'].length > 0
          ? entry['limitName']
          : limitId;
      groups.push({ id: limitId, label, buckets });
    }
  }

  if (groups.length === 0) {
    return {
      harness: 'codex',
      status: 'unavailable',
      planLabel,
      sourceLabel: 'Codex App Server',
      groups: [],
      fetchedAt: nowIso,
      lastAttemptAt: nowIso,
      consecutiveFailures: 0,
      diagnostic: 'Codex returned no account rate-limit windows.',
    };
  }

  return {
    harness: 'codex',
    status: 'ok',
    planLabel,
    sourceLabel: 'Codex App Server',
    groups,
    fetchedAt: nowIso,
    lastAttemptAt: nowIso,
    consecutiveFailures: 0,
    diagnostic: null,
  };
}

export const readCodexQuotaWith =
  (
    openForEnv: (environment: NodeJS.ProcessEnv) => Effect.Effect<OpenTransport, QuotaUnavailable>,
  ) =>
  (environment: NodeJS.ProcessEnv): Effect.Effect<HarnessQuotaSnapshot, QuotaUnavailable> =>
    Effect.gen(function* () {
      const open = yield* openForEnv(environment);
      const raw = yield* shortLived(open, (rpc) => rpc.request('account/rateLimits/read', {})).pipe(
        Effect.mapError(
          (error) =>
            new QuotaUnavailable({
              harness: 'codex',
              reason: 'probe_failed',
              diagnostic: error._tag === 'RpcFailure' ? error.message || error._tag : error._tag,
            }),
        ),
      );
      return normalizeCodexRateLimitsResponse(raw, new Date().toISOString());
    });

export const readCodexQuota = readCodexQuotaWith((environment) =>
  resolveExecutableOnPath('codex', environment.PATH).pipe(
    Effect.map((executable) => openAppServer(environment, executable)),
    Effect.mapError(
      () =>
        new QuotaUnavailable({
          harness: 'codex',
          reason: 'executable_not_found',
          diagnostic: 'Codex CLI executable not found on PATH.',
        }),
    ),
  ),
);
