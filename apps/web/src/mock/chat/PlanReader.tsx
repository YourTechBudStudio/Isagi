// Throwaway full-pane plan reader for /__mock/chat (Issue #108). A plan can run to several screens, so
// the approval shelf only previews it; this covers the pane with an outline, a reading column and the
// same decisions, so a long plan can be read, navigated and answered in one place.
import { ClipboardList, Maximize2, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { Kbd } from '../../components/Kbd.js';
import type { PlanDecision } from './InteractionShelf.js';
import type { ModeOption } from './modes.js';
import { PLAN, planMeta } from './plan.js';

export function PlanReader({
  open,
  startAt,
  harnessName,
  choices,
  onDecision,
  onClose,
  approved,
}: {
  readonly open: boolean;
  readonly startAt: string | null;
  readonly harnessName: string;
  readonly choices: readonly ModeOption[];
  readonly onDecision: (decision: PlanDecision) => void;
  readonly onClose: () => void;
  /** Set once the plan is approved: the reader becomes read-only reference for the rest of the session. */
  readonly approved: { readonly modeLabel: string; readonly version: number } | null;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const [current, setCurrent] = useState<string>(PLAN.sections[0]?.id ?? '');
  const [feedback, setFeedback] = useState<string | null>(null);

  const jump = (id: string) => {
    const target = scroller.current?.querySelector<HTMLElement>(`[data-section='${id}']`);
    if (target && scroller.current)
      scroller.current.scrollTo({ top: target.offsetTop - 16, behavior: 'smooth' });
    setCurrent(id);
  };

  useEffect(() => {
    if (open && startAt) jump(startAt);
    if (!open) setFeedback(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, startAt]);

  // Scroll-spy: the outline follows whichever section heading last crossed the top of the column.
  useEffect(() => {
    const element = scroller.current;
    if (!open || !element) return;
    const onScroll = () => {
      let active = PLAN.sections[0]?.id ?? '';
      for (const node of element.querySelectorAll<HTMLElement>('[data-section]')) {
        if (node.offsetTop - element.scrollTop <= 48) active = node.dataset.section ?? active;
      }
      setCurrent(active);
    };
    element.addEventListener('scroll', onScroll, { passive: true });
    return () => element.removeEventListener('scroll', onScroll);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      const active = document.activeElement;
      if (active instanceof HTMLTextAreaElement) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const index = PLAN.sections.findIndex((section) => section.id === current);
      if (event.key === 'j' || event.key === 'k') {
        event.preventDefault();
        event.stopPropagation();
        const next = PLAN.sections[index + (event.key === 'j' ? 1 : -1)];
        if (next) jump(next.id);
        return;
      }
      const digit = Number(event.key);
      if (approved) return;
      if (!Number.isInteger(digit) || digit < 1 || digit > choices.length + 1) return;
      event.preventDefault();
      event.stopPropagation();
      const choice = choices[digit - 1];
      if (choice) onDecision({ build: choice });
      else if (digit === choices.length + 1) setFeedback('');
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [open, current, choices, onDecision, approved]);

  return (
    <div
      className={`plan-reader ${open ? 'open' : ''}`}
      role="dialog"
      aria-label="Plan"
      aria-hidden={!open}
    >
      <header className="plan-reader-head">
        <span className="wait-dot" />
        <div className="plan-reader-title">
          <strong>{PLAN.title}</strong>
          <span>
            {harnessName} · {planMeta()}
          </span>
        </div>
        <span className="plan-reader-keys">
          <Kbd>j</Kbd>
          <Kbd>k</Kbd> sections · <Kbd>Esc</Kbd> back
        </span>
        <button
          type="button"
          className="plan-reader-close"
          aria-label="Close plan"
          onClick={onClose}
        >
          <X size={14} />
        </button>
      </header>

      <div className="plan-reader-body">
        <nav className="plan-toc" aria-label="Plan outline">
          <div className="plan-toc-head">Outline</div>
          {PLAN.sections.map((section, index) => (
            <button
              key={section.id}
              type="button"
              className="plan-toc-item"
              aria-current={current === section.id ? 'true' : undefined}
              onClick={() => jump(section.id)}
            >
              <span className="plan-toc-num">{index + 1}</span>
              <span className="plan-toc-label">{section.title}</span>
              {section.steps > 0 ? <span className="plan-toc-steps">{section.steps}</span> : null}
            </button>
          ))}
          <div className="plan-toc-head" style={{ marginTop: 14 }}>
            Files
          </div>
          {PLAN.files.map((file) => (
            <div key={file} className="plan-toc-file" title={file}>
              {file.split('/').slice(-2).join('/')}
            </div>
          ))}
        </nav>

        <div ref={scroller} className="plan-doc">
          <div className="md plan-md">
            <p className="plan-summary">{PLAN.summary}</p>
            {PLAN.sections.map((section, index) => (
              <section key={section.id} data-section={section.id}>
                <h3>
                  <span className="plan-h-num">{index + 1}</span>
                  {section.title}
                </h3>
                {section.body}
              </section>
            ))}
          </div>
        </div>
      </div>

      <footer className="plan-reader-foot">
        {approved ? (
          <div className="plan-approved-foot">
            <span className="g-dot note-ok">✓</span>
            <span>
              Approved · building in {approved.modeLabel}
              {approved.version > 1 ? ` · v${approved.version}` : ''}
            </span>
            <span className="plan-approved-whisper">
              {'// kept for this session; a new session starts without it'}
            </span>
            <button type="button" className="wait-btn" onClick={onClose}>
              Close <Kbd>Esc</Kbd>
            </button>
          </div>
        ) : feedback === null ? (
          <div className="wait-actions">
            {choices.map((choice, index) => (
              <button
                key={choice.id}
                type="button"
                className={`wait-btn ${index === 0 ? 'primary' : ''}`}
                onClick={() => onDecision({ build: choice })}
              >
                <Kbd>{index + 1}</Kbd> Build in {choice.label}
                <span className="mode-dot" data-tone={choice.tone} />
              </button>
            ))}
            <button type="button" className="wait-btn" onClick={() => setFeedback('')}>
              <Kbd>{choices.length + 1}</Kbd> Request changes
            </button>
          </div>
        ) : (
          <form
            className="plan-feedback"
            onSubmit={(event) => {
              event.preventDefault();
              onDecision({ keep: feedback.trim() });
            }}
          >
            <textarea
              autoFocus
              rows={2}
              value={feedback}
              placeholder={`What should ${harnessName} change? Section numbers help, e.g. "3: also cover interrupts".`}
              onChange={(event) => setFeedback(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault();
                  event.currentTarget.form?.requestSubmit();
                }
                if (event.key === 'Escape') {
                  event.stopPropagation();
                  setFeedback(null);
                }
              }}
            />
            <div className="wait-actions">
              <button type="submit" className="wait-btn primary">
                Send back for revision <Kbd>↵</Kbd>
              </button>
              <button type="button" className="wait-btn" onClick={() => setFeedback(null)}>
                Cancel
              </button>
            </div>
          </form>
        )}
      </footer>
    </div>
  );
}

/**
 * The approved plan, docked above the composer for the rest of the native session (the plan belongs to
 * the harness's session id, so a new session drops it). One line; opens the reader read-only.
 */
export function PlanStrip({
  harnessName,
  modeLabel,
  version,
  working,
  onOpen,
}: {
  readonly harnessName: string;
  readonly modeLabel: string;
  readonly version: number;
  readonly working: boolean;
  readonly onOpen: () => void;
}) {
  return (
    <button
      type="button"
      className="plan-strip"
      title={`Approved plan for this ${harnessName} session · open to read it`}
      onClick={onOpen}
    >
      <ClipboardList size={12} className="plan-strip-icon" />
      <span className="plan-strip-label">Plan{version > 1 ? ` v${version}` : ''}</span>
      <span className="plan-strip-title">{PLAN.title}</span>
      <span className="plan-strip-status" data-working={working ? 'true' : undefined}>
        {working ? `building in ${modeLabel}` : `approved · ${modeLabel}`}
      </span>
      <span className="plan-strip-open">
        <Maximize2 size={11} /> Open
      </span>
    </button>
  );
}
