/**
 * Zero-token Codex account quota reader (`program-design.md` §4.4).
 *
 * Runs a short-lived zero-thread `codex app-server` (`initialize` + `initialized` +
 * `account/rateLimits/read {}`), normalizing `primary`, `secondary`, and `rateLimitsByLimitId`.
 */
import { Effect } from 'effect';

import type {
  HarnessQuotaSnapshot,
  QuotaBucket,
  QuotaGroup,
  QuotaWindowKind,
} from '@isagi/shared/contracts';

import { resolveExecutableOnPath } from '../../platform/process/index.js';
import { QuotaUnavailable } from '../contract.js';
import { openAppServer, type OpenTransport } from './sdk/process.js';
import { shortLived } from './sdk/rpc.js';

type UnknownRecord = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function clampPercent(value: number): number {
  return Math.round(Math.max(0, Math.min(100, value)));
}

function epochToIso(value: unknown): string | null {
  if (typeof value === 'string' && value.length > 0) return value;
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const ms = value > 1e12 ? value : value * 1000;
  return new Date(ms).toISOString();
}

function windowKindFromMinutes(mins: unknown, fallback: QuotaWindowKind): QuotaWindowKind {
  if (typeof mins !== 'number' || !Number.isFinite(mins)) return fallback;
  if (mins === 300) return '5h';
  if (mins >= 10_000 && mins <= 10_200) return '7d';
  return 'other';
}

function parseBucket(
  raw: unknown,
  id: string,
  defaultLabel: string,
  fallbackWindow: QuotaWindowKind,
): QuotaBucket | null {
  if (!isRecord(raw)) return null;
  const used = raw['usedPercent'];
  if (typeof used !== 'number' || !Number.isFinite(used)) return null;
  const window = windowKindFromMinutes(raw['windowDurationMins'], fallbackWindow);
  const label = window === '5h' ? '5-hour' : window === '7d' ? '7-day' : defaultLabel;
  return {
    id,
    label,
    window,
    usedPercent: clampPercent(used),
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
  const primary = parseBucket(rateLimits['primary'], 'primary', '5-hour', '5h');
  if (primary) primaryBuckets.push(primary);
  const secondary = parseBucket(rateLimits['secondary'], 'secondary', '7-day', '7d');
  if (secondary) primaryBuckets.push(secondary);

  if (primaryBuckets.length > 0) {
    groups.push({ id: 'overall', label: 'Codex', buckets: primaryBuckets });
  }

  const byLimitId = root['rateLimitsByLimitId'] ?? rateLimits['rateLimitsByLimitId'];
  if (isRecord(byLimitId)) {
    const seenPrimarySig = primaryBuckets
      .map((b) => `${b.window}:${b.usedPercent}:${b.resetsAt}`)
      .join('|');
    for (const [limitId, entry] of Object.entries(byLimitId)) {
      if (!isRecord(entry)) continue;
      const buckets: QuotaBucket[] = [];
      const p = parseBucket(entry['primary'], `${limitId}_primary`, '5-hour', '5h');
      if (p) buckets.push(p);
      const s = parseBucket(entry['secondary'], `${limitId}_secondary`, '7-day', '7d');
      if (s) buckets.push(s);
      if (buckets.length === 0) continue;
      const sig = buckets.map((b) => `${b.window}:${b.usedPercent}:${b.resetsAt}`).join('|');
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
