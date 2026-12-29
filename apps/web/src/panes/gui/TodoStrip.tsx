import { X } from 'lucide-react';
import { useState } from 'react';

import { todoStripCopy as copy } from '../../copy/index.js';
import { checklistGlyph, isChecklistComplete, type StatusStep } from '../../lib/chat/transcript.js';
import { StepRow } from './StepRow.js';

export interface TodoStripProps {
  readonly steps: readonly StatusStep[];
  readonly busy: boolean;
  readonly onDismiss?: () => void;
}

/**
 * The current task checklist docked onto the composer's top edge (Variant A). Expands while a turn
 * is active with incomplete steps, collapses when idle or once every step finishes, stays
 * toggleable on click, and offers a manual dismiss button for stale checklists.
 */
export function TodoStrip({ steps, busy, onDismiss }: TodoStripProps) {
  const doneCount = steps.filter((step) => step.state === 'done').length;
  const total = steps.length;
  const hasFailed = steps.some((step) => step.state === 'failed');
  const active = steps.find((step) => step.state === 'in_progress');
  const allDone = isChecklistComplete(steps);
  const autoOpen = busy && !allDone;

  const [open, setOpen] = useState(() => autoOpen);
  const [prevAutoOpen, setPrevAutoOpen] = useState(autoOpen);
  if (prevAutoOpen !== autoOpen) {
    setPrevAutoOpen(autoOpen);
    setOpen(autoOpen);
  }

  const pct = total === 0 ? 0 : Math.round((doneCount / total) * 100);
  const summary = allDone
    ? copy.allDone
    : (active?.title ?? steps.find((step) => step.state === 'pending')?.title ?? copy.label);
  const state = hasFailed ? 'failed' : allDone ? 'done' : 'active';

  const glyph = checklistGlyph(steps);
  const tagGlyph = glyph === '◦' ? '●' : glyph;

  return (
    <div className="deck-strip todo-strip" data-state={state}>
      <div className="todo-strip-head">
        <button
          type="button"
          className="todo-strip-toggle"
          aria-expanded={open}
          onClick={() => setOpen((current) => !current)}
        >
          <span className="todo-strip-tag">
            <span aria-hidden="true">{tagGlyph}</span>{' '}
            <span className="sr-only">{copy.label} </span>
            {doneCount}/{total}
          </span>
          <span className="todo-strip-summary">{summary}</span>
          <span className="todo-strip-caret" aria-hidden="true">
            {open ? '▾' : '▸'}
          </span>
        </button>
        {onDismiss !== undefined ? (
          <button
            type="button"
            className="todo-strip-dismiss"
            aria-label={copy.dismiss}
            title={copy.dismiss}
            onClick={onDismiss}
          >
            <X size={12} aria-hidden="true" />
          </button>
        ) : null}
      </div>
      <div
        className="todo-strip-body-wrap"
        data-open={open ? 'true' : 'false'}
        inert={!open}
        aria-hidden={!open}
      >
        <div className="todo-strip-body-inner">
          <div className="todo-strip-progress" aria-hidden="true">
            <div className="todo-strip-progress-fill" style={{ width: `${pct}%` }} />
          </div>
          <ul className="todo-strip-list">
            {steps.map((step, index) => (
              <StepRow key={`${index}-${step.title}`} step={step} compact />
            ))}
          </ul>
        </div>
      </div>
    </div>
  );
}
