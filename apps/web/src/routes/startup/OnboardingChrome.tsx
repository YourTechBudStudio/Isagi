import type { ReactNode } from 'react';

import type { HarnessInterface } from '@isagi/shared/contracts';

import { onboardingCopy } from '../../copy/index.js';
import type { OnboardingStep } from '../../lib/control-plane/policy-form.js';

// The chrome every onboarding step shares: the live step tabs in the boot header,
// the step title, and the footer row (keyboard hint left, actions right). Styles
// live in `onboarding.css`; the stage's `data-experience` restyles the buttons for
// Native TUI.

const STEPS: readonly OnboardingStep[] = [1, 2, 3];

/**
 * The three step tabs, rendered into the boot header. Labels update live with the draft. A tab is
 * a plain button, never a keyboard-shortcut target (`data-step-tabs` keeps the arrow keys off it).
 */
export function OnboardingStepTabs({
  step,
  experience,
  enabledCount,
  docsCount,
  disabled,
  onStep,
}: {
  step: OnboardingStep;
  experience: HarnessInterface;
  enabledCount: number;
  docsCount: number;
  /** Navigation is blocked: a save, retry or rescan is running, or the stage is exiting. */
  disabled: boolean;
  onStep: (step: OnboardingStep) => void;
}) {
  const label: Record<OnboardingStep, string> = {
    1: onboardingCopy.steps.experience(experience),
    2: onboardingCopy.steps.harnesses(enabledCount),
    3: onboardingCopy.steps.skills(docsCount),
  };
  return (
    <nav className="ob-tabs" aria-label={onboardingCopy.steps.navLabel} data-step-tabs="true">
      {STEPS.map((n) => (
        <span key={n} className="contents">
          {n > 1 ? <span aria-hidden="true">·</span> : null}
          <button
            type="button"
            className="ob-tab"
            data-state={n === step ? 'current' : n < step ? 'done' : 'todo'}
            aria-current={n === step ? 'step' : undefined}
            // Skills cannot be reached with nothing selected.
            disabled={disabled || (n === 3 && enabledCount === 0)}
            onClick={() => onStep(n)}
          >
            {label[n]}
          </button>
        </span>
      ))}
    </nav>
  );
}

/** A step's heading and subtitle; `aside` sits right of it (the theme switch, Rescan). */
export function StepHead({
  title,
  subtitle,
  aside,
}: {
  title: string;
  subtitle: ReactNode;
  aside?: ReactNode;
}) {
  return (
    <div className="ob-step-head">
      <div className="ob-title">
        <h1>{title}</h1>
        <p>{subtitle}</p>
      </div>
      {aside}
    </div>
  );
}

/** The footer row: the step's keyboard hint (or an amber hint when blocked), then its actions. */
export function StepFooter({
  whisper,
  tone = 'quiet',
  children,
}: {
  whisper: string;
  tone?: 'quiet' | 'warn';
  children: ReactNode;
}) {
  return (
    <div className="ob-foot">
      <span className="ob-foot-whisper" data-tone={tone}>
        {whisper}
      </span>
      <div className="ob-foot-actions">{children}</div>
    </div>
  );
}

export function BackButton({ disabled, onClick }: { disabled: boolean; onClick: () => void }) {
  return (
    <button type="button" className="ob-ghost" disabled={disabled} onClick={onClick}>
      {onboardingCopy.steps.back}
    </button>
  );
}

/** An inline failure line: a Rescan that failed, or a Launch that was refused. */
export function InlineError({ className, children }: { className: string; children: ReactNode }) {
  return (
    <p className={className} role="alert">
      {children}
    </p>
  );
}
