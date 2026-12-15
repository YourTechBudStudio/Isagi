import { useState } from 'react';

import { todoStripCopy as copy } from '../../copy/index.js';
import { checklistGlyph, isChecklistComplete, type StatusStep } from '../../lib/chat/transcript.js';
import { StepRow } from './StepRow.js';

export interface TodoStripProps {
  readonly steps: readonly StatusStep[];
}

/**
 * The current turn's task checklist docked onto the composer's top edge (Variant A). Expands while
 * steps are active and auto-collapses once every step finishes, while staying toggleable on click.
 */
export function TodoStrip({ steps }: TodoStripProps) {
  const doneCount = steps.filter((step) => step.state === 'done').length;
  const total = steps.length;
  const hasFailed = steps.some((step) => step.state === 'failed');
  const active = steps.find((step) => step.state === 'in_progress');
  const allDone = isChecklistComplete(steps);

  const [open, setOpen] = useState(() => !allDone);
  const [prevAllDone, setPrevAllDone] = useState(allDone);
  if (prevAllDone !== allDone) {
    setPrevAllDone(allDone);
    setOpen(!allDone);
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
      <button
        type="button"
        className="todo-strip-head"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
      >
        <span className="todo-strip-tag">
          <span aria-hidden="true">{tagGlyph}</span> <span className="sr-only">{copy.label} </span>
          {doneCount}/{total}
        </span>
        <span className="todo-strip-summary">{summary}</span>
        <span className="todo-strip-caret" aria-hidden="true">
          {open ? '▾' : '▸'}
        </span>
      </button>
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
