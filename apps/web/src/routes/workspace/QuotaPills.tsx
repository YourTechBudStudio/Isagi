import { useEffect, useRef, useState } from 'react';

import type { AgentHarness } from '@isagi/shared/contracts';

import { formatQuotaPillNumbers, useQuotasView } from '../../components/quota-view.js';
import { QuotaLoadingTapes, QuotaPanel, QuotaPillTapes } from '../../components/QuotaPanel.js';
import { quotasCopy } from '../../copy/index.js';
import { harnessLabel } from '../../lib/harness-labels.js';
import { isQuotaReading, quotaAge, type QuotaView } from '../../lib/quotas/queries.js';

/**
 * The Global Status Bar's account-quota pills, one per harness with a reader, each carrying up to
 * two tapes from its hottest group. A click opens the popover with that harness in full and the
 * others as rows. Quotas are account-wide, so they live here once rather than in every pane.
 */
export function QuotaPills() {
  const { views, now, refresh } = useQuotasView();
  const [opened, setOpened] = useState<AgentHarness | null>(null);
  const strip = useRef<HTMLDivElement>(null);
  const popoverOpen = opened !== null;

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
          <QuotaLoadingTapes label={quotasCopy.loadingAll} />
        </span>
      </div>
    );
  }
  if (views.length === 0) return null;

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
            <QuotaLoadingTapes label={quotasCopy.pillLoadingTitle(view.harness)} />
          ) : isQuotaReading(view) ? (
            <>
              <QuotaPillTapes view={view} />
              <span className="q-nums">{formatQuotaPillNumbers(view)}</span>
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
          <QuotaPanel
            views={views}
            now={now}
            opened={opened}
            onSelect={setOpened}
            onRefresh={refresh}
          />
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
