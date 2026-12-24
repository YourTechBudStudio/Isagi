import type { AgentHarness, HarnessQuotaSnapshot } from '@isagi/shared/contracts';

import { quotasCopy } from '../copy/index.js';
import { quotaAge } from '../lib/quotas/queries.js';

function RefreshButton({ onRefresh }: { readonly onRefresh: () => void }) {
  return (
    <button type="button" className="quota-refresh" onClick={onRefresh}>
      {quotasCopy.refresh}
    </button>
  );
}

/** Says a reading is old because the reads since have failed. */
export function QuotaStaleNote({
  snapshot,
  now,
  onRefresh,
}: {
  readonly snapshot: HarnessQuotaSnapshot;
  readonly now: number;
  readonly onRefresh: () => void;
}) {
  return (
    <div className="quota-stale-note">
      <span>{quotasCopy.stale(quotaAge(snapshot, now), snapshot.consecutiveFailures)}</span>
      <RefreshButton onRefresh={onRefresh} />
    </div>
  );
}

/** Why a harness that has quotas shows none, and a way to read them again. */
export function QuotaProblem({
  state,
  harness,
  diagnostic,
  onRefresh,
}: {
  readonly state: 'unavailable' | 'error';
  readonly harness: AgentHarness;
  readonly diagnostic: string | null;
  readonly onRefresh: () => void;
}) {
  const problem = quotasCopy.problem[state](harness);
  return (
    <div className="quota-problem" data-quota={state}>
      <strong>{problem.title}</strong>
      <p>{problem.body}</p>
      <code>{diagnostic === null ? problem.code : `${problem.code} · ${diagnostic}`}</code>
      <RefreshButton onRefresh={onRefresh} />
    </div>
  );
}
