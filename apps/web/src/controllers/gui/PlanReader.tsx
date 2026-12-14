import { X } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { Kbd } from '../../components/Kbd.js';
import { planReaderCopy as copy, interactionShelfCopy } from '../../copy/index.js';
import { parsePlanDocument } from '../../lib/chat/plan-document.js';
import { isEditableEventTarget } from '../../lib/shortcuts/editable.js';
import { useRegistry } from '../../lib/state/registry.js';
import { paneFocusAllowed } from '../../lib/workspace/activation.js';
import { InlineMarkdown, Markdown } from './Markdown.js';
import { composerIn, planMeta, shelfKeyboardHome, type BuildModeOption } from './shelf-model.js';

/** How far below the column's top a heading counts as the current section. */
const scrollSpyOffset = 48;

export type PlanReaderMode =
  | {
      readonly kind: 'review';
      readonly modes: readonly BuildModeOption[];
      readonly pending: boolean;
      readonly error: string | null;
      readonly onBuild: (index: number) => void;
      readonly onRevise: (feedback: string) => void;
    }
  | { readonly kind: 'approved'; readonly modeLabel: string; readonly version: number };

/**
 * A plan, read in full over the pane: outline and touched files on the left, the plan in a reading
 * column, decisions pinned below. Opened from the plan shelf while the plan is under review, or from
 * the approved-plan strip as a read-only reference. `j`/`k` move between sections, digits decide,
 * and `Escape` (captured before anything else in the pane sees it) goes back.
 */
export function PlanReader({
  open,
  plan: livePlan,
  startAt,
  harnessName,
  focused,
  mode: liveMode,
  onClose,
}: {
  readonly open: boolean;
  readonly plan: { readonly title: string; readonly markdown: string } | null;
  readonly startAt: string | null;
  readonly harnessName: string;
  readonly focused: boolean;
  readonly mode: PlanReaderMode | null;
  readonly onClose: () => void;
}) {
  // The last plan stays drawn while the reader slides away.
  const [kept, setKept] = useState({ plan: livePlan, mode: liveMode });
  useEffect(() => {
    if (open && livePlan !== null) setKept({ plan: livePlan, mode: liveMode });
  }, [open, livePlan, liveMode]);
  const plan = open ? livePlan : kept.plan;
  const mode = open ? liveMode : kept.mode;
  const view = useMemo(() => parsePlanDocument(plan?.markdown ?? ''), [plan?.markdown]);
  const scroller = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLDivElement>(null);
  // Closing with focus inside (a click in the outline, the feedback box), the reader hands it back
  // before it goes inert: to a request still waiting on the shelf, else the composer. Inert is set
  // here, after the hand-off, so the browser never drops that focus to the body first.
  useLayoutEffect(() => {
    const element = root.current;
    if (!element) return;
    const pane = element.closest<HTMLElement>('.gui-pane');
    if (!open && pane !== null && element.contains(document.activeElement)) {
      (shelfKeyboardHome(pane) ?? composerIn(pane) ?? pane).focus({ preventScroll: true });
    }
    element.inert = !open;
  }, [open]);
  const [current, setCurrent] = useState<string>(view.sections[0]?.id ?? '');
  const [feedback, setFeedback] = useState<string | null>(null);

  const jump = useCallback((id: string) => {
    const element = scroller.current;
    const target = element?.querySelector<HTMLElement>(`[data-section="${CSS.escape(id)}"]`);
    if (element && target) element.scrollTo({ top: target.offsetTop - 16, behavior: 'smooth' });
    setCurrent(id);
  }, []);

  useEffect(() => {
    if (!open) {
      setFeedback(null);
      return;
    }
    if (startAt !== null) jump(startAt);
    else {
      scroller.current?.scrollTo({ top: 0 });
      setCurrent(view.sections[0]?.id ?? '');
    }
  }, [open, startAt, jump, view.sections]);

  // Scroll-spy: the outline follows the last section heading that crossed the column's top. At the
  // very end the last section is current, even when it is too short to reach the top.
  useEffect(() => {
    const element = scroller.current;
    if (!open || !element) return;
    const onScroll = () => {
      let active = view.sections[0]?.id ?? '';
      for (const node of element.querySelectorAll<HTMLElement>('[data-section]')) {
        if (node.offsetTop - element.scrollTop <= scrollSpyOffset) {
          active = node.dataset.section ?? active;
        }
      }
      const atEnd = element.scrollTop + element.clientHeight >= element.scrollHeight - 2;
      setCurrent(atEnd ? (view.sections.at(-1)?.id ?? active) : active);
    };
    element.addEventListener('scroll', onScroll, { passive: true });
    return () => element.removeEventListener('scroll', onScroll);
  }, [open, view.sections]);

  const registry = useRegistry();
  const review = mode?.kind === 'review' ? mode : null;
  useEffect(() => {
    if (!open || !focused) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      // An open palette, drawer or inspector owns the keyboard, Escape included: none of the
      // reader's keys (a digit builds the plan) may act behind it.
      if (!paneFocusAllowed(registry)) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        if (feedback !== null) setFeedback(null);
        else onClose();
        return;
      }
      if (isEditableEventTarget(event.target)) return;
      const index = view.sections.findIndex((section) => section.id === current);
      if (event.key === 'j' || event.key === 'k') {
        event.preventDefault();
        event.stopPropagation();
        const next = view.sections[Math.max(0, index) + (event.key === 'j' ? 1 : -1)];
        if (next) jump(next.id);
        return;
      }
      if (review === null || review.pending || !/^[1-9]$/.test(event.key)) return;
      const digit = Number(event.key);
      if (digit > review.modes.length + 1) return;
      event.preventDefault();
      event.stopPropagation();
      if (digit <= review.modes.length) review.onBuild(digit - 1);
      // The feedback box takes focus once the key is done, so its digit is never typed there.
      else window.setTimeout(() => setFeedback(''), 0);
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [open, focused, current, view.sections, review, feedback, jump, onClose, registry]);

  return (
    <div
      ref={root}
      className={`plan-reader ${open ? 'open' : ''}`}
      role="dialog"
      aria-label={copy.label}
      aria-hidden={!open}
    >
      <header className="plan-reader-head">
        <span className="wait-dot" />
        <div className="plan-reader-title">
          <strong>
            <InlineMarkdown source={plan?.title ?? ''} />
          </strong>
          <span>
            {harnessName} · {planMeta(view)}
          </span>
        </div>
        <span className="plan-reader-keys">
          <Kbd>j</Kbd>
          <Kbd>k</Kbd> {copy.keys.sections} · <Kbd>Esc</Kbd> {copy.keys.back}
        </span>
        <button
          type="button"
          className="plan-reader-close"
          aria-label={copy.close}
          onClick={onClose}
        >
          <X size={14} />
        </button>
      </header>

      <div className="plan-reader-body">
        <nav className="plan-toc" aria-label={copy.outline}>
          <div className="plan-toc-head">{copy.outline}</div>
          {view.sections.map((section, index) => (
            <button
              key={section.id}
              type="button"
              className="plan-toc-item"
              aria-current={current === section.id ? 'true' : undefined}
              onClick={() => jump(section.id)}
            >
              <span className="plan-toc-num">{index + 1}</span>
              <InlineMarkdown className="plan-toc-label" source={section.title} />
              {section.steps > 0 ? <span className="plan-toc-steps">{section.steps}</span> : null}
            </button>
          ))}
          {view.files.length > 0 ? (
            <>
              <div className="plan-toc-head plan-toc-files">{copy.files}</div>
              {view.files.map((file) => (
                <div key={file} className="plan-toc-file" title={file}>
                  {file.split('/').slice(-2).join('/')}
                </div>
              ))}
            </>
          ) : null}
        </nav>

        <div ref={scroller} className="plan-doc">
          <div className="md plan-md">
            {view.summary !== '' ? (
              <Markdown className="plan-summary" source={view.summary} />
            ) : null}
            {view.sections.map((section, index) => (
              <section key={section.id} data-section={section.id}>
                <h3>
                  <span className="plan-h-num">{index + 1}</span>
                  <InlineMarkdown source={section.title} />
                </h3>
                <Markdown className="plan-section-body" source={section.markdown} />
              </section>
            ))}
          </div>
        </div>
      </div>

      <footer className="plan-reader-foot">
        {mode?.kind === 'approved' ? (
          <div className="plan-approved-foot">
            <span className="g-dot note-ok">✓</span>
            <span>{copy.approved(mode.modeLabel, mode.version)}</span>
            <span className="plan-approved-whisper">{copy.approvedWhisper}</span>
            <button type="button" className="wait-btn" onClick={onClose}>
              {copy.closeButton} <Kbd>Esc</Kbd>
            </button>
          </div>
        ) : review !== null && feedback === null ? (
          <div className="wait-actions">
            {review.modes.map((option, index) => (
              <button
                key={option.id}
                type="button"
                disabled={review.pending}
                className={`wait-btn ${index === 0 ? 'primary' : ''}`}
                onClick={() => review.onBuild(index)}
              >
                <Kbd>{index + 1}</Kbd> {interactionShelfCopy.plan.build(option.label)}
                <span className="mode-dot" data-tone={option.tone} />
              </button>
            ))}
            <button
              type="button"
              className="wait-btn"
              disabled={review.pending}
              onClick={() => setFeedback('')}
            >
              <Kbd>{review.modes.length + 1}</Kbd> {interactionShelfCopy.plan.requestChanges}
            </button>
            {review.error !== null ? (
              <span className="wait-error" role="alert">
                {interactionShelfCopy.failed(review.error)}
              </span>
            ) : null}
          </div>
        ) : review !== null && feedback !== null ? (
          <form
            className="plan-feedback"
            onSubmit={(event) => {
              event.preventDefault();
              const text = feedback.trim();
              if (text !== '' && !review.pending) review.onRevise(text);
            }}
          >
            <textarea
              autoFocus
              rows={2}
              value={feedback}
              placeholder={copy.feedbackPlaceholder(harnessName)}
              onChange={(event) => setFeedback(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault();
                  event.currentTarget.form?.requestSubmit();
                }
              }}
            />
            <div className="wait-actions">
              <button
                type="submit"
                className="wait-btn primary"
                disabled={review.pending || feedback.trim() === ''}
              >
                {copy.sendBack} <Kbd>↵</Kbd>
              </button>
              <button type="button" className="wait-btn" onClick={() => setFeedback(null)}>
                {copy.cancel}
              </button>
              {review.error !== null ? (
                <span className="wait-error" role="alert">
                  {interactionShelfCopy.failed(review.error)}
                </span>
              ) : null}
            </div>
          </form>
        ) : null}
      </footer>
    </div>
  );
}
