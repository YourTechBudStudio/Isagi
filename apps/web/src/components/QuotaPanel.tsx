import type { AgentHarness } from '@isagi/shared/contracts';

import { quotasCopy } from '../copy/index.js';
import { harnessLabel } from '../lib/harness-labels.js';
import { isQuotaReading, type QuotaReadingView, type QuotaView } from '../lib/quotas/queries.js';
import { formatQuotaPillNumbers } from './quota-view.js';
import { QuotaProblem, QuotaStaleNote } from './QuotaNotice.js';
import { QuotaTape, QuotaWindow } from './QuotaWindow.js';

/** Mini quota tapes shown inside a pill or collapsed accordion row. */
export function QuotaPillTapes({ view }: { readonly view: QuotaReadingView }) {
  return (
    <span className="q-tapes">
      {view.pill.windows.map((window) => (
        <QuotaTape key={window.id} window={window} mini />
      ))}
    </span>
  );
}

/** Quiet loading placeholder for quota pills and rows. */
export function QuotaLoadingTapes({ label }: { readonly label: string }) {
  return (
    <span className="q-tapes q-loading" role="img" aria-label={label}>
      <i />
      <i />
    </span>
  );
}

/**
 * Shared account-quota accordion contents, container-free so desktop renders it inside the
 * status-bar popover and the phone shell renders it inside a bottom sheet.
 */
export function QuotaPanel({
  views,
  now,
  opened,
  onSelect,
  onRefresh,
  showHeader = true,
}: {
  readonly views: readonly QuotaView[];
  readonly now: number;
  readonly opened: AgentHarness | null;
  readonly onSelect: (harness: AgentHarness) => void;
  readonly onRefresh: (harness: AgentHarness) => void;
  readonly showHeader?: boolean | undefined;
}) {
  return (
    <>
      {showHeader ? (
        <div className="q-pop-head">
          {quotasCopy.popoverTitle}
          <span>{quotasCopy.popoverAside}</span>
        </div>
      ) : null}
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
            onClick={() => onSelect(view.harness)}
          >
            <b>{harnessLabel(view.harness)}</b>
            <RowSummary view={view} open={opened === view.harness} />
          </button>
          {opened === view.harness ? (
            <HarnessBody view={view} now={now} onRefresh={() => onRefresh(view.harness)} />
          ) : null}
        </div>
      ))}
    </>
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
          <QuotaLoadingTapes label={quotasCopy.pillLoadingTitle(view.harness)} />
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
          <QuotaPillTapes view={view} />
          <span className="q-nums">{formatQuotaPillNumbers(view)}</span>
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
