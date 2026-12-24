/**
 * One quota window as the rail, its popover and `/usage` draw it. Plain values only, so a kept
 * snapshot can hold one without the clock changing what it says.
 */
import type { QuotaBucket } from '@isagi/shared/contracts';

import {
  formatQuotaMoment,
  formatQuotaReset,
  quotaDayLabel,
  quotasCopy,
} from '../../copy/quotas.js';
import { evaluateQuotaPace, QUOTA_TONE_RANK, type QuotaPace, type QuotaTone } from './pace.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export interface QuotaWindowView {
  readonly id: string;
  readonly label: string;
  readonly usedPercent: number;
  readonly displayPercent: number;
  readonly windowMinutes: number | null;
  readonly tone: QuotaTone;
  /** One label per slot (hours or days, blank when too many to name); `null` for one plain bar. */
  readonly slots: readonly string[] | null;
  /** How far through the window the clock is, 0–1; `null` when its ends aren't known. */
  readonly elapsed: number | null;
  readonly reset: string | null;
  readonly sentence: string | null;
  /** When it is projected to run out, formatted; `null` when it lasts or that isn't known. */
  readonly runsOutAt: string | null;
}

function windowStart(bucket: QuotaBucket): number | null {
  if (bucket.resetsAt === null || bucket.windowMinutes === null) return null;
  const start = Date.parse(bucket.resetsAt) - bucket.windowMinutes * MINUTE;
  return Number.isNaN(start) ? null : start;
}

function slotLabels(bucket: QuotaBucket): readonly string[] | null {
  switch (bucket.window) {
    case '5h':
      return ['1h', '2h', '3h', '4h', '5h'];
    case 'weekly': {
      const start = windowStart(bucket);
      return Array.from({ length: 7 }, (_, day) =>
        start === null ? '' : quotaDayLabel(start + day * DAY),
      );
    }
    case 'monthly':
      return bucket.windowMinutes === null
        ? null
        : Array.from({ length: Math.round((bucket.windowMinutes * MINUTE) / DAY) }, () => '');
    case 'other':
      return null;
  }
}

function elapsedAt(bucket: QuotaBucket, now: number): number | null {
  const start = windowStart(bucket);
  if (start === null || bucket.windowMinutes === null || bucket.windowMinutes <= 0) return null;
  const elapsed = (now - start) / (bucket.windowMinutes * MINUTE);
  return elapsed < 0 || elapsed >= 1 ? null : elapsed;
}

function sentenceFor(
  bucket: QuotaBucket,
  pace: QuotaPace,
  now: number,
  stale: boolean,
): string | null {
  const copy = quotasCopy.sentence;
  const resetsAt = bucket.resetsAt === null ? Number.NaN : Date.parse(bucket.resetsAt);
  if (pace.resetPassed) return copy.reset;
  if (bucket.usedPercent >= 100) {
    return copy.usedUp(Number.isNaN(resetsAt) ? null : formatQuotaMoment(resetsAt, now));
  }
  // An old reading can't say where the window is heading.
  if (stale) return null;
  if (bucket.usedPercent <= 0) return copy.unused;
  const projected = pace.projectedPercentAtReset;
  if (projected !== null && projected > 100) {
    return pace.projectedRunOutAt === null
      ? copy.runsOutSoon
      : copy.runsOut(
          formatQuotaMoment(pace.projectedRunOutAt, now),
          (resetsAt - pace.projectedRunOutAt) / HOUR,
        );
  }
  const left = 100 - pace.displayPercent;
  if (bucket.usedPercent > 90) return projected === null ? copy.low(left) : copy.lowOnPace(left);
  if (projected === null) return null;
  const lands = Math.round(projected);
  return lands >= 90 ? copy.onPace(lands) : copy.lasts(lands);
}

export function quotaWindowView(
  bucket: QuotaBucket,
  fetchedAt: string,
  now: number,
  options: { readonly stale: boolean },
): QuotaWindowView {
  const pace = evaluateQuotaPace(bucket, fetchedAt, now);
  return {
    id: bucket.id,
    label: bucket.label,
    usedPercent: Math.max(0, Math.min(100, bucket.usedPercent)),
    displayPercent: pace.displayPercent,
    windowMinutes: bucket.windowMinutes,
    tone: pace.tone,
    slots: slotLabels(bucket),
    elapsed: elapsedAt(bucket, now),
    reset: formatQuotaReset(bucket.resetsAt, now),
    sentence: sentenceFor(bucket, pace, now, options.stale),
    runsOutAt:
      options.stale || pace.projectedRunOutAt === null
        ? null
        : formatQuotaMoment(pace.projectedRunOutAt, now),
  };
}

const moreAtRisk = (a: QuotaWindowView, b: QuotaWindowView) =>
  QUOTA_TONE_RANK[a.tone] - QUOTA_TONE_RANK[b.tone] || a.usedPercent - b.usedPercent;

/** The window to worry about first; the earlier one wins a tie. */
export function mostAtRisk(windows: readonly QuotaWindowView[]): QuotaWindowView | null {
  return windows.reduce<QuotaWindowView | null>(
    (worst, window) => (worst === null || moreAtRisk(window, worst) > 0 ? window : worst),
    null,
  );
}

/** What fits in a pill: up to two windows, else the shortest and the most at risk of the rest. */
export function pillWindows(windows: readonly QuotaWindowView[]): readonly QuotaWindowView[] {
  if (windows.length <= 2) return windows;
  const length = (window: QuotaWindowView) => window.windowMinutes ?? Number.POSITIVE_INFINITY;
  const shortest = windows.reduce((best, window) =>
    length(window) < length(best) ? window : best,
  );
  const other = mostAtRisk(windows.filter((window) => window !== shortest));
  return other === null ? [shortest] : [shortest, other];
}
