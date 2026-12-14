// Throwaway global bottom status bar for /__mock/chat (Issue #108). It keeps the real StatusStrip's
// chrome (commands on the left, branch on the right) and adds per-harness hottest-group quota pills
// with the upward multi-bucket Account Quotas popover.
import { RotateCw } from 'lucide-react';
import { Fragment, useEffect, useRef, useState } from 'react';

import { AttentionDot } from '../../components/AttentionDot.js';
import { QUOTAS, quotaTone } from './fixtures.js';
import { UsageRow } from './Transcript.js';

/**
 * What the Claude pill shows. The design has ok / unavailable / error; loading (first probe after start)
 * and stale (last good numbers older than the 30s cooldown because probes keep failing) are proposals.
 */
export type QuotaState = 'ok' | 'loading' | 'unavailable' | 'error' | 'stale';

const QUOTA_PROBLEM: Record<
  'unavailable' | 'error',
  { readonly title: string; readonly body: string; readonly code: string; readonly detail: string }
> = {
  unavailable: {
    title: 'Quota unavailable',
    body: "Claude didn't report usage for this account. Pay-as-you-go API keys have no 5-hour or weekly windows.",
    code: 'quota_unavailable',
    detail: 'get_usage returned no rate_limits',
  },
  error: {
    title: "Couldn't read Claude's quota",
    body: 'The usage probe failed. Isagi retries on its own; Refresh tries now.',
    code: 'quota_probe_failed',
    detail: 'query() exited with code 1 after 4.1s: authentication_error',
  },
};

export function GlobalStatusBar({ claudeQuota = 'ok' }: { readonly claudeQuota?: QuotaState }) {
  const [refreshing, setRefreshing] = useState(false);
  useEffect(() => {
    if (!refreshing) return;
    const timer = window.setTimeout(() => setRefreshing(false), 1200);
    return () => window.clearTimeout(timer);
  }, [refreshing]);
  const stateOf = (id: string): QuotaState =>
    id === 'claude' ? (refreshing ? 'loading' : claudeQuota) : 'ok';
  const [focused, setFocused] = useState<string | null>(null);
  const strip = useRef<HTMLDivElement>(null);
  const cards = useRef<Record<string, HTMLDivElement | null>>({});

  useEffect(() => {
    if (!focused) return;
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

  return (
    <div className="flex h-7.5 flex-none items-center gap-3 border-t border-line/15 bg-elevated/50 px-3.5 text-left">
      <span className="flex-none font-mono text-[10px] tracking-widest text-fg-subtle uppercase">
        commands
      </span>
      <span className="flex min-w-0 items-center gap-3">
        {[
          { name: 'web', state: 'working' as const },
          { name: 'runtime', state: 'working' as const },
        ].map((command, index) => (
          <Fragment key={command.name}>
            {index > 0 && <span className="h-3 w-px flex-none bg-line/30" />}
            <span className="flex flex-none items-center gap-2 text-fg-muted">
              <AttentionDot state={command.state} />
              <span className="font-mono text-[11px]">{command.name}</span>
            </span>
          </Fragment>
        ))}
      </span>

      <div ref={strip} className="quota-strip ml-auto">
        {QUOTAS.map((harness) => {
          const hottest = Math.max(...harness.pill);
          const state = stateOf(harness.id);
          return (
            <button
              key={harness.id}
              type="button"
              className="q-pill"
              data-quota={state}
              aria-expanded={focused === harness.id}
              title={
                state === 'stale'
                  ? `${harness.name} quota from 14m ago; recent probes failed`
                  : state === 'loading'
                    ? `Reading ${harness.name} quota…`
                    : harness.pillTitle
              }
              onClick={() => setFocused((current) => (current === harness.id ? null : harness.id))}
            >
              <span>{harness.name}</span>
              {state === 'unavailable' || state === 'error' ? (
                <span className="q-dash">—</span>
              ) : state === 'loading' ? (
                <span className="q-mini-bar q-loading" aria-label="Loading" />
              ) : (
                <>
                  <span className="q-mini-bar">
                    <i className={quotaTone(hottest)} style={{ width: `${hottest}%` }} />
                  </span>
                  <span>
                    {harness.pill[0]}% · {harness.pill[1]}%
                  </span>
                  {state === 'stale' ? <span className="q-age">14m</span> : null}
                </>
              )}
            </button>
          );
        })}
        {focused ? (
          <div className="quota-pop open" role="dialog" aria-label="Global account quotas">
            <div className="q-pop-head">
              Account Quotas
              <span>global across panes</span>
            </div>
            {QUOTAS.map((harness) => (
              <div
                key={harness.id}
                ref={(element) => {
                  cards.current[harness.id] = element;
                }}
                className={`q-harness ${focused === harness.id ? 'focus' : ''}`}
              >
                <div className="q-h-title">
                  {harness.name} <small>{harness.plan}</small>
                </div>
                {(() => {
                  const state = stateOf(harness.id);
                  if (state === 'unavailable' || state === 'error') {
                    const problem = QUOTA_PROBLEM[state];
                    return (
                      <div className="q-problem" data-quota={state}>
                        <strong>{problem.title}</strong>
                        <p>{problem.body}</p>
                        <code>
                          {problem.code} · {problem.detail}
                        </code>
                        <button
                          type="button"
                          className="q-refresh"
                          onClick={() => setRefreshing(true)}
                        >
                          <RotateCw size={11} /> Refresh
                        </button>
                      </div>
                    );
                  }
                  if (state === 'loading')
                    return (
                      <div className="q-problem">
                        <p className="shimmer">Reading quota from Claude Code…</p>
                      </div>
                    );
                  return state === 'stale' ? (
                    <div className="q-stale-note">
                      Last read 14m ago · the last 3 probes failed{' '}
                      <button
                        type="button"
                        className="q-refresh"
                        onClick={() => setRefreshing(true)}
                      >
                        <RotateCw size={11} /> Refresh
                      </button>
                    </div>
                  ) : null;
                })()}
                {stateOf(harness.id) === 'ok' || stateOf(harness.id) === 'stale'
                  ? harness.groups.map((group, index) => (
                      <Fragment key={group.label ?? index}>
                        {group.label ? <div className="q-subgrp">{group.label}</div> : null}
                        {group.buckets.map((bucket) => (
                          <UsageRow
                            key={bucket.label}
                            label={bucket.label}
                            pct={bucket.pct}
                            detail={bucket.resets}
                          />
                        ))}
                      </Fragment>
                    ))
                  : null}
              </div>
            ))}
          </div>
        ) : null}
      </div>

      <span className="flex-none font-mono text-[11.5px] text-green">feat/chat-ui</span>
    </div>
  );
}
