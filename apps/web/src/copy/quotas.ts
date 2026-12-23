import type { AgentHarness, QuotaGroup } from '@isagi/shared/contracts';

import { harnessLabel } from '../lib/harness-labels.js';
import { formatQuotaDisplayPercent } from '../lib/quotas/pace.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

/** `14m`, `3h`, `2d`: how old a read is, in the bar's mono whisper. */
export function formatQuotaAge(ms: number): string {
  if (ms < MINUTE) return '<1m';
  if (ms < HOUR) return `${Math.floor(ms / MINUTE)}m`;
  if (ms < DAY) return `${Math.floor(ms / HOUR)}h`;
  return `${Math.floor(ms / DAY)}d`;
}

/** `resets 2h 14m` within a day, `resets Thu 09:00` beyond it, nothing without a reset time. */
export function formatQuotaReset(resetsAt: string | null, now: number): string | null {
  if (resetsAt === null) return null;
  const at = Date.parse(resetsAt);
  if (Number.isNaN(at)) return null;
  const left = at - now;
  if (left <= 0) return 'resets now';
  if (left < HOUR) return `resets ${Math.max(1, Math.round(left / MINUTE))}m`;
  if (left < DAY) {
    const hours = Math.floor(left / HOUR);
    const minutes = Math.floor((left % HOUR) / MINUTE);
    return `resets ${hours}h ${String(minutes).padStart(2, '0')}m`;
  }
  const date = new Date(at);
  const time = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  return `resets ${WEEKDAYS[date.getDay()]} ${time}`;
}

/** The names Isagi gives the model pools it knows, by group `id`; the runtime's label is the CLI's own. */
const groupLabels: Readonly<Record<string, string>> = {
  gemini: 'Gemini Models',
  claude_gpt: 'Claude & GPT Models',
};

const pillWindows = (
  shortPercent: number | null,
  longPercent: number | null,
  shortLabel?: string | null,
) =>
  [
    shortPercent === null
      ? null
      : `${shortLabel ?? '5-hour'} ${formatQuotaDisplayPercent(shortPercent)}%`,
    longPercent === null ? null : `weekly ${formatQuotaDisplayPercent(longPercent)}%`,
  ]
    .filter((part) => part !== null)
    .join(' · ');

// Copy for the Global Status Bar's account-quota pills, the Account Quotas popover and the Chat
// UI's `/usage` card. Plain working chrome: these are read constantly, so no jokes.
export const quotasCopy = {
  popoverTitle: 'Account Quotas',
  popoverAside: 'global across panes',
  refresh: 'Refresh',
  groupLabel: (group: Pick<QuotaGroup, 'id' | 'label'>) => groupLabels[group.id] ?? group.label,
  /** Names what the pill's numbers are: which windows, and which pool when the harness has several. */
  pillTitle: (
    harness: AgentHarness,
    numbers: {
      readonly group: string | null;
      readonly shortPercent: number | null;
      readonly shortLabel?: string | null;
      readonly longPercent: number | null;
    },
  ) =>
    [
      `${harnessLabel(harness)} account quotas`,
      numbers.group,
      pillWindows(numbers.shortPercent, numbers.longPercent, numbers.shortLabel),
    ]
      .filter((part) => part !== null && part !== '')
      .join(' · '),
  pillLoadingTitle: (harness: AgentHarness) => `Reading ${harnessLabel(harness)} quota…`,
  pillStaleTitle: (harness: AgentHarness, age: string) =>
    `${harnessLabel(harness)} quota from ${age} ago; recent probes failed`,
  pillProblemTitle: (harness: AgentHarness) => `${harnessLabel(harness)} quota isn't available`,
  loading: (sourceLabel: string) => `Reading quota from ${sourceLabel}…`,
  loadingAll: 'Reading account quotas…',
  loadingFirst: (harness: AgentHarness) => `Reading ${harnessLabel(harness)} quota…`,
  stale: (age: string, failures: number) =>
    `Last read ${age} ago · the last ${failures === 1 ? 'probe' : `${failures} probes`} failed`,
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
  /** The `/usage` card, a local Chat UI command that never reaches the agent. */
  usageCard: {
    command: '/usage',
    noQuota: (harness: AgentHarness) =>
      `${harnessLabel(harness)} has no account quota to show right now.`,
    session: (cost: string | null, cache: string | null) =>
      ['Session', cost, cache].filter((part) => part !== null).join(' · '),
  },
} as const;
