import { useAtomValue } from '@effect/atom-react';
import { Option } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { RotateCw } from 'lucide-react';
import { Fragment, useEffect, useRef, useState } from 'react';

import type { AgentHarness, HarnessQuotaSnapshot, QuotaBucket } from '@isagi/shared/contracts';

import { formatQuotaAge, formatQuotaReset, quotasCopy } from '../../copy/index.js';
import { harnessLabel } from '../../lib/harness-labels.js';
import { evaluateQuotaPace, formatQuotaDisplayPercent } from '../../lib/quotas/pace.js';
import {
  quotasAtom,
  quotaViews,
  refreshQuotas,
  useQuotaRefreshes,
  type QuotaReadingView,
  type QuotaTone,
  type QuotaView,
} from '../../lib/quotas/queries.js';
import { useAppRun } from '../../lib/state/registry.js';

/** The bar fill class a tone takes (`.usage-bar i.amber`, `.q-mini-bar i.red`). */
const toneClass = (tone: QuotaTone): string =>
  tone === 'danger' ? 'red' : tone === 'caution' ? 'amber' : '';

const ageOf = (snapshot: HarnessQuotaSnapshot, now: number) =>
  formatQuotaAge(Math.max(0, now - Date.parse(snapshot.fetchedAt)));

/** One labelled usage bar: the popover's bucket rows and the Chat UI's `/usage` card share it. */
export function UsageRow({
  bucket,
  fetchedAt,
  now,
}: {
  readonly bucket: QuotaBucket;
  readonly fetchedAt: string;
  readonly now: number;
}) {
  const pace = evaluateQuotaPace(bucket, fetchedAt, now);
  const reset = formatQuotaReset(bucket.resetsAt, now);
  return (
    <div className="usage-row">
      <div className="usage-lbl">
        <span>{bucket.label}</span>
        <strong>
          {pace.displayPercent}%{reset === null ? '' : ` · ${reset}`}
        </strong>
      </div>
      <div className="usage-bar">
        <i
          className={toneClass(pace.tone)}
          style={{ width: `${Math.min(100, Math.max(0, bucket.usedPercent))}%` }}
        />
      </div>
    </div>
  );
}

/** A harness's buckets, grouped when it reports more than one group (Antigravity's model pools). */
export function QuotaGroups({
  snapshot,
  now,
}: {
  readonly snapshot: HarnessQuotaSnapshot;
  readonly now: number;
}) {
  const grouped = snapshot.groups.length > 1;
  return snapshot.groups.map((group) => (
    <Fragment key={group.id}>
      {grouped ? <div className="q-subgrp">{quotasCopy.groupLabel(group)}</div> : null}
      {group.buckets.map((bucket) => (
        <UsageRow key={bucket.id} bucket={bucket} fetchedAt={snapshot.fetchedAt} now={now} />
      ))}
    </Fragment>
  ));
}

/**
 * The Global Status Bar's account-quota pills, one per harness with a reader, each showing its
 * hottest group's 5-hour and weekly use. A click opens the upward Account Quotas popover, focused
 * on that harness. Quotas are account-wide, so they live here once rather than in every pane.
 */
export function QuotaPills() {
  const result = useAtomValue(quotasAtom);
  const refreshing = useQuotaRefreshes();
  const run = useAppRun();
  const [focused, setFocused] = useState<AgentHarness | null>(null);
  const strip = useRef<HTMLDivElement>(null);
  const cards = useRef<Partial<Record<AgentHarness, HTMLDivElement | null>>>({});
  const now = Date.now();

  const read = Option.getOrUndefined(AsyncResult.value(result));
  const views = quotaViews(read?.harnesses, refreshing, now);

  useEffect(() => {
    if (focused === null) return;
    cards.current[focused]?.scrollIntoView({ block: 'nearest' });
    const onPointer = (event: PointerEvent) => {
      if (!strip.current?.contains(event.target as Node)) setFocused(null);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setFocused(null);
    };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [focused]);

  if (views === 'loading') {
    // Nothing read yet, so no harness to name: one quiet placeholder, not invented pills.
    return (
      <div className="quota-strip">
        <span className="q-pill" data-quota="loading" title={quotasCopy.loadingAll}>
          <span className="q-mini-bar q-loading" aria-label={quotasCopy.loadingAll} />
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
        <QuotaPill
          key={view.harness}
          view={view}
          now={now}
          expanded={focused === view.harness}
          onToggle={() => setFocused((current) => (current === view.harness ? null : view.harness))}
        />
      ))}
      {focused !== null ? (
        <div className="quota-pop open" role="dialog" aria-label={quotasCopy.popoverTitle}>
          <div className="q-pop-head">
            {quotasCopy.popoverTitle}
            <span>{quotasCopy.popoverAside}</span>
          </div>
          {views.map((view) => (
            <div
              key={view.harness}
              ref={(element) => {
                cards.current[view.harness] = element;
              }}
              className={`q-harness ${focused === view.harness ? 'focus' : ''}`}
            >
              <div className="q-h-title">
                {harnessLabel(view.harness)}{' '}
                {view.state !== 'loading' && view.snapshot.planLabel !== null ? (
                  <small>{view.snapshot.planLabel}</small>
                ) : null}
              </div>
              <QuotaCardBody view={view} now={now} onRefresh={() => refresh(view.harness)} />
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function QuotaPill({
  view,
  now,
  expanded,
  onToggle,
}: {
  readonly view: QuotaView;
  readonly now: number;
  readonly expanded: boolean;
  readonly onToggle: () => void;
}) {
  const title =
    view.state === 'loading'
      ? quotasCopy.pillLoadingTitle(view.harness)
      : view.state === 'stale'
        ? quotasCopy.pillStaleTitle(view.harness, ageOf(view.snapshot, now))
        : view.state === 'ok'
          ? quotasCopy.pillTitle(view.harness, {
              group: view.grouped ? quotasCopy.groupLabel(view.group) : null,
              shortPercent: view.shortPercent,
              shortLabel: view.shortLabel,
              longPercent: view.longPercent,
            })
          : quotasCopy.pillProblemTitle(view.harness);
  return (
    <button
      type="button"
      className="q-pill"
      data-quota={view.state}
      aria-expanded={expanded}
      title={title}
      onClick={onToggle}
    >
      <span>{harnessLabel(view.harness)}</span>
      {view.state === 'unavailable' || view.state === 'error' ? (
        <span className="q-dash">—</span>
      ) : view.state === 'loading' ? (
        <span className="q-mini-bar q-loading" aria-label={title} />
      ) : view.state === 'ok' || view.state === 'stale' ? (
        <QuotaPillNumbers view={view} now={now} />
      ) : null}
    </button>
  );
}

function QuotaPillNumbers({
  view,
  now,
}: {
  readonly view: QuotaReadingView;
  readonly now: number;
}) {
  return (
    <>
      <span className="q-mini-bar">
        <i className={toneClass(view.tone)} style={{ width: `${Math.min(100, view.peak)}%` }} />
      </span>
      <span>
        {[view.shortPercent, view.longPercent]
          .filter((value): value is number => value !== null)
          .map((value) => `${formatQuotaDisplayPercent(value)}%`)
          .join(' · ')}
      </span>
      {view.state === 'stale' ? <span className="q-age">{ageOf(view.snapshot, now)}</span> : null}
    </>
  );
}

function QuotaCardBody({
  view,
  now,
  onRefresh,
}: {
  readonly view: QuotaView;
  readonly now: number;
  readonly onRefresh: () => void;
}) {
  const refreshButton = (
    <button type="button" className="q-refresh" onClick={onRefresh}>
      <RotateCw size={11} aria-hidden /> {quotasCopy.refresh}
    </button>
  );
  switch (view.state) {
    case 'loading':
      return (
        <div className="q-problem">
          <p className="shimmer">{quotasCopy.loadingFirst(view.harness)}</p>
        </div>
      );
    case 'unavailable':
    case 'error': {
      const problem = quotasCopy.problem[view.state](view.harness);
      return (
        <div className="q-problem" data-quota={view.state}>
          <strong>{problem.title}</strong>
          <p>{problem.body}</p>
          <code>
            {problem.code}
            {view.snapshot.diagnostic === null ? '' : ` · ${view.snapshot.diagnostic}`}
          </code>
          {refreshButton}
        </div>
      );
    }
    case 'stale':
      return (
        <>
          <div className="q-stale-note">
            {quotasCopy.stale(ageOf(view.snapshot, now), view.snapshot.consecutiveFailures)}{' '}
            {refreshButton}
          </div>
          <QuotaGroups snapshot={view.snapshot} now={now} />
        </>
      );
    case 'ok':
      return <QuotaGroups snapshot={view.snapshot} now={now} />;
  }
}
