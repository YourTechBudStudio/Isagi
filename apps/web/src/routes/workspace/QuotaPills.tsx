import { useAtomValue } from '@effect/atom-react';
import { Option } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { useEffect, useRef, useState } from 'react';

import type { AgentHarness } from '@isagi/shared/contracts';

import { QuotaProblem, QuotaStaleNote } from '../../components/QuotaNotice.js';
import { QuotaTape, QuotaWindow } from '../../components/QuotaWindow.js';
import { quotasCopy } from '../../copy/index.js';
import { harnessLabel } from '../../lib/harness-labels.js';
import { useQuotaClock } from '../../lib/quotas/clock.js';
import {
  isQuotaReading,
  quotaAge,
  quotasAtom,
  quotaViews,
  refreshQuotas,
  useQuotaRefreshes,
  type QuotaReadingView,
  type QuotaView,
} from '../../lib/quotas/queries.js';
import { useAppRun } from '../../lib/state/registry.js';

/**
 * The Global Status Bar's account-quota pills, one per harness with a reader, each carrying up to
 * two tapes from its hottest group. A click opens the popover with that harness in full and the
 * others as rows. Quotas are account-wide, so they live here once rather than in every pane.
 */
export function QuotaPills() {
  const result = useAtomValue(quotasAtom);
  const refreshing = useQuotaRefreshes();
  const run = useAppRun();
  const now = useQuotaClock();
  const [opened, setOpened] = useState<AgentHarness | null>(null);
  const strip = useRef<HTMLDivElement>(null);
  const popoverOpen = opened !== null;

  const read = Option.getOrUndefined(AsyncResult.value(result));
  const views = quotaViews(read?.harnesses, refreshing, now);

  useEffect(() => {
    if (!popoverOpen) return;
    const onPointer = (event: PointerEvent) => {
      if (!strip.current?.contains(event.target as Node)) setOpened(null);
    };
    // Claimed in the capture phase, so the same press can't also close a pane's panel or interrupt.
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      setOpened(null);
    };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [popoverOpen]);

  if (views === 'loading') {
    // Nothing read yet, so no harness to name: one quiet placeholder, not invented pills.
    return (
      <div className="quota-strip">
        <span className="q-pill" data-quota="loading" title={quotasCopy.loadingAll}>
          <LoadingTapes label={quotasCopy.loadingAll} />
        </span>
      </div>
    );
  }
  if (views.length === 0) return null;
  const refresh = (harness: AgentHarness) => {
    // A failed refresh leaves the stored read in place; the pill already says what it shows.
    run(refreshQuotas(harness)).catch(() => undefined);
  };

  return (
    <div ref={strip} className="quota-strip">
      {views.map((view) => (
        <button
          key={view.harness}
          type="button"
          className="q-pill"
          data-quota={view.state}
          aria-expanded={opened === view.harness}
          title={pillTitle(view, now)}
          onClick={() => setOpened((current) => (current === view.harness ? null : view.harness))}
        >
          <span>{harnessLabel(view.harness)}</span>
          {view.state === 'loading' ? (
            <LoadingTapes label={quotasCopy.pillLoadingTitle(view.harness)} />
          ) : isQuotaReading(view) ? (
            <>
              <PillTapes view={view} />
              <span className="q-nums">{pillNumbers(view)}</span>
              {view.state === 'stale' ? (
                <span className="q-age">{quotaAge(view.snapshot, now)}</span>
              ) : null}
            </>
          ) : (
            <span className="q-dash">—</span>
          )}
        </button>
      ))}
      {popoverOpen ? (
        <div className="quota-pop" role="dialog" aria-label={quotasCopy.popoverTitle}>
          <div className="q-pop-head">
            {quotasCopy.popoverTitle}
            <span>{quotasCopy.popoverAside}</span>
          </div>
          {views.map((view) => (
            <div
              key={view.harness}
              className="q-harness"
              data-open={opened === view.harness ? 'true' : undefined}
              data-tone={'tone' in view ? view.tone : undefined}
            >
              <button
                type="button"
                className="q-row"
                aria-expanded={opened === view.harness}
                onClick={() => setOpened(view.harness)}
              >
                <b>{harnessLabel(view.harness)}</b>
                <RowSummary view={view} open={opened === view.harness} />
              </button>
              {opened === view.harness ? (
                <HarnessBody view={view} now={now} onRefresh={() => refresh(view.harness)} />
              ) : null}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function pillTitle(view: QuotaView, now: number): string {
  switch (view.state) {
    case 'loading':
      return quotasCopy.pillLoadingTitle(view.harness);
    case 'stale':
      return quotasCopy.pillStaleTitle(view.harness, quotaAge(view.snapshot, now));
    case 'ok':
      return quotasCopy.pillTitle(
        view.harness,
        view.pill.group.label,
        view.pill.windows.map((window) => ({
          label: window.label,
          percent: window.displayPercent,
        })),
      );
    case 'unavailable':
    case 'error':
      return quotasCopy.pillProblemTitle(view.harness);
  }
}

const pillNumbers = (view: QuotaReadingView) =>
  view.pill.windows.map((window) => `${window.displayPercent}%`).join(' · ');

function PillTapes({ view }: { readonly view: QuotaReadingView }) {
  return (
    <span className="q-tapes">
      {view.pill.windows.map((window) => (
        <QuotaTape key={window.id} window={window} mini />
      ))}
    </span>
  );
}

function LoadingTapes({ label }: { readonly label: string }) {
  return (
    <span className="q-tapes q-loading" role="img" aria-label={label}>
      <i />
      <i />
    </span>
  );
}

function RowSummary({ view, open }: { readonly view: QuotaView; readonly open: boolean }) {
  if (open) {
    const plan = view.state === 'loading' ? null : view.snapshot.planLabel;
    return <span className="q-plan">{plan}</span>;
  }
  switch (view.state) {
    case 'loading':
      return (
        <>
          <LoadingTapes label={quotasCopy.pillLoadingTitle(view.harness)} />
          <span>{quotasCopy.rowLoading}</span>
        </>
      );
    case 'unavailable':
    case 'error':
      return <span className="q-plan">{quotasCopy.rowUnavailable}</span>;
    case 'ok':
    case 'stale':
      return (
        <>
          <PillTapes view={view} />
          <span className="q-nums">{pillNumbers(view)}</span>
        </>
      );
  }
}

function HarnessBody({
  view,
  now,
  onRefresh,
}: {
  readonly view: QuotaView;
  readonly now: number;
  readonly onRefresh: () => void;
}) {
  if (view.state === 'loading') {
    return <p className="q-body quota-sentence">{quotasCopy.pillLoadingTitle(view.harness)}</p>;
  }
  if (!isQuotaReading(view)) {
    return (
      <div className="q-body">
        <QuotaProblem
          state={view.state}
          harness={view.harness}
          diagnostic={view.snapshot.diagnostic}
          onRefresh={onRefresh}
        />
      </div>
    );
  }
  return (
    <div className="q-body">
      {view.state === 'stale' ? (
        <QuotaStaleNote snapshot={view.snapshot} now={now} onRefresh={onRefresh} />
      ) : null}
      <div className={view.state === 'stale' ? 'quota-dimmed' : undefined}>
        {view.groups.map((group) => (
          <div key={group.id} className="q-pool">
            {group.label === null ? null : <span className="q-pool-name">{group.label}</span>}
            {group.windows.map((window) => (
              <QuotaWindow key={window.id} window={window} />
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}
