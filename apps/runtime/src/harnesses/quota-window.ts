/**
 * Shared pure helpers for classifying harness quota windows by reported length.
 *
 * Lives beside `harnesses/contract.ts` (outside `@isagi/shared/contracts` to keep contracts
 * implementation-free, and outside `src/quotas/` to avoid a circular import with `QuotaService`).
 */
import type { QuotaBucket, QuotaWindowKind } from '@isagi/shared/contracts';

export const FIVE_HOUR_WINDOW_MINUTES = 300;
export const WEEKLY_WINDOW_MINUTES = 10_080;

const MINUTES_PER_HOUR = 60;
const MINUTES_PER_DAY = 1_440;

const FIVE_HOUR_MIN = 285;
const FIVE_HOUR_MAX = 315;
const WEEKLY_MIN = 9_960;
const WEEKLY_MAX = 10_200;
const MONTHLY_MIN = 28 * MINUTES_PER_DAY - 120; // 40,200 (28d - 2h)
const MONTHLY_MAX = 31 * MINUTES_PER_DAY + 120; // 44,760 (31d + 2h)

export interface ClassifiedQuotaWindow {
  readonly window: QuotaWindowKind;
  readonly windowMinutes: number | null;
  readonly label: string;
}

/** Clamps a quota usage percentage to `[0, 100]` without rounding, preserving precision for pace. */
export function clampQuotaPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

function formatCustomWindowLabel(minutes: number): string {
  if (minutes >= MINUTES_PER_DAY) {
    const days = Math.round(minutes / MINUTES_PER_DAY);
    return `${days}-day`;
  }
  if (minutes >= MINUTES_PER_HOUR) {
    const hours = Math.round(minutes / MINUTES_PER_HOUR);
    return `${hours}-hour`;
  }
  return `${Math.round(minutes)}-minute`;
}

/**
 * Maps a reported window length in minutes to its canonical `QuotaWindowKind` and display label.
 *
 * - ~300 min (5h ± 15m) → `'5h'` ("5-hour")
 * - ~10,080 min (7d ± 2h) → `'weekly'` ("Weekly")
 * - 28–31 days (± 2h) → `'monthly'` ("Monthly")
 * - Any other positive length → `'other'` with a label built from its real length (e.g. "3-day")
 * - Missing or non-positive → `'other'` with `windowMinutes: null` and neutral label "Limit"
 */
export function classifyQuotaWindowMinutes(
  minutes: number | null | undefined,
): ClassifiedQuotaWindow {
  if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes <= 0) {
    return { window: 'other', windowMinutes: null, label: 'Limit' };
  }
  if (minutes >= FIVE_HOUR_MIN && minutes <= FIVE_HOUR_MAX) {
    return { window: '5h', windowMinutes: minutes, label: '5-hour' };
  }
  if (minutes >= WEEKLY_MIN && minutes <= WEEKLY_MAX) {
    return { window: 'weekly', windowMinutes: minutes, label: 'Weekly' };
  }
  if (minutes >= MONTHLY_MIN && minutes <= MONTHLY_MAX) {
    return { window: 'monthly', windowMinutes: minutes, label: 'Monthly' };
  }
  return {
    window: 'other',
    windowMinutes: minutes,
    label: formatCustomWindowLabel(minutes),
  };
}

/**
 * Computes the length in minutes of the calendar month ending at `resetsAtIso` (one calendar month
 * back in UTC, clamping day-of-month to the previous month's length when needed).
 */
export function calendarMonthWindowMinutes(resetsAtIso: string | null): number | null {
  if (resetsAtIso === null) return null;
  const resetMs = Date.parse(resetsAtIso);
  if (Number.isNaN(resetMs)) return null;
  const reset = new Date(resetMs);
  const targetYear =
    reset.getUTCMonth() === 0 ? reset.getUTCFullYear() - 1 : reset.getUTCFullYear();
  const targetMonth = reset.getUTCMonth() === 0 ? 11 : reset.getUTCMonth() - 1;
  const daysInTargetMonth = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const clampedDay = Math.min(reset.getUTCDate(), daysInTargetMonth);
  const startMs = Date.UTC(
    targetYear,
    targetMonth,
    clampedDay,
    reset.getUTCHours(),
    reset.getUTCMinutes(),
    reset.getUTCSeconds(),
    reset.getUTCMilliseconds(),
  );
  const minutes = (resetMs - startMs) / 60_000;
  return minutes > 0 ? Math.round(minutes) : null;
}

const fallbackKindOrder: Readonly<Record<QuotaWindowKind, number>> = {
  '5h': 0,
  weekly: 1,
  monthly: 2,
  other: 3,
};

/** Orders quota buckets shortest-to-longest by `windowMinutes`, placing unknown lengths last. */
export function compareQuotaBucketsByLength(a: QuotaBucket, b: QuotaBucket): number {
  const aKnown = a.windowMinutes !== null;
  const bKnown = b.windowMinutes !== null;
  if (aKnown && bKnown && a.windowMinutes !== b.windowMinutes) {
    return a.windowMinutes - b.windowMinutes;
  }
  if (aKnown !== bKnown) return aKnown ? -1 : 1;
  return fallbackKindOrder[a.window] - fallbackKindOrder[b.window];
}
