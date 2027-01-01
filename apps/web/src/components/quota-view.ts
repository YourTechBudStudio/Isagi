import { useAtomValue } from '@effect/atom-react';
import { Option } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { useCallback } from 'react';

import type { AgentHarness } from '@isagi/shared/contracts';

import { useQuotaClock } from '../lib/quotas/clock.js';
import {
  quotasAtom,
  quotaViews,
  refreshQuotas,
  useQuotaRefreshes,
  type QuotaReadingView,
} from '../lib/quotas/queries.js';
import { useAppRun } from '../lib/state/registry.js';

/** Shared quota query, clock, and refresh action for both desktop popover and phone sheet. */
export function useQuotasView() {
  const result = useAtomValue(quotasAtom);
  const refreshing = useQuotaRefreshes();
  const run = useAppRun();
  const now = useQuotaClock();
  const read = Option.getOrUndefined(AsyncResult.value(result));
  const views = quotaViews(read?.harnesses, refreshing, now);
  const refresh = useCallback(
    (harness: AgentHarness) => {
      // A failed refresh leaves the stored read in place; the pill already says what it shows.
      run(refreshQuotas(harness)).catch(() => undefined);
    },
    [run],
  );
  return { views, now, refresh };
}

export const formatQuotaPillNumbers = (view: QuotaReadingView) =>
  view.pill.windows.map((window) => `${window.displayPercent}%`).join(' · ');
