/**
 * Account quotas for the Global Status Bar, the Account Quotas popover and the Chat UI's `/usage`
 * card. The runtime's `QuotaService` owns the reads (zero-token probes per harness, a 5-minute poll,
 * stale retention); this module only reads them, asks for a refresh, and derives what a pill shows.
 */
import { useAtomValue } from '@effect/atom-react';
import { Duration, Effect } from 'effect';
import { Atom, Reactivity } from 'effect/reactivity';

import type {
  AgentHarness,
  HarnessQuotaSnapshot,
  QuotaBucket,
  QuotaGroup,
} from '@isagi/shared/contracts';

import { RuntimeApi } from '../runtime/client.js';
import { keys } from '../state/keys.js';
import { query } from '../state/policy.js';

/**
 * The last quota read per harness. A plain read that never probes; the runtime pushes
 * `quotas_changed` when a probe lands, which invalidates this key, so no client poll exists.
 */
export const quotasAtom = query(() => RuntimeApi.use((api) => api.fetchQuotas()), {
  keys: [keys.quotas],
  staleTime: Duration.minutes(5),
  idleTTL: Duration.infinity,
});

/**
 * Harnesses whose manual Refresh is in flight. Frontend interaction state only: it turns that
 * harness's pill into the loading shimmer while the runtime probes.
 */
export const quotaRefreshesAtom = Atom.make<ReadonlySet<AgentHarness>>(
  new Set<AgentHarness>(),
).pipe(Atom.keepAlive);

export const useQuotaRefreshes = (): ReadonlySet<AgentHarness> => useAtomValue(quotaRefreshesAtom);

const markRefreshing = (harnesses: readonly AgentHarness[], refreshing: boolean) =>
  Atom.update(quotaRefreshesAtom, (current) => {
    const next = new Set(current);
    for (const harness of harnesses) {
      if (refreshing) next.add(harness);
      else next.delete(harness);
    }
    return next;
  });

/**
 * Probes one harness now. The runtime applies its own 30-second cooldown and single-flight, so a
 * second click joins the probe already running. The write is uninterruptible; the quota read
 * refreshes either way.
 */
export const refreshQuotas = (harness: AgentHarness) =>
  Effect.gen(function* () {
    const api = yield* RuntimeApi;
    yield* markRefreshing([harness], true);
    yield* Effect.uninterruptible(api.refreshQuotas({ harness }));
  }).pipe(
    Effect.ensuring(Reactivity.invalidate([keys.quotas])),
    Effect.ensuring(markRefreshing([harness], false)),
  );

/** The tone of a used percentage: blue below 60%, amber from 60%, red from 85%. */
export type QuotaTone = 'normal' | 'caution' | 'danger';

export function quotaTone(usedPercent: number): QuotaTone {
  return usedPercent >= 85 ? 'danger' : usedPercent >= 60 ? 'caution' : 'normal';
}

const peakOf = (group: QuotaGroup): number =>
  group.buckets.reduce((peak, bucket) => Math.max(peak, bucket.usedPercent), 0);

/** The group with the highest bucket; the first one wins a tie. `null` when there are no buckets. */
export function hottestGroup(
  groups: readonly QuotaGroup[],
): { readonly group: QuotaGroup; readonly peak: number } | null {
  let best: { readonly group: QuotaGroup; readonly peak: number } | null = null;
  for (const group of groups) {
    if (group.buckets.length === 0) continue;
    const peak = peakOf(group);
    if (best === null || peak > best.peak) best = { group, peak };
  }
  return best;
}

const shortWindow = (bucket: QuotaBucket) => bucket.window === '5h';
const longWindow = (bucket: QuotaBucket) => bucket.window === '7d' || bucket.window === 'weekly';

/**
 * What a harness's pill and popover card show.
 *
 * - `loading`: nothing read yet, or a manual Refresh for it is in flight.
 * - `ok`: the last probe succeeded.
 * - `stale`: the runtime kept an earlier good read (`status: 'ok'`, groups present) because the
 *   probes since have failed (`consecutiveFailures > 0`); the numbers dim and show their age.
 * - `unavailable` / `error`: no read to show; the card explains why with the diagnostic.
 */
export interface QuotaReadingView {
  readonly state: 'ok' | 'stale';
  readonly harness: AgentHarness;
  readonly snapshot: HarnessQuotaSnapshot;
  /** The group the numbers come from; `grouped` when the harness reports more than one. */
  readonly group: QuotaGroup;
  readonly grouped: boolean;
  /** The hottest group's 5-hour and weekly numbers, either omitted when it has none. */
  readonly shortPercent: number | null;
  readonly longPercent: number | null;
  readonly peak: number;
  readonly tone: QuotaTone;
}

export type QuotaView =
  | { readonly state: 'loading'; readonly harness: AgentHarness }
  | QuotaReadingView
  | {
      readonly state: 'unavailable' | 'error';
      readonly harness: AgentHarness;
      readonly snapshot: HarnessQuotaSnapshot;
    };

export function quotaView(
  harness: AgentHarness,
  snapshot: HarnessQuotaSnapshot | undefined,
  refreshing: boolean,
): QuotaView {
  if (snapshot === undefined || refreshing) return { state: 'loading', harness };
  if (snapshot.status !== 'ok') return { state: snapshot.status, harness, snapshot };
  const hottest = hottestGroup(snapshot.groups);
  if (hottest === null) return { state: 'error', harness, snapshot };
  const short = hottest.group.buckets.find(shortWindow);
  const long = hottest.group.buckets.find(longWindow);
  // A group with neither window still reports its peak, so the pill is never blank.
  const fallback = short === undefined && long === undefined ? hottest.peak : null;
  return {
    state: snapshot.consecutiveFailures > 0 ? 'stale' : 'ok',
    harness,
    snapshot,
    group: hottest.group,
    grouped: snapshot.groups.filter((group) => group.buckets.length > 0).length > 1,
    shortPercent: short?.usedPercent ?? fallback,
    longPercent: long?.usedPercent ?? null,
    peak: hottest.peak,
    tone: quotaTone(hottest.peak),
  };
}

/**
 * Every pill the bar shows: the harnesses the runtime reports, in its order. Which harnesses have a
 * quota reader is the runtime's fact (`Harness.readQuota`), so the client never keeps its own list;
 * before the first read lands there is nothing to name, and the bar shows one neutral shimmer.
 */
export function quotaViews(
  snapshots: readonly HarnessQuotaSnapshot[] | undefined,
  refreshing: ReadonlySet<AgentHarness>,
): readonly QuotaView[] | 'loading' {
  if (snapshots === undefined) return 'loading';
  return snapshots.map((snapshot) =>
    quotaView(snapshot.harness, snapshot, refreshing.has(snapshot.harness)),
  );
}
