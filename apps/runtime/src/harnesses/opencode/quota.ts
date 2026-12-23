/**
 * Zero-token OpenCode v2 global quota reader (`program-design.md` §3.4).
 *
 * Delegates to `opencode api --standalone GET /api/experimental/usage/limits` via
 * `standalone-api.ts` (12 s timeout + 500 ms exit wait, cleanly inside `QuotaService`'s 15 s
 * timeout). Never reads OpenCode credential stores and never calls vendor URLs directly.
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
import {
  calendarMonthWindowMinutes,
  clampQuotaPercent,
  FIVE_HOUR_WINDOW_MINUTES,
  WEEKLY_WINDOW_MINUTES,
} from '../quota-window.js';
import { runOpenCodeStandaloneApiRawWithExecutable } from './standalone-api.js';

const OPENCODE_QUOTA_SOURCE_LABEL = 'OpenCode CLI';
const OPENCODE_QUOTA_PATH = '/api/experimental/usage/limits';
const OPENCODE_QUOTA_TIMEOUT_MS = 12_000;
const OPENCODE_QUOTA_EXIT_WAIT_MS = 500;

type UnknownRecord = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function epochMsToIso(value: unknown): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function goMeterToBucket(
  id: string,
  label: string,
  window: QuotaWindowKind,
  windowMinutes: number | null | ((resetsAt: string | null) => number | null),
  raw: unknown,
): QuotaBucket | null {
  if (!isRecord(raw)) return null;
  const percent = raw['percent'];
  if (typeof percent !== 'number' || !Number.isFinite(percent)) return null;
  const resetsAt = epochMsToIso(raw['resetsAt']);
  return {
    id,
    label,
    window,
    windowMinutes: typeof windowMinutes === 'function' ? windowMinutes(resetsAt) : windowMinutes,
    usedPercent: clampQuotaPercent(percent),
    resetsAt,
  };
}

function budgetLabel(budget: UnknownRecord, index: number): string {
  const models = Array.isArray(budget['models'])
    ? budget['models']
        .filter(isRecord)
        .map((m) => (typeof m['name'] === 'string' ? m['name'].trim() : ''))
        .filter((name) => name.length > 0)
    : [];
  if (models.length > 0) return models.join(', ');
  const vendors = Array.isArray(budget['vendors'])
    ? budget['vendors']
        .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        .map((v) => v.trim())
    : [];
  if (vendors.length > 0) return vendors.join(', ');
  const coverage = typeof budget['coverage'] === 'string' ? budget['coverage'] : '';
  if (coverage === 'all') return 'Workspace budget';
  return `Budget ${index + 1}`;
}

/** Pure normalizer from OpenCode v2 `GET /api/experimental/usage/limits` JSON to `HarnessQuotaSnapshot`. */
export function normalizeOpenCodeUsageLimits(raw: unknown, nowIso: string): HarnessQuotaSnapshot {
  const root = isRecord(raw) ? raw : null;
  const data = root && isRecord(root['data']) ? root['data'] : null;
  if (data === null) {
    return {
      harness: 'opencode',
      status: 'unavailable',
      planLabel: null,
      sourceLabel: OPENCODE_QUOTA_SOURCE_LABEL,
      groups: [],
      fetchedAt: nowIso,
      lastAttemptAt: nowIso,
      consecutiveFailures: 0,
      diagnostic: 'OpenCode CLI returned no usage limits data.',
    };
  }

  const workspace = isRecord(data['workspace']) ? data['workspace'] : null;
  const workspaceName =
    workspace && typeof workspace['name'] === 'string' && workspace['name'].trim().length > 0
      ? workspace['name'].trim()
      : null;

  const groups: QuotaGroup[] = [];

  const go = isRecord(data['go']) ? data['go'] : null;
  if (go !== null) {
    const goBuckets = [
      goMeterToBucket(
        'opencode_go_rolling',
        '5-hour',
        '5h',
        FIVE_HOUR_WINDOW_MINUTES,
        go['rolling'],
      ),
      goMeterToBucket(
        'opencode_go_weekly',
        'Weekly',
        'weekly',
        WEEKLY_WINDOW_MINUTES,
        go['weekly'],
      ),
      goMeterToBucket(
        'opencode_go_monthly',
        'Monthly',
        'monthly',
        calendarMonthWindowMinutes,
        go['monthly'],
      ),
    ].filter((bucket): bucket is QuotaBucket => bucket !== null);

    if (goBuckets.length > 0) {
      groups.push({
        id: 'opencode_go',
        label: 'OpenCode Go',
        buckets: goBuckets,
      });
    }
  }

  const rawBudgets = Array.isArray(data['budgets']) ? data['budgets'] : [];
  const budgetBuckets: QuotaBucket[] = [];
  for (let i = 0; i < rawBudgets.length; i += 1) {
    const budget = rawBudgets[i];
    if (!isRecord(budget)) continue;
    const limit = budget['limit'];
    const spent = budget['spent'];
    if (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0) continue;
    if (typeof spent !== 'number' || !Number.isFinite(spent)) continue;
    const id =
      typeof budget['id'] === 'string' && budget['id'].trim().length > 0
        ? budget['id'].trim()
        : `budget_${i}`;
    budgetBuckets.push({
      id,
      label: budgetLabel(budget, i),
      window: 'other',
      windowMinutes: null,
      usedPercent: clampQuotaPercent((Math.max(0, spent) / limit) * 100),
      resetsAt: epochMsToIso(budget['resetsAt']),
    });
  }
  if (budgetBuckets.length > 0) {
    groups.push({
      id: 'opencode_budgets',
      label: workspaceName ? `${workspaceName} Budgets` : 'Budgets',
      buckets: budgetBuckets,
    });
  }

  if (groups.length === 0) {
    return {
      harness: 'opencode',
      status: 'unavailable',
      planLabel: go !== null ? 'Go' : workspaceName,
      sourceLabel: OPENCODE_QUOTA_SOURCE_LABEL,
      groups: [],
      fetchedAt: nowIso,
      lastAttemptAt: nowIso,
      consecutiveFailures: 0,
      diagnostic: 'OpenCode CLI returned no active quota meters or budgets.',
    };
  }

  return {
    harness: 'opencode',
    status: 'ok',
    planLabel: go !== null ? 'Go' : workspaceName,
    sourceLabel: OPENCODE_QUOTA_SOURCE_LABEL,
    groups,
    fetchedAt: nowIso,
    lastAttemptAt: nowIso,
    consecutiveFailures: 0,
    diagnostic: null,
  };
}

export type ExecOpenCodeUsage = (
  executable: string,
  environment: NodeJS.ProcessEnv,
) => Effect.Effect<string, QuotaUnavailable>;

const defaultExecOpenCodeUsage: ExecOpenCodeUsage = (executable, environment) =>
  runOpenCodeStandaloneApiRawWithExecutable({
    executable,
    environment,
    method: 'GET',
    path: OPENCODE_QUOTA_PATH,
    timeoutMs: OPENCODE_QUOTA_TIMEOUT_MS,
    exitWaitMs: OPENCODE_QUOTA_EXIT_WAIT_MS,
  }).pipe(
    Effect.mapError(
      (error) =>
        new QuotaUnavailable({
          harness: 'opencode',
          reason: error.reason,
          diagnostic: error.diagnostic,
        }),
    ),
  );

export function readOpenCodeQuotaWith(
  execUsage: ExecOpenCodeUsage,
  resolveExecutable: (
    command: string,
    pathEnv?: string,
  ) => Effect.Effect<string, unknown> = resolveExecutableOnPath,
): (environment: NodeJS.ProcessEnv) => Effect.Effect<HarnessQuotaSnapshot, QuotaUnavailable> {
  return (environment) =>
    Effect.gen(function* () {
      const executable = yield* resolveExecutable('opencode', environment.PATH).pipe(
        Effect.mapError(
          () =>
            new QuotaUnavailable({
              harness: 'opencode',
              reason: 'executable_not_found',
              diagnostic: 'OpenCode CLI (opencode) executable not found on PATH.',
            }),
        ),
      );
      const stdout = yield* execUsage(executable, environment);
      const parsed = yield* Effect.try({
        try: () => JSON.parse(stdout) as unknown,
        catch: (error) =>
          new QuotaUnavailable({
            harness: 'opencode',
            reason: 'parse_failed',
            diagnostic: error instanceof Error ? error.message : String(error),
          }),
      });
      return normalizeOpenCodeUsageLimits(parsed, new Date().toISOString());
    });
}

export const readOpenCodeQuota = readOpenCodeQuotaWith(defaultExecOpenCodeUsage);
