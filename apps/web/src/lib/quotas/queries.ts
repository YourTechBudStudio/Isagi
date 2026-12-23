/**
 * Account quotas for the Global Status Bar, its popover and the Chat UI's `/usage` panel. The runtime's `QuotaService` owns the reads (zero-token probes per harness, a 5-minute poll,
 * stale retention); this module only reads them, asks for a refresh, and derives what a pill shows.
 */
import { useAtomValue } from '@effect/atom-react';
import { Duration, Effect } from 'effect';
import { Atom, Reactivity } from 'effect/reactivity';

import type { AgentHarness, HarnessQuotaSnapshot, QuotaGroup } from '@isagi/shared/contracts';

import { formatQuotaAge, quotasCopy } from '../../copy/quotas.js';
import { RuntimeApi } from '../runtime/client.js';
import { keys } from '../state/keys.js';
import { query } from '../state/policy.js';
import { evaluateQuotaPace, QUOTA_TONE_RANK, type QuotaTone } from './pace.js';
import { pillWindows, quotaWindowView, type QuotaWindowView } from './window-view.js';

export type { QuotaTone };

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

function evaluateGroupHeat(
  group: QuotaGroup,
  fetchedAt: string,
  now: number,
): { readonly tone: QuotaTone; readonly peak: number } {
  let tone: QuotaTone = 'normal';
  let peak = 0;
  for (const bucket of group.buckets) {
    const pace = evaluateQuotaPace(bucket, fetchedAt, now);
    if (QUOTA_TONE_RANK[pace.tone] > QUOTA_TONE_RANK[tone]) {
      tone = pace.tone;
    }
    if (bucket.usedPercent > peak) {
      peak = bucket.usedPercent;
    }
  }
  return { tone, peak };
}

/**
 * The group with the most urgent tone first, then highest percent used; the first one wins a tie.
 * `null` when there are no buckets.
 */
export function hottestGroup(
  groups: readonly QuotaGroup[],
  fetchedAt: string,
  now: number,
): { readonly group: QuotaGroup; readonly peak: number; readonly tone: QuotaTone } | null {
  let best: { readonly group: QuotaGroup; readonly peak: number; readonly tone: QuotaTone } | null =
    null;
  for (const group of groups) {
    if (group.buckets.length === 0) continue;
    const { tone, peak } = evaluateGroupHeat(group, fetchedAt, now);
    if (
      best === null ||
      QUOTA_TONE_RANK[tone] > QUOTA_TONE_RANK[best.tone] ||
      (tone === best.tone && peak > best.peak)
    ) {
      best = { group, peak, tone };
    }
  }
  return best;
}

/**
 * What a harness's pill, popover and `/usage` panel show.
 *
 * - `loading`: nothing read yet, or a manual Refresh for it is in flight.
 * - `ok`: the last probe succeeded.
 * - `stale`: the runtime kept an earlier good read (`status: 'ok'`, groups present) because the
 *   probes since have failed (`consecutiveFailures > 0`); the numbers dim and show their age.
 * - `unavailable` / `error`: no read to show; the surface explains why with the diagnostic.
 */
export interface QuotaReadingView {
  readonly state: 'ok' | 'stale';
  readonly harness: AgentHarness;
  readonly snapshot: HarnessQuotaSnapshot;
  /** Every group with windows, in the runtime's order. */
  readonly groups: readonly QuotaGroupView[];
  /** The group the pill's numbers come from, and the windows of it the pill has room for. */
  readonly pill: { readonly group: QuotaGroupView; readonly windows: readonly QuotaWindowView[] };
  /** The most urgent tone across every group. */
  readonly tone: QuotaTone;
}

export interface QuotaGroupView {
  readonly id: string;
  /** The pool's name, or `null` when it is the only one. */
  readonly label: string | null;
  readonly windows: readonly QuotaWindowView[];
}

export type QuotaView =
  | { readonly state: 'loading'; readonly harness: AgentHarness }
  | QuotaReadingView
  | {
      readonly state: 'unavailable' | 'error';
      readonly harness: AgentHarness;
      readonly snapshot: HarnessQuotaSnapshot;
    };

/** How old a reading is: `3h`. */
export const quotaAge = (snapshot: HarnessQuotaSnapshot, now: number) =>
  formatQuotaAge(Math.max(0, now - Date.parse(snapshot.fetchedAt)));

/** The view has numbers to show, fresh or not. */
export const isQuotaReading = (view: QuotaView): view is QuotaReadingView =>
  view.state === 'ok' || view.state === 'stale';

export function quotaView(
  harness: AgentHarness,
  snapshot: HarnessQuotaSnapshot | undefined,
  refreshing: boolean,
  now: number,
): QuotaView {
  if (snapshot === undefined || refreshing) return { state: 'loading', harness };
  if (snapshot.status !== 'ok') return { state: snapshot.status, harness, snapshot };
  const hottest = hottestGroup(snapshot.groups, snapshot.fetchedAt, now);
  if (hottest === null) return { state: 'error', harness, snapshot };
  const stale = snapshot.consecutiveFailures > 0;
  const filled = snapshot.groups.filter((group) => group.buckets.length > 0);
  const groups = filled.map((group) => ({
    id: group.id,
    label: filled.length > 1 ? quotasCopy.groupLabel(group) : null,
    windows: group.buckets.map((bucket) =>
      quotaWindowView(bucket, snapshot.fetchedAt, now, { stale }),
    ),
  }));
  const pillGroup = groups[filled.indexOf(hottest.group)]!;
  return {
    state: stale ? 'stale' : 'ok',
    harness,
    snapshot,
    groups,
    pill: { group: pillGroup, windows: pillWindows(pillGroup.windows) },
    tone: hottest.tone,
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
  now: number,
): readonly QuotaView[] | 'loading' {
  if (snapshots === undefined) return 'loading';
  return snapshots.map((snapshot) =>
    quotaView(snapshot.harness, snapshot, refreshing.has(snapshot.harness), now),
  );
}
