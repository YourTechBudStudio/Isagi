import type { AgentHarness, QuotaGroup } from '@isagi/shared/contracts';

import { harnessLabel } from '../lib/harness-labels.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

/** `14m`, `3h`, `2d`: how old a read is, in the bar's mono whisper. */
export function formatQuotaAge(ms: number): string {
  if (ms < MINUTE) return '<1m';
  if (ms < HOUR) return `${Math.floor(ms / MINUTE)}m`;
  if (ms < DAY) return `${Math.floor(ms / HOUR)}h`;
  return `${Math.floor(ms / DAY)}d`;
}

const clockOf = (date: Date) =>
  `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;

/** `20:00` today, `Wed 20:00` within the week, `Jan 7` beyond it. */
export function formatQuotaMoment(at: number, now: number): string {
  const date = new Date(at);
  if (date.toDateString() === new Date(now).toDateString()) return clockOf(date);
  if (Math.abs(at - now) < 6.5 * DAY) return `${WEEKDAYS[date.getDay()]} ${clockOf(date)}`;
  return `${MONTHS[date.getMonth()]} ${date.getDate()}`;
}

/** `resets in 1h 48m` within a day, else when; nothing without a reset time still to come. */
export function formatQuotaReset(resetsAt: string | null, now: number): string | null {
  if (resetsAt === null) return null;
  const at = Date.parse(resetsAt);
  const left = at - now;
  if (Number.isNaN(at) || left <= 0) return null;
  if (left < HOUR) return `resets in ${Math.max(1, Math.round(left / MINUTE))}m`;
  if (left < DAY) {
    const hours = Math.floor(left / HOUR);
    const minutes = Math.floor((left % HOUR) / MINUTE);
    return `resets in ${hours}h ${String(minutes).padStart(2, '0')}m`;
  }
  return `resets ${formatQuotaMoment(at, now)}`;
}

/** The day name a weekly tape's slot carries. */
export const quotaDayLabel = (at: number) => WEEKDAYS[new Date(at).getDay()] ?? '';

/** The names Isagi gives the model pools it knows, by group `id`; the runtime's label is the CLI's own. */
const groupLabels: Readonly<Record<string, string>> = {
  gemini: 'Gemini Models',
  claude_gpt: 'Claude & GPT Models',
};

// Copy for the Global Status Bar's account-quota pills, the Account Quotas popover and the Chat
// UI's `/usage` panel. Plain working chrome: these are read constantly, so no jokes.
export const quotasCopy = {
  popoverTitle: 'Account quotas',
  popoverAside: 'global across panes',
  refresh: 'Refresh',
  groupLabel: (group: Pick<QuotaGroup, 'id' | 'label'>) => groupLabels[group.id] ?? group.label,
  /** Names what the pill's numbers are: which windows, and which pool when the harness has several. */
  pillTitle: (
    harness: AgentHarness,
    pool: string | null,
    windows: readonly { readonly label: string; readonly percent: number }[],
  ) =>
    [
      `${harnessLabel(harness)} account quotas`,
      pool,
      ...windows.map((window) => `${window.label} ${window.percent}%`),
    ]
      .filter((part) => part !== null)
      .join(' · '),
  pillLoadingTitle: (harness: AgentHarness) => `Reading ${harnessLabel(harness)} quota…`,
  pillStaleTitle: (harness: AgentHarness, age: string) =>
    `${harnessLabel(harness)} quota from ${age} ago; recent probes failed`,
  pillProblemTitle: (harness: AgentHarness) => `${harnessLabel(harness)} quota isn't available`,
  loadingAll: 'Reading account quotas…',
  stale: (age: string, failures: number) =>
    `Last read ${age} ago. The last ${failures === 1 ? 'probe' : `${failures} probes`} failed.`,
  problem: {
    unavailable: (harness: AgentHarness) => ({
      title: 'Quota unavailable',
      body: `${harnessLabel(harness)} didn't report usage for this account. Pay-as-you-go API keys have no 5-hour or weekly windows.`,
      code: 'quota_unavailable',
    }),
    error: (harness: AgentHarness) => ({
      title: `Couldn't read ${harnessLabel(harness)}'s quota`,
      body: 'The usage probe failed. Isagi retries on its own; Refresh tries now.',
      code: 'quota_probe_failed',
    }),
  },
  rowLoading: 'reading…',
  rowUnavailable: 'unavailable',
  now: 'now',
  windowIn: (pool: string, label: string) => `${pool} · ${label}`,
  tapeLabel: (label: string, percent: number) => `${label}: ${percent}% used`,
  /** What a window's numbers mean, in one line. */
  sentence: {
    reset: 'Reset since this reading.',
    usedUp: (back: string | null) => (back === null ? 'Used up.' : `Used up. Back ${back}.`),
    runsOut: (at: string, hoursBefore: number) =>
      `Runs out around ${at}, ${
        hoursBefore < 1 ? 'just' : `about ${Math.round(hoursBefore)}h`
      } before the reset.`,
    runsOutSoon: 'Likely to run out before the reset.',
    lowOnPace: (left: number) => `On pace, but only ${left}% left.`,
    low: (left: number) => `Only ${left}% left.`,
    onPace: (percent: number) => `On pace. Lands around ${percent}%.`,
    lasts: (percent: number) => `Lasts. Lands around ${percent}%.`,
    unused: 'Not used yet.',
  },
  /** A kept `/usage` card's line, for the window most at risk. */
  headline: {
    runsOut: (label: string, at: string) => `${label} runs out around ${at}`,
    used: (label: string, percent: number) => `${label} ${percent}% used`,
    named: (label: string, sentence: string) => `${label}: ${sentence}`,
  },
} as const;
