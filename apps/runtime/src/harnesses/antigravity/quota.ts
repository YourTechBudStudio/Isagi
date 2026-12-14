/**
 * Zero-token Antigravity account quota reader (`program-design.md` §4.4).
 *
 * Executes `AGY_CLI_DISABLE_AUTO_UPDATE=true agy usage --json`, normalizing `Gemini Models`
 * (`gemini`) and `Claude and GPT models` (`claude_gpt`) via `(1 - remaining_fraction) * 100`. The
 * group label stays the CLI's own; the web names known groups by `id`. Buckets are ordered 5-hour
 * before weekly, as the other harnesses report them (the CLI lists weekly first).
 */
import { execFile } from 'node:child_process';

import { Effect } from 'effect';

import type {
  HarnessQuotaSnapshot,
  QuotaBucket,
  QuotaGroup,
  QuotaWindowKind,
} from '@isagi/shared/contracts';

import { resolveExecutableOnPath } from '../../platform/process/index.js';
import { QuotaUnavailable } from '../contract.js';

type UnknownRecord = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function groupIdForLabel(label: string): string {
  const lower = label.toLowerCase();
  if (lower.includes('gemini')) return 'gemini';
  if (lower.includes('claude') || lower.includes('gpt')) return 'claude_gpt';
  return lower.replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'models';
}

/** 5-hour windows first, then weekly; the CLI's order within a window is kept. */
const windowOrder: Readonly<Record<QuotaWindowKind, number>> = {
  '5h': 0,
  '7d': 1,
  weekly: 1,
  monthly: 2,
  other: 3,
};
const byWindow = (a: QuotaBucket, b: QuotaBucket) => windowOrder[a.window] - windowOrder[b.window];

function usedPercentFromRemaining(remainingFraction: number): number {
  return Math.round(Math.max(0, Math.min(100, (1 - remainingFraction) * 100)));
}

export function normalizeAntigravityUsageJson(raw: unknown, nowIso: string): HarnessQuotaSnapshot {
  const root = isRecord(raw) ? raw : {};
  const command = isRecord(root['command']) ? root['command'] : root;
  const data = isRecord(command['data']) ? command['data'] : command;
  const rawGroups = Array.isArray(data['groups']) ? data['groups'] : [];
  const planLabel =
    typeof data['plan'] === 'string' && data['plan'].trim().length > 0
      ? data['plan'].trim()
      : typeof data['plan_label'] === 'string' && data['plan_label'].trim().length > 0
        ? data['plan_label'].trim()
        : null;

  const groups: QuotaGroup[] = [];
  for (const rawGroup of rawGroups) {
    if (!isRecord(rawGroup)) continue;
    const label =
      typeof rawGroup['label'] === 'string' && rawGroup['label'].trim().length > 0
        ? rawGroup['label'].trim()
        : typeof rawGroup['name'] === 'string' && rawGroup['name'].trim().length > 0
          ? rawGroup['name'].trim()
          : 'Models';
    const id = groupIdForLabel(label);
    const rawBuckets = Array.isArray(rawGroup['buckets'])
      ? rawGroup['buckets']
      : Array.isArray(rawGroup['windows'])
        ? rawGroup['windows']
        : [];
    const buckets: QuotaBucket[] = [];
    for (let i = 0; i < rawBuckets.length; i += 1) {
      const b = rawBuckets[i];
      if (!isRecord(b)) continue;
      const rem = b['remaining_fraction'] ?? b['remainingFraction'];
      if (typeof rem !== 'number' || !Number.isFinite(rem)) continue;
      const rawWin = typeof b['window'] === 'string' ? b['window'] : 'weekly';
      const window: QuotaWindowKind = rawWin === '5h' ? '5h' : 'weekly';
      const bucketLabel = window === '5h' ? '5-hour' : 'Weekly';
      const resetsAt =
        typeof b['reset_time'] === 'string'
          ? b['reset_time']
          : typeof b['resetTime'] === 'string'
            ? b['resetTime']
            : null;
      buckets.push({
        id: `${id}_${window}_${i}`,
        label: bucketLabel,
        window,
        usedPercent: usedPercentFromRemaining(rem),
        resetsAt,
      });
    }
    if (buckets.length > 0) {
      groups.push({ id, label, buckets: [...buckets].sort(byWindow) });
    }
  }

  if (groups.length === 0) {
    return {
      harness: 'antigravity',
      status: 'unavailable',
      planLabel,
      sourceLabel: 'Antigravity CLI',
      groups: [],
      fetchedAt: nowIso,
      lastAttemptAt: nowIso,
      consecutiveFailures: 0,
      diagnostic: 'Antigravity CLI returned no quota groups.',
    };
  }

  return {
    harness: 'antigravity',
    status: 'ok',
    planLabel,
    sourceLabel: 'Antigravity CLI',
    groups,
    fetchedAt: nowIso,
    lastAttemptAt: nowIso,
    consecutiveFailures: 0,
    diagnostic: null,
  };
}

export type ExecAgyUsage = (
  executable: string,
  environment: NodeJS.ProcessEnv,
) => Effect.Effect<string, QuotaUnavailable>;

const defaultExecAgyUsage: ExecAgyUsage = (executable, environment) =>
  Effect.callback<string, QuotaUnavailable>((resume) => {
    const child = execFile(
      executable,
      ['usage', '--json'],
      {
        env: { ...environment, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
        timeout: 14_000,
        maxBuffer: 1024 * 1024,
      },
      (error, stdout) => {
        if (error) {
          resume(
            Effect.fail(
              new QuotaUnavailable({
                harness: 'antigravity',
                reason: error.killed ? 'timed_out' : 'probe_failed',
                diagnostic: error.message,
              }),
            ),
          );
          return;
        }
        resume(Effect.succeed(stdout));
      },
    );
    return Effect.sync(() => {
      child.kill('SIGTERM');
    });
  });

export const readAntigravityQuotaWith =
  (
    execUsage: ExecAgyUsage,
    resolveExecutable: (pathEnv?: string) => Effect.Effect<string, unknown>,
  ) =>
  (environment: NodeJS.ProcessEnv): Effect.Effect<HarnessQuotaSnapshot, QuotaUnavailable> =>
    Effect.gen(function* () {
      const executable = yield* resolveExecutable(environment.PATH).pipe(
        Effect.mapError(
          () =>
            new QuotaUnavailable({
              harness: 'antigravity',
              reason: 'executable_not_found',
              diagnostic: 'Antigravity CLI (agy) executable not found on PATH.',
            }),
        ),
      );
      const stdout = yield* execUsage(executable, environment);
      const parsed = yield* Effect.try({
        try: () => JSON.parse(stdout) as unknown,
        catch: (error) =>
          new QuotaUnavailable({
            harness: 'antigravity',
            reason: 'parse_failed',
            diagnostic: error instanceof Error ? error.message : String(error),
          }),
      });
      return normalizeAntigravityUsageJson(parsed, new Date().toISOString());
    });

export const readAntigravityQuota = readAntigravityQuotaWith(defaultExecAgyUsage, (pathEnv) =>
  resolveExecutableOnPath('agy', pathEnv),
);
