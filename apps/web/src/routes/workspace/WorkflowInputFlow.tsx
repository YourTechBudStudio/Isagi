import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';

import type { WorkflowQuestionSpecDto } from '@isagi/shared/contracts';

import { InputFlowScreenView } from '../../components/input-flow/index.js';
import { paletteCopy, phoneShellCopy } from '../../copy/index.js';
import { useKeyboardSelection } from '../../hooks/useKeyboardSelection.js';
import {
  asStringArray,
  defaultWorkflowAnswers,
  defaultWorkflowSelectedIndex,
  resolveWorkflowAccept,
  toggleStringValue,
  workflowQuestionToInputFlowScreen,
  workflowSelectableLength,
  type WorkflowInputAnswer,
  type WorkflowInputAnswers,
} from '../../lib/palette/workflow-input-flow.js';

export type { WorkflowInputAnswers };

/** A half-written answer, held by whoever outlives the form. */
export interface WorkflowInputDraft {
  readonly key: string | number;
  readonly answers: WorkflowInputAnswers;
  readonly stepIndex: number;
}

export function WorkflowInputFlow({
  questions,
  draftKey,
  disabled = false,
  autoFocus = false,
  touch = false,
  savedDraft,
  actionsClassName = 'px-3 pt-1 pb-3',
  onSubmit,
  onBack,
}: {
  readonly questions: readonly WorkflowQuestionSpecDto[];
  /**
   * What this draft belongs to.
   *
   * When a caller supplies one, the form resets only when the identity changes — not whenever the
   * question array happens to be a new object. A run's summary is republished on every committed
   * transition, so without this a person's half-typed answer would be wiped by an unrelated step,
   * and an answer typed against a wait the run has already left would be carried into the next one.
   */
  readonly draftKey?: string | number | undefined;
  readonly disabled?: boolean | undefined;
  readonly autoFocus?: boolean | undefined;
  /** Shows Back and Continue as buttons, where there may be no Enter or Escape to press. */
  readonly touch?: boolean | undefined;
  /**
   * Keeps the draft while the form itself is unmounted, as when its sheet is closed. It is picked up
   * again only under the same `draftKey`.
   */
  readonly savedDraft?: RefObject<WorkflowInputDraft | null> | undefined;
  /** Spacing and placement of the touch buttons. */
  readonly actionsClassName?: string | undefined;
  readonly onSubmit: (answers: WorkflowInputAnswers) => void;
  readonly onBack?: (() => void) | undefined;
}) {
  const defaults = useMemo(() => defaultWorkflowAnswers(questions), [questions]);
  const [restored] = useState(() => {
    const saved = savedDraft?.current;
    return saved && saved.key === draftKey ? saved : null;
  });
  const [answers, setAnswers] = useState<WorkflowInputAnswers>(restored?.answers ?? defaults);
  const [stepIndex, setStepIndex] = useState(restored?.stepIndex ?? 0);
  const [error, setError] = useState<string | null>(null);

  const question = questions[stepIndex];
  const value = question ? answers[question.key] : undefined;

  // Read through a ref so the reset uses the live questions without making their identity the
  // trigger. `draftKey ?? defaults` keeps the palette's existing identity-based behaviour, where
  // one screen's questions are stable for as long as the screen is.
  const questionsRef = useRef(questions);
  questionsRef.current = questions;
  const resetToken = draftKey ?? defaults;

  const draftedFor = useRef(resetToken);
  useEffect(() => {
    // The first draft is already in place, and may be a restored one.
    if (draftedFor.current === resetToken) return;
    draftedFor.current = resetToken;
    setAnswers(defaultWorkflowAnswers(questionsRef.current));
    setStepIndex(0);
    setError(null);
  }, [resetToken]);

  useEffect(() => {
    if (savedDraft && draftKey !== undefined && draftedFor.current === draftKey) {
      savedDraft.current = { key: draftKey, answers, stepIndex };
    }
    // Saved when the draft changes, not when its identity does: that render still holds the old one.
  }, [answers, stepIndex]);

  const updateAnswer = (key: string, next: WorkflowInputAnswer) => {
    setAnswers((current) => ({ ...current, [key]: next }));
    setError(null);
  };

  const finishOrAdvance = (nextAnswers: WorkflowInputAnswers) => {
    if (stepIndex >= questions.length - 1) {
      onSubmit(nextAnswers);
      return;
    }
    setStepIndex((current) => current + 1);
    setError(null);
  };

  // Handlers run on user events (after render), so they read the live highlight
  // from a ref rather than closing over a stale value — and the hook can be
  // wired before `selectedIndex` exists.
  const selectedIndexRef = useRef<number | null>(null);

  const accept = () => {
    if (!question) {
      onSubmit(answers);
      return;
    }
    const result = resolveWorkflowAccept(question, value, selectedIndexRef.current);
    if (result.kind === 'error') {
      setError(result.message);
      return;
    }
    if (result.kind === 'pick') {
      const nextAnswers = { ...answers, [question.key]: result.value };
      setAnswers(nextAnswers);
      setError(null);
      finishOrAdvance(nextAnswers);
      return;
    }
    finishOrAdvance(answers);
  };

  const pick = (index: number) => {
    if (!question) return;
    if (question.kind !== 'select' && question.kind !== 'multi-select') return;
    const option = question.options[index];
    if (!option) return;

    if (question.kind === 'multi-select') {
      updateAnswer(question.key, toggleStringValue(asStringArray(value), option.value));
      return;
    }

    const nextAnswers = { ...answers, [question.key]: option.value };
    setAnswers(nextAnswers);
    setError(null);
    finishOrAdvance(nextAnswers);
  };

  const toggleConfirm = () => {
    if (!question || question.kind !== 'confirm') return;
    updateAnswer(question.key, value !== true);
  };

  const back = () => {
    if (stepIndex === 0) {
      onBack?.();
      return;
    }
    setStepIndex((current) => current - 1);
    setError(null);
  };

  // A confirm sitting at `false` accepts by flipping to `true`; everything else
  // accepts by validating/advancing. Computed from the question + value so the
  // hook can be wired without the rendered screen.
  const isUnconfirmedConfirm = question?.kind === 'confirm' && value !== true;

  const selection = useKeyboardSelection({
    length: question ? workflowSelectableLength(question) : 0,
    snapKey: String(stepIndex),
    defaultIndex: question ? defaultWorkflowSelectedIndex(question, value) : null,
    capabilities: {
      back: onBack !== undefined,
      // Space toggles the highlighted option for multi-select (the only kind
      // where Enter advances rather than selects).
      toggle: question?.kind === 'multi-select',
    },
    handlers: {
      onAccept: isUnconfirmedConfirm ? toggleConfirm : accept,
      onBack: onBack ? back : undefined,
      onToggleHighlighted: () => {
        const index = selectedIndexRef.current;
        if (index !== null) pick(index);
      },
    },
  });
  selectedIndexRef.current = selection.selectedIndex;

  const screen = question
    ? workflowQuestionToInputFlowScreen({
        question,
        value,
        selectedIndex: selection.selectedIndex,
        error,
      })
    : null;

  if (!screen) {
    return null;
  }

  const canGoBack = stepIndex > 0 || onBack !== undefined;
  // A single choice advances when it is picked.
  const needsContinue =
    screen.kind === 'text' || screen.kind === 'confirm' || screen.kind === 'multi-select';

  const view = (
    <InputFlowScreenView
      screen={touch && screen.kind === 'multi-select' ? { ...screen, hint: undefined } : screen}
      disabled={disabled}
      autoFocus={autoFocus}
      touch={touch}
      onKeyDown={selection.onKeyDown}
      onQueryChange={(query) => {
        if (question?.kind === 'text') {
          updateAnswer(question.key, query);
        }
      }}
      onPick={pick}
      onToggle={toggleConfirm}
      onAccept={accept}
    />
  );

  if (!touch) {
    return view;
  }
  return (
    <>
      {view}
      {canGoBack || needsContinue ? (
        <div className={`flex justify-end gap-2 ${actionsClassName}`}>
          {canGoBack ? (
            <button
              type="button"
              disabled={disabled}
              onClick={back}
              className="min-h-11 rounded-md bg-tint/6 px-4 font-mono text-[12px] text-fg-muted disabled:opacity-50"
            >
              {phoneShellCopy.back}
            </button>
          ) : null}
          {needsContinue ? (
            <button
              type="button"
              disabled={disabled}
              onClick={accept}
              className="min-h-11 rounded-md bg-blue/16 px-4 font-mono text-[12px] text-blue disabled:opacity-50"
            >
              {paletteCopy.flow.continue}
            </button>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
