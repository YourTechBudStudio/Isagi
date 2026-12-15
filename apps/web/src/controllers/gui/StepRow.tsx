import { checklistCopy } from '../../copy/index.js';
import type { StatusStep, StatusStepState } from '../../lib/chat/transcript.js';

const stepGlyph: Readonly<Record<StatusStepState, string>> = {
  done: '✓',
  in_progress: '●',
  pending: '○',
  skipped: '–',
  failed: '!',
};

/** One checklist step row, shared between the docked `TodoStrip` and inline subagent `StepList`. */
export function StepRow({
  step,
  compact = false,
}: {
  readonly step: StatusStep;
  readonly compact?: boolean | undefined;
}) {
  return (
    <li className={compact ? 'step-row step-row-compact' : 'step-row'} data-step-state={step.state}>
      <span className="step-glyph" aria-hidden="true">
        {stepGlyph[step.state]}
      </span>
      <span className="sr-only">{checklistCopy.states[step.state]}: </span>
      <span className="step-title">{step.title}</span>
    </li>
  );
}
