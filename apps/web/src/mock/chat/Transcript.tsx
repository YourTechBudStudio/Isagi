// Throwaway transcript pieces for /__mock/chat (Issue #108): user bands, the ephemeral Thinking line,
// the workflow-order tool odometer with its 3-line conveyor, intercepted spawn rows, the streamed
// markdown reply, and the inline /usage card.
import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';

import { ContextCard } from './ContextViews.js';
import {
  CATEGORY_LABELS,
  CATEGORY_ORDER,
  quotaTone,
  type ReplyBlock,
  type SpawnItem,
  type ToolCategory,
  type ToolStep,
  USAGE_CARD,
} from './fixtures.js';
import type { TranscriptExtra } from './scenario.js';

export function UserBand({
  tag = null,
  skills,
  images = [],
  children,
}: {
  readonly images?: readonly string[];
  readonly tag?: 'steered' | 'queued' | null;
  readonly skills: readonly string[];
  readonly children: ReactNode;
}) {
  return (
    <div className="user-band">
      <span className="chev">❯</span>
      <span className="text">
        {images.length > 0 ? (
          <span className="band-images">
            {images.map((url) => (
              <img key={url} src={url} alt="Pasted image" />
            ))}
          </span>
        ) : null}
        {tag ? <span className={`skill-inline delivery-${tag}`}>{tag}</span> : null}
        {skills.map((skill) => (
          <span key={skill} className="skill-inline">
            {skill}
          </span>
        ))}
        {children}
      </span>
    </div>
  );
}

export function ThinkingLine({ since }: { readonly since: number | null }) {
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    if (since === null) return;
    setElapsed(0);
    const timer = window.setInterval(() => setElapsed((performance.now() - since) / 1000), 100);
    return () => window.clearInterval(timer);
  }, [since]);
  return (
    <div className={`think-slot ${since === null ? 'collapsed' : ''}`} aria-live="polite">
      <div className="think-inner">
        <div className="think-row">
          <span className="g-dot run">⏺</span>
          <span className="think-text">
            <span className="shimmer">Thinking…</span>
            <span className="think-sec">
              {since !== null && elapsed >= 0.4 ? `${elapsed.toFixed(1)}s` : ''}
            </span>
          </span>
        </div>
      </div>
    </div>
  );
}

const DIGITS = Array.from({ length: 10 }, (_, digit) => digit);

function StepGlyph({ err }: { readonly err: boolean | undefined }) {
  return (
    <span style={{ color: err ? 'var(--color-error)' : 'var(--color-green)', fontSize: 10 }}>
      {err ? '✕' : '✓'}
    </span>
  );
}

function ToolRow({
  step,
  open,
  onToggle,
}: {
  readonly step: ToolStep;
  readonly open: boolean;
  readonly onToggle: () => void;
}) {
  return (
    <div className="t-item" data-open={open}>
      <button type="button" className={`t-row ${step.err ? 'is-err' : ''}`} onClick={onToggle}>
        <span className="t-caret">▸</span>
        <StepGlyph err={step.err} />
        <strong style={{ fontWeight: 500 }}>{step.verb}</strong>
        <span
          style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
        >
          {step.arg}
        </span>
        <span style={{ fontSize: 10.5, opacity: 0.7 }}>{step.dur}</span>
      </button>
      <div className="t-detail-wrap">
        <div className="t-detail-inner">
          <div className={`t-detail ${step.err ? 'is-err' : ''}`}>
            <span className="t-detail-lbl">{step.detailLabel}</span>
            {step.detail}
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * One accordion per consecutive tool burst. Medium verbosity shows the odometer bar (categories in
 * fixed `Explored · Writes · Commands` order) over a 3-line upward conveyor that folds on settle;
 * high verbosity shows every tool row. Both are rendered and the root's `data-verbosity` picks one.
 */
export function ToolRun({
  steps,
  settled,
  withError,
}: {
  readonly steps: readonly ToolStep[];
  readonly settled: boolean;
  readonly withError: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [openRows, setOpenRows] = useState<ReadonlySet<number>>(new Set());
  const [leaving, setLeaving] = useState<number | null>(null);
  const previousCount = useRef(steps.length);

  useEffect(() => {
    if (steps.length > previousCount.current && steps.length > 3) {
      setLeaving(steps.length - 4);
      const timer = window.setTimeout(() => setLeaving(null), 290);
      previousCount.current = steps.length;
      return () => window.clearTimeout(timer);
    }
    previousCount.current = steps.length;
    return undefined;
  }, [steps.length]);

  const counts: Record<ToolCategory, number> = { explore: 0, write: 0, cmd: 0 };
  steps.forEach((step) => (counts[step.cat] += 1));
  const activeCat = settled ? null : (steps.at(-1)?.cat ?? null);
  const present = CATEGORY_ORDER.filter((cat) => counts[cat] > 0);
  const visibleStart = Math.max(0, steps.length - 3);
  const visible = steps.slice(visibleStart);
  const toggleRow = (index: number) =>
    setOpenRows((current) => {
      const next = new Set(current);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });

  return (
    <div className="gutter" data-open={open}>
      <span
        className={`g-dot ${settled ? (withError ? 'err' : 'ok') : 'run'}`}
        style={{ lineHeight: '34px' }}
      >
        ⏺
      </span>
      <div>
        <div className="medium-only">
          <button type="button" className="acc-btn" onClick={() => setOpen((value) => !value)}>
            <span className="acc-caret">▸</span>
            <span
              style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: 7 }}
            >
              {present.map((cat, index) => (
                <Fragment key={cat}>
                  {index > 0 ? <span style={{ opacity: 0.4 }}>·</span> : null}
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <span className={cat === activeCat ? 'shimmer' : ''}>
                      {CATEGORY_LABELS[cat][cat === activeCat ? 0 : 1]}
                    </span>
                    <span className={`odo ${cat === activeCat ? 'active' : ''}`}>
                      <span className="odo-win">
                        <span
                          className="odo-strip"
                          style={{ transform: `translateY(${-counts[cat] * 19}px)` }}
                        >
                          {DIGITS.map((digit) => (
                            <span key={digit}>{digit}</span>
                          ))}
                        </span>
                      </span>
                    </span>
                  </span>
                </Fragment>
              ))}
            </span>
            <span style={{ marginLeft: 'auto', fontSize: 10.5, color: 'var(--color-fg-subtle)' }}>
              {settled ? (
                withError ? (
                  <>
                    <span style={{ color: 'var(--color-error)' }}>1 failed</span> · 3.1s
                  </>
                ) : (
                  '3.1s'
                )
              ) : (
                'live'
              )}
            </span>
          </button>
          <div className={`conv-wrap ${settled ? 'folded' : ''}`}>
            <div className="conv-inner">
              <div className="conv-list">
                {leaving !== null && steps[leaving] ? (
                  <ConveyorRow key={leaving} step={steps[leaving]} className="leaving" />
                ) : null}
                {visible.map((step, index) => (
                  <ConveyorRow
                    key={visibleStart + index}
                    step={step}
                    className={
                      visible.length === 3
                        ? index === 0
                          ? 'age-2'
                          : index === 1
                            ? 'age-1'
                            : ''
                        : ''
                    }
                  />
                ))}
              </div>
            </div>
          </div>
          <div className="exp-wrap">
            <div className="exp-inner">
              <div className="exp-list">
                {steps.map((step, index) => (
                  <ToolRow
                    key={index}
                    step={step}
                    open={openRows.has(index)}
                    onToggle={() => toggleRow(index)}
                  />
                ))}
              </div>
            </div>
          </div>
        </div>
        <div className="high-only" style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
          {steps.map((step, index) => (
            <ToolRow
              key={index}
              step={step}
              open={openRows.has(index)}
              onToggle={() => toggleRow(index)}
            />
          ))}
        </div>
      </div>
    </div>
  );
}

function ConveyorRow({ step, className }: { readonly step: ToolStep; readonly className: string }) {
  return (
    <div className={`conv-row ${step.err ? 'is-err' : ''} ${className}`}>
      <StepGlyph err={step.err} />
      <strong style={{ fontWeight: 500 }}>{step.verb}</strong>
      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {step.arg}
      </span>
    </div>
  );
}

export function SpawnRows({
  items,
  activeId,
  onOpen,
}: {
  readonly items: readonly SpawnItem[];
  readonly activeId: string | null;
  readonly onOpen: (id: string) => void;
}) {
  if (items.length === 0) return null;
  return (
    <div className="spawn-list">
      {items.map((item) => (
        <div key={item.id} className="spawn-row">
          <span className={`g-dot ${item.running ? 'run' : 'ok'}`}>⏺</span>
          <button
            type="button"
            className={`spawn-btn ${activeId === item.id ? 'selected' : ''}`}
            onClick={() => onOpen(item.id)}
          >
            <span className={`spawn-kind ${item.kind}`}>{item.kindLabel}</span>
            <span className="spawn-title">{item.title}</span>
            <span className="spawn-status">{item.status}</span>
            <span className="spawn-open">›</span>
          </button>
        </div>
      ))}
    </div>
  );
}

/** Renders the first `revealed` stream units across the reply's blocks; each unit sweeps in L→R. */
export function Reply({
  blocks,
  revealed,
  done,
}: {
  readonly blocks: readonly ReplyBlock[];
  readonly revealed: number;
  readonly done: boolean;
}) {
  let remaining = revealed;
  const take = (count: number) => {
    const shown = Math.max(0, Math.min(count, remaining));
    remaining -= count;
    return shown;
  };
  const rendered: ReactNode[] = [];
  blocks.forEach((block, blockIndex) => {
    switch (block.kind) {
      case 'p': {
        const shown = take(block.chunks.length);
        if (shown > 0)
          rendered.push(
            <p key={blockIndex}>
              {block.chunks.slice(0, shown).map((chunk, index) => (
                <span key={index} className="sweep-line" style={{ display: 'inline' }}>
                  {chunk}
                </span>
              ))}
            </p>,
          );
        break;
      }
      case 'h3':
        if (take(1) > 0)
          rendered.push(
            <h3 key={blockIndex} className="sweep-line">
              {block.text}
            </h3>,
          );
        break;
      case 'ul': {
        const shown = take(block.items.length);
        if (shown > 0)
          rendered.push(
            <ul key={blockIndex}>
              {block.items.slice(0, shown).map((item, index) => (
                <li key={index} className="sweep-line">
                  {item}
                </li>
              ))}
            </ul>,
          );
        break;
      }
      case 'code': {
        const shown = take(block.lines.length);
        if (shown > 0)
          rendered.push(
            <div
              key={blockIndex}
              className="code-block"
              style={{ animation: 'mc-rise-in 260ms var(--ease-expo) both' }}
            >
              <div className="code-head">
                <span>{block.file}</span>
                <span>{block.lang}</span>
              </div>
              <pre>
                {block.lines.slice(0, shown).map((line, index) => (
                  <div key={index} className="sweep-line">
                    {line}
                  </div>
                ))}
              </pre>
            </div>,
          );
        break;
      }
      case 'quote':
        if (take(1) > 0)
          rendered.push(
            <blockquote key={blockIndex} className="sweep-line">
              {block.text}
            </blockquote>,
          );
        break;
    }
  });
  return (
    <div className="gutter">
      <span className={`g-dot ${done ? '' : 'run'}`}>⏺</span>
      <div className="md">{rendered}</div>
    </div>
  );
}

export function UsageCard() {
  return (
    <div className="gutter">
      <span className="g-dot ok">⏺</span>
      <div className="cmd-card">
        <div className="cmd-card-head">
          <span>
            <strong>/usage</strong> · {USAGE_CARD.plan}
          </span>
          <span>{USAGE_CARD.session}</span>
        </div>
        <div className="cmd-grid">
          {USAGE_CARD.buckets.map((bucket) => (
            <UsageRow
              key={bucket.label}
              label={bucket.label}
              pct={bucket.pct}
              detail={bucket.resets}
            />
          ))}
        </div>
      </div>
    </div>
  );
}

export function UsageRow({
  label,
  pct,
  detail,
}: {
  readonly label: string;
  readonly pct: number;
  readonly detail: string;
}) {
  return (
    <div className="usage-row">
      <div className="usage-lbl">
        <span>{label}</span>
        <strong>
          {pct}% · {detail}
        </strong>
      </div>
      <div className="usage-bar">
        <i className={quotaTone(pct)} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

export function TranscriptExtras({ extras }: { readonly extras: readonly TranscriptExtra[] }) {
  return (
    <>
      {extras.map((extra) => {
        switch (extra.kind) {
          case 'band':
            return (
              <UserBand key={extra.id} tag={extra.tag} skills={extra.skills} images={extra.images}>
                {extra.text}
              </UserBand>
            );
          case 'context':
            return <ContextCard key={extra.id} />;
          case 'usage':
            return <UsageCard key={extra.id} />;
          case 'note':
            return (
              <div
                key={extra.id}
                className="gutter"
                style={{ animation: 'mc-rise-in 200ms var(--ease-expo) both' }}
              >
                <span className={`g-dot note-${extra.tone}`}>
                  {extra.tone === 'ok'
                    ? '✓'
                    : extra.tone === 'skip'
                      ? '–'
                      : extra.tone === 'warn'
                        ? '!'
                        : '↻'}
                </span>
                <span className={`note-text note-${extra.tone}`}>{extra.text}</span>
              </div>
            );
        }
      })}
    </>
  );
}
