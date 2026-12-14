// Throwaway approval & multi-tab question shelf for /__mock/chat (Issue #108). It lives inside the
// composer deck, collapses to a single line so the transcript stays readable, and drives every
// archetype the story names: single-select, multiSelect, conditional custom answer, 0-option
// free text and isSecret masking, plus a guarded Submit review tab.
import { useEffect, useRef, useState } from 'react';

import { Kbd } from '../../components/Kbd.js';
import { APPROVAL, type Question, QUESTIONS } from './fixtures.js';
import type { ModeOption } from './modes.js';
import { PLAN, planMeta } from './plan.js';
import type { Answer, Wait } from './scenario.js';

type QuestionWait = Extract<Wait, { kind: 'question' }>;

function isAnswered(question: Question, answer: Answer | undefined): boolean {
  if (answer === undefined) return false;
  if (question.multiSelect) return Array.isArray(answer) && answer.length > 0;
  return String(answer).trim().length > 0;
}

function reviewText(question: Question, answer: Answer): string {
  if (question.isSecret) return '••••••••••••';
  return Array.isArray(answer) ? answer.join(', ') : String(answer);
}

function nextTab(wait: QuestionWait, answers: QuestionWait['answers']): number {
  const after = QUESTIONS.findIndex(
    (question, index) => index > wait.idx && !isAnswered(question, answers[index]),
  );
  if (after !== -1) return after;
  const any = QUESTIONS.findIndex((question, index) => !isAnswered(question, answers[index]));
  return any !== -1 ? any : QUESTIONS.length;
}

/** Approving a plan picks the mode to build in; `keep` sends it back for revision, with optional feedback. */
export type PlanDecision = { readonly build: ModeOption } | { readonly keep: string };

export function InteractionShelf({
  wait,
  onUpdate,
  onResolve,
  planChoices,
  onPlanDecision,
  onOpenPlan,
}: {
  readonly wait: Wait | null;
  readonly onUpdate: (wait: Wait) => void;
  readonly onResolve: (summary: string) => void;
  readonly planChoices: readonly ModeOption[];
  readonly onPlanDecision: (decision: PlanDecision) => void;
  readonly onOpenPlan: (sectionId: string | null) => void;
}) {
  // Keep the last wait mounted while the shelf folds closed, so it collapses instead of blinking out.
  const [shown, setShown] = useState<Wait | null>(wait);
  useEffect(() => {
    if (wait) setShown(wait);
  }, [wait]);
  const body = wait ?? shown;

  useShelfKeys(wait, onUpdate, onResolve, planChoices.length + 1);

  return (
    <div className={`wait-shelf ${wait ? 'open' : ''}`} aria-live="polite">
      <div className="wait-inner">
        <div className="wait-body">
          {body?.kind === 'approval' ? (
            <ApprovalBody wait={body} onUpdate={onUpdate} onResolve={onResolve} />
          ) : body?.kind === 'plan' ? (
            <PlanBody
              wait={body}
              onUpdate={onUpdate}
              choices={planChoices}
              onDecision={onPlanDecision}
              onOpen={onOpenPlan}
            />
          ) : body?.kind === 'question' ? (
            <QuestionBody wait={body} onUpdate={onUpdate} onResolve={onResolve} />
          ) : null}
        </div>
      </div>
    </div>
  );
}

function CollapseButton({ onClick }: { readonly onClick: () => void }) {
  return (
    <button
      type="button"
      className="wait-collapse-btn"
      title="Collapse to read chat"
      onClick={onClick}
    >
      Collapse ▾
    </button>
  );
}

function CollapsedBar({
  label,
  detail,
  onExpand,
}: {
  readonly label: string;
  readonly detail: string;
  readonly onExpand: () => void;
}) {
  return (
    <button type="button" className="wait-collapsed-bar" onClick={onExpand}>
      <span className="wait-dot" />
      <span>{label}</span>
      <span className="muted">· {detail}</span>
      <span className="expand">Expand ▴</span>
    </button>
  );
}

function ApprovalBody({
  wait,
  onUpdate,
  onResolve,
}: {
  readonly wait: Extract<Wait, { kind: 'approval' }>;
  readonly onUpdate: (wait: Wait) => void;
  readonly onResolve: (summary: string) => void;
}) {
  const toggle = () => onUpdate({ ...wait, collapsed: !wait.collapsed });
  if (wait.collapsed)
    return <CollapsedBar label="Needs approval" detail={APPROVAL.command} onExpand={toggle} />;
  return (
    <>
      <div className="wait-head">
        <span className="wait-dot" />
        <span>Needs approval · {APPROVAL.title}</span>
        <CollapseButton onClick={toggle} />
      </div>
      <div className="wait-cmd">
        <span>{APPROVAL.command}</span>
        <small>{APPROVAL.cwd}</small>
      </div>
      <div className="wait-actions">
        {APPROVAL.choices.map((choice, index) => (
          <button
            key={choice.label}
            type="button"
            className={`wait-btn ${choice.tone === 'primary' ? 'primary' : choice.tone === 'deny' ? 'deny' : ''}`}
            onClick={() => onResolve(choice.resolved)}
          >
            <Kbd>{index + 1}</Kbd> {choice.label}
          </button>
        ))}
      </div>
    </>
  );
}

function PlanBody({
  wait,
  onUpdate,
  choices,
  onDecision,
  onOpen,
}: {
  readonly wait: Extract<Wait, { kind: 'plan' }>;
  readonly onUpdate: (wait: Wait) => void;
  readonly choices: readonly ModeOption[];
  readonly onDecision: (decision: PlanDecision) => void;
  readonly onOpen: (sectionId: string | null) => void;
}) {
  const toggle = () => onUpdate({ ...wait, collapsed: !wait.collapsed });
  if (wait.collapsed)
    return <CollapsedBar label="Plan ready" detail={PLAN.title} onExpand={toggle} />;
  return (
    <div className="wait-plan">
      <div className="wait-head">
        <span className="wait-dot" />
        <span>Plan ready · approve to build</span>
        <button type="button" className="plan-open-btn" onClick={() => onOpen(null)}>
          Open plan <Kbd>O</Kbd>
        </button>
        <CollapseButton onClick={toggle} />
      </div>
      <div className="wait-cmd plan-well">
        <strong>{PLAN.title}</strong>
        <span className="plan-meta">{planMeta()}</span>
        <p className="plan-preview-summary">{PLAN.summary}</p>
        <ol className="plan-outline">
          {PLAN.sections.map((section) => (
            <li key={section.id}>
              <button type="button" onClick={() => onOpen(section.id)}>
                <span>{section.title}</span>
                {section.steps > 0 ? <small>{section.steps} steps</small> : null}
              </button>
            </li>
          ))}
        </ol>
      </div>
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
        <button
          type="button"
          className="wait-btn"
          onClick={() => document.querySelector<HTMLTextAreaElement>('.mc .prompt-ta')?.focus()}
        >
          <Kbd>{choices.length + 1}</Kbd> Request changes
        </button>
        <span className="wait-foot-hint">type what to change below</span>
      </div>
    </div>
  );
}

function QuestionBody({
  wait,
  onUpdate,
  onResolve,
}: {
  readonly wait: QuestionWait;
  readonly onUpdate: (wait: Wait) => void;
  readonly onResolve: (summary: string) => void;
}) {
  const { idx, answers } = wait;
  const submitIdx = QUESTIONS.length;
  const answeredCount = QUESTIONS.filter((question, index) =>
    isAnswered(question, answers[index]),
  ).length;
  const allAnswered = answeredCount === QUESTIONS.length;
  const toggle = () => onUpdate({ ...wait, collapsed: !wait.collapsed });
  const jump = (to: number) => onUpdate({ ...wait, idx: to });

  if (wait.collapsed) {
    return (
      <CollapsedBar
        label={`Questions (${answeredCount}/${QUESTIONS.length} answered)`}
        detail={idx === submitIdx ? 'Ready to submit' : (QUESTIONS[idx]?.tab ?? `Q${idx + 1}`)}
        onExpand={toggle}
      />
    );
  }

  const head = (
    <div className="wait-head">
      <span className="wait-dot" />
      <div className="wait-tabs" role="tablist">
        {QUESTIONS.map((question, index) => (
          <button
            key={question.tab}
            type="button"
            role="tab"
            aria-selected={index === idx}
            className={`wait-tab ${index === idx ? 'current' : ''}`}
            onClick={() => jump(index)}
          >
            <span>{question.tab}</span>
            {isAnswered(question, answers[index]) ? <span className="wait-tab-chk">✓</span> : null}
          </button>
        ))}
        <button
          type="button"
          role="tab"
          aria-selected={idx === submitIdx}
          className={`wait-tab ${idx === submitIdx ? 'current' : ''}`}
          onClick={() => jump(submitIdx)}
        >
          <span>Submit</span>
        </button>
      </div>
      <CollapseButton onClick={toggle} />
    </div>
  );

  if (idx === submitIdx) {
    const submit = () => {
      if (!allAnswered) return;
      onResolve(
        `Submitted answers — ${QUESTIONS.map((question, index) => `${question.tab}: ${reviewText(question, answers[index] ?? '')}`).join(' · ')}`,
      );
    };
    return (
      <>
        {head}
        <div className="wait-review">
          {QUESTIONS.map((question, index) => {
            const answer = answers[index];
            return (
              <div key={question.tab} className="wait-review-row">
                <strong>{question.tab}:</strong>
                {answer !== undefined && isAnswered(question, answer) ? (
                  <span>{reviewText(question, answer)}</span>
                ) : (
                  <span className="missing">
                    Unanswered —{' '}
                    <button
                      type="button"
                      onClick={() => jump(index)}
                      style={{
                        appearance: 'none',
                        border: 0,
                        background: 'transparent',
                        color: 'var(--color-cyan)',
                        font: 'inherit',
                        cursor: 'pointer',
                        textDecoration: 'underline',
                        padding: 0,
                      }}
                    >
                      answer now
                    </button>
                  </span>
                )}
              </div>
            );
          })}
        </div>
        <div className="wait-q-foot">
          <div className="wait-actions">
            <button
              type="button"
              className="wait-btn primary"
              disabled={!allAnswered}
              onClick={submit}
            >
              <Kbd>↵</Kbd> Submit answers
            </button>
            <button
              type="button"
              className="wait-btn deny"
              onClick={() => onResolve('Cancelled question prompt')}
            >
              Cancel
            </button>
          </div>
          <span className="wait-foot-hint">
            {allAnswered ? 'All answered · ready' : `${answeredCount}/${QUESTIONS.length} answered`}
          </span>
        </div>
      </>
    );
  }

  const question = QUESTIONS[idx];
  if (!question) return head;
  const picked = answers[idx];
  const advanceWith = (answer: Answer) => {
    const nextAnswers = { ...answers, [idx]: answer };
    onUpdate({ ...wait, answers: nextAnswers, idx: nextTab(wait, nextAnswers) });
  };

  if (question.options.length === 0) {
    return (
      <>
        {head}
        <div className="wait-q-text">{question.prompt}</div>
        <FreeText
          key={idx}
          question={question}
          initial={typeof picked === 'string' ? picked : ''}
          revealed={wait.secretRevealed}
          onReveal={(value) =>
            onUpdate({
              ...wait,
              secretRevealed: !wait.secretRevealed,
              answers: value ? { ...answers, [idx]: value } : answers,
            })
          }
          onSave={advanceWith}
        />
      </>
    );
  }

  const selected =
    question.multiSelect && Array.isArray(picked) ? (picked as readonly string[]) : [];
  const customValue = question.multiSelect
    ? (selected.find((value) => !question.options.some((option) => option.label === value)) ?? '')
    : typeof picked === 'string' && !question.options.some((option) => option.label === picked)
      ? picked
      : '';
  const pick = (optionIndex: number) => {
    const option = question.options[optionIndex];
    if (!option) return;
    if (question.multiSelect) {
      const next = selected.includes(option.label)
        ? selected.filter((value) => value !== option.label)
        : [...selected, option.label];
      onUpdate({ ...wait, answers: { ...answers, [idx]: next } });
      return;
    }
    advanceWith(option.label);
  };

  return (
    <>
      {head}
      <div className="wait-q-text">{question.prompt}</div>
      <div className="wait-opts">
        {question.options.map((option, optionIndex) => {
          const checked = question.multiSelect
            ? selected.includes(option.label)
            : picked === option.label;
          return (
            <button
              key={option.label}
              type="button"
              className="wait-opt"
              aria-checked={checked}
              onClick={() => pick(optionIndex)}
            >
              {question.multiSelect ? (
                <span className="wait-chk">{checked ? '✓' : ''}</span>
              ) : (
                <Kbd>{optionIndex + 1}</Kbd>
              )}
              <span className="wait-opt-meta">
                <strong>
                  {option.label}
                  {option.rec ? <span className="wait-rec">Recommended</span> : null}
                </strong>
                <span>{option.desc}</span>
              </span>
              {!question.multiSelect ? <span className="wait-opt-check">✓</span> : null}
            </button>
          );
        })}
        {question.allowCustomAnswer ? (
          <div className="wait-other-row">
            <Kbd>{question.options.length + 1}</Kbd>
            <input
              key={idx}
              type="text"
              className="wait-other-input"
              data-wait-other
              defaultValue={customValue}
              placeholder={
                question.multiSelect
                  ? 'Add custom item… (Enter)'
                  : 'Type something else… (Enter to save)'
              }
              onKeyDown={(event) => {
                if (event.key !== 'Enter') return;
                event.preventDefault();
                const value = event.currentTarget.value.trim();
                if (!value) return;
                if (question.multiSelect) {
                  if (!selected.includes(value))
                    onUpdate({ ...wait, answers: { ...answers, [idx]: [...selected, value] } });
                } else advanceWith(value);
              }}
            />
          </div>
        ) : null}
      </div>
      <div className="wait-q-foot">
        <span className="wait-foot-hint">
          {question.multiSelect
            ? `1–${question.options.length} toggle · Enter/Continue when done`
            : `1–${question.options.length} select${question.allowCustomAnswer ? ` · ${question.options.length + 1} custom` : ''} · ←/→ tabs`}
        </span>
        {question.multiSelect ? (
          <button
            type="button"
            className={`wait-btn ${selected.length ? 'primary' : ''}`}
            onClick={() => onUpdate({ ...wait, idx: nextTab(wait, answers) })}
          >
            Continue →
          </button>
        ) : (
          <span className="wait-foot-hint">
            {answeredCount}/{QUESTIONS.length}
          </span>
        )}
      </div>
    </>
  );
}

function FreeText({
  question,
  initial,
  revealed,
  onReveal,
  onSave,
}: {
  readonly question: Question;
  readonly initial: string;
  readonly revealed: boolean;
  readonly onReveal: (value: string) => void;
  readonly onSave: (value: string) => void;
}) {
  const [value, setValue] = useState(initial);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), []);
  const save = () => {
    const trimmed = value.trim();
    if (trimmed) onSave(trimmed);
  };
  return (
    <>
      <div className="wait-free-wrap">
        <div className="wait-free-row">
          <input
            ref={input}
            type={question.isSecret && !revealed ? 'password' : 'text'}
            className="wait-free-input"
            value={value}
            placeholder={question.placeholder ?? 'Type your answer…'}
            autoComplete="off"
            onChange={(event) => setValue(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                save();
              }
            }}
          />
          {question.isSecret ? (
            <button type="button" className="wait-eye-btn" onClick={() => onReveal(value)}>
              {revealed ? 'Hide' : 'Show'}
            </button>
          ) : null}
        </div>
      </div>
      <div className="wait-q-foot">
        <span className="wait-foot-hint">
          {question.isSecret ? 'Masked secret input · ' : ''}Enter to save &amp; continue · ←/→ tabs
        </span>
        <button type="button" className="wait-btn primary" onClick={save}>
          Save &amp; Continue →
        </button>
      </div>
    </>
  );
}

/** Shelf shortcuts, live only while the shelf is open, expanded, and focus is not in a text field. */
function useShelfKeys(
  wait: Wait | null,
  onUpdate: (wait: Wait) => void,
  onResolve: (summary: string) => void,
  planButtons: number,
) {
  useEffect(() => {
    if (!wait || wait.collapsed) return;
    const onKey = (event: KeyboardEvent) => {
      const active = document.activeElement;
      if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (wait.kind === 'plan') {
        if (event.key === 'o' || event.key === 'O') {
          event.preventDefault();
          document.querySelector<HTMLButtonElement>('.mc .plan-open-btn')?.click();
          return;
        }
        const digit = Number(event.key);
        if (Number.isInteger(digit) && digit >= 1 && digit <= planButtons) {
          event.preventDefault();
          const buttons = document.querySelectorAll<HTMLButtonElement>('.mc .wait-plan .wait-btn');
          buttons[digit - 1]?.click();
        }
        return;
      }
      if (wait.kind === 'approval') {
        const choice = APPROVAL.choices[Number(event.key) - 1];
        if (choice) {
          event.preventDefault();
          onResolve(choice.resolved);
        }
        return;
      }
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        const next = wait.idx + (event.key === 'ArrowLeft' ? -1 : 1);
        if (next >= 0 && next <= QUESTIONS.length) onUpdate({ ...wait, idx: next });
        return;
      }
      if (wait.idx === QUESTIONS.length) {
        if (event.key === 'Enter') {
          event.preventDefault();
          document.querySelector<HTMLButtonElement>('.mc .wait-q-foot .wait-btn.primary')?.click();
        }
        return;
      }
      const question = QUESTIONS[wait.idx];
      if (!question || question.options.length === 0) return;
      const digit = Number(event.key);
      if (!Number.isInteger(digit) || digit < 1) return;
      if (digit <= question.options.length) {
        event.preventDefault();
        document.querySelectorAll<HTMLButtonElement>('.mc .wait-opt')[digit - 1]?.click();
      } else if (digit === question.options.length + 1 && question.allowCustomAnswer) {
        event.preventDefault();
        document.querySelector<HTMLInputElement>('.mc [data-wait-other]')?.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [wait, onUpdate, onResolve, planButtons]);
}
