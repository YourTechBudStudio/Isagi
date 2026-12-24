/**
 * Pure quota pace and tone evaluation shared by `/usage` and the bottom rail.
 *
 * Rules:
 * - Rate is calculated as of `fetchedAt` (never `now`) so stale readings do not appear healthier as
 *   time passes.
 * - Tone: `danger` (red) at `usedPercent >= 100`; `caution` (amber) at `usedPercent > 90` or when
 *   projected usage at reset is strictly `> 100`; `normal` (blue) otherwise.
 * - In the first tenth of a window (`elapsedFraction < 0.1`), projection and pace-based amber are
 *   suppressed; `>= 100` and `> 90` level rules still apply. At `elapsedFraction === 0.1`, they
 *   apply.
 * - If `resetsAt` has passed (`resetsAt <= now`), the reading is out of date: no projection and no
 *   pace color.
 * - Display percent never rounds a value below 100 up to 100 (max 99 until `usedPercent >= 100`).
 * - Projected run-out time rounds to the nearest half hour and is omitted if the rounded time lands
 *   at/before `now` or at/after `resetsAt` (keeping the tone).
 */
import type { QuotaBucket } from '@isagi/shared/contracts';

export type QuotaTone = 'normal' | 'caution' | 'danger';

export const QUOTA_TONE_RANK: Readonly<Record<QuotaTone, number>> = {
  normal: 0,
  caution: 1,
  danger: 2,
};

export interface QuotaPace {
  readonly tone: QuotaTone;
  readonly elapsedFraction: number | null;
  readonly projectedPercentAtReset: number | null;
  readonly projectedRunOutAt: number | null;
  readonly displayPercent: number;
  readonly resetPassed: boolean;
}

const MINUTE_MS = 60_000;
const HALF_HOUR_MS = 30 * MINUTE_MS;
const FIRST_TENTH = 0.1;

/** Integer percent for display: never rounds `< 100` up to `100`. */
export function formatQuotaDisplayPercent(usedPercent: number): number {
  const clamped = Number.isFinite(usedPercent) ? Math.max(0, Math.min(100, usedPercent)) : 0;
  if (clamped >= 100) return 100;
  return Math.min(99, Math.round(clamped));
}

export function evaluateQuotaPace(
  bucket: Pick<QuotaBucket, 'usedPercent' | 'windowMinutes' | 'resetsAt'>,
  fetchedAt: string,
  now: number,
): QuotaPace {
  const used = Number.isFinite(bucket.usedPercent)
    ? Math.max(0, Math.min(100, bucket.usedPercent))
    : 0;
  const displayPercent = formatQuotaDisplayPercent(used);
  const resetsAtMs = bucket.resetsAt !== null ? Date.parse(bucket.resetsAt) : Number.NaN;
  const fetchedAtMs = Date.parse(fetchedAt);
  const resetPassed = !Number.isNaN(resetsAtMs) && resetsAtMs <= now;

  let tone: QuotaTone = used >= 100 ? 'danger' : used > 90 ? 'caution' : 'normal';

  if (
    resetPassed ||
    Number.isNaN(resetsAtMs) ||
    Number.isNaN(fetchedAtMs) ||
    bucket.windowMinutes === null ||
    !Number.isFinite(bucket.windowMinutes) ||
    bucket.windowMinutes <= 0
  ) {
    return {
      tone,
      elapsedFraction: null,
      projectedPercentAtReset: null,
      projectedRunOutAt: null,
      displayPercent,
      resetPassed,
    };
  }

  const windowMs = bucket.windowMinutes * MINUTE_MS;
  const windowStartMs = resetsAtMs - windowMs;
  const elapsedMs = fetchedAtMs - windowStartMs;

  // Reset further away than the window length (elapsedMs <= 0) or fetchedAt at/after reset.
  if (elapsedMs <= 0) {
    return {
      tone,
      elapsedFraction: 0,
      projectedPercentAtReset: null,
      projectedRunOutAt: null,
      displayPercent,
      resetPassed,
    };
  }
  if (elapsedMs >= windowMs) {
    return {
      tone,
      elapsedFraction: null,
      projectedPercentAtReset: null,
      projectedRunOutAt: null,
      displayPercent,
      resetPassed,
    };
  }

  const elapsedFraction = elapsedMs / windowMs;
  if (elapsedFraction < FIRST_TENTH) {
    return {
      tone,
      elapsedFraction,
      projectedPercentAtReset: null,
      projectedRunOutAt: null,
      displayPercent,
      resetPassed,
    };
  }

  if (used === 0) {
    return {
      tone,
      elapsedFraction,
      projectedPercentAtReset: 0,
      projectedRunOutAt: null,
      displayPercent,
      resetPassed,
    };
  }

  const projectedPercentAtReset = used / elapsedFraction;
  let projectedRunOutAt: number | null = null;

  if (used < 100 && projectedPercentAtReset > 100) {
    if (tone === 'normal') tone = 'caution';
    const rawRunOutMs = windowStartMs + (100 / used) * elapsedMs;
    const roundedRunOutMs = Math.round(rawRunOutMs / HALF_HOUR_MS) * HALF_HOUR_MS;
    if (roundedRunOutMs > now && roundedRunOutMs < resetsAtMs) {
      projectedRunOutAt = roundedRunOutMs;
    }
  }

  return {
    tone,
    elapsedFraction,
    projectedPercentAtReset,
    projectedRunOutAt,
    displayPercent,
    resetPassed,
  };
}
