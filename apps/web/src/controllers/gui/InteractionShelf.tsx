import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';

import type { HarnessCapabilitiesWire, PendingInteractionWire } from '@isagi/shared/contracts';

import { Kbd } from '../../components/Kbd.js';
import { interactionShelfCopy as copy } from '../../copy/index.js';
import {
  answeredCount,
  approvalPreview,
  customValue,
  initialQuestionProgress,
  isAnswered,
  movesFocusToField,
  nextTab,
  pickOption,
  reviewText,
  saveText,
  shelfKeyAction,
  submittedAnswers,
  takesKeyboardOnArrival,
  type ArrivalFocus,
  type QuestionInteraction,
  type QuestionProgress,
  type ShelfKeyAction,
} from '../../lib/chat/interaction-shelf.js';
import { isEditableEventTarget } from '../../lib/shortcuts/editable.js';
import { useRegistry } from '../../lib/state/registry.js';
import { paneFocusAllowed } from '../../lib/workspace/activation.js';
import { PlanShelf } from './PlanShelf.js';
import { buildModeOption, composerIn } from './shelf-model.js';
import { ApprovalPreviewView, CollapseButton, CollapsedBar } from './shelf-parts.js';
import type { InteractionAnswer } from './useInteractionAnswer.js';

export interface InteractionShelfProps {
  readonly interaction: PendingInteractionWire | null;
  readonly capabilities: HarnessCapabilitiesWire;
  /** The pane root: shortcuts and focus moves stay inside it. */
  readonly paneRef: RefObject<HTMLElement | null>;
  /** Whether this pane is the focused one; only then do shelf shortcuts run. */
  readonly focused: boolean;
  /** The active interaction's one answer state, shared with the plan reader. */
  readonly answer: InteractionAnswer;
  readonly onOpenPlan: (sectionId: string | null) => void;
  /** `Request changes`: the composer takes the feedback, sent as an ordinary prompt. */
  readonly onRequestChanges: () => void;
}

/** Past the fold's own transition, a resolved body is dropped even if `transitionend` never came. */
const exitFallbackMs = 600;

function arrivalFocus(pane: HTMLElement): ArrivalFocus {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || active === document.body) return 'lost';
  if (!pane.contains(active)) return 'outside';
  if (active === composerIn(pane) && (active as HTMLTextAreaElement).value.trim() === '') {
    return 'idleComposer';
  }
  return isEditableEventTarget(active) ? 'editing' : 'pane';
}

/**
 * The cyan shelf inside the deck for whatever the agent is waiting on: an approval, a set of
 * questions, or a plan to approve. It folds open and closed (and to one line, to read the chat) and
 * answers through the runtime; it closes on the runtime's `InteractionResolved`, never on its own.
 * A resolved body stays drawn only while the shelf folds shut, inert and hidden from assistive tech,
 * then unmounts, so nothing answered stays reachable behind the composer.
 */
export function InteractionShelf(props: InteractionShelfProps) {
  const { interaction, paneRef } = props;
  const wrapper = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState<PendingInteractionWire | null>(interaction);
  const live = interaction !== null;
  const wasLive = useRef(live);

  useLayoutEffect(() => {
    const element = wrapper.current;
    if (!element) return;
    // Focus on the answered shelf goes back to the composer before the shelf goes inert, so the
    // pane keeps the keyboard and the next request finds it idle there. Inert is set here, after
    // the hand-off, so the browser never drops that focus to the body first.
    if (wasLive.current && !live && element.contains(document.activeElement)) {
      composerIn(paneRef.current)?.focus({ preventScroll: true });
    }
    element.inert = !live;
    wasLive.current = live;
  }, [live, paneRef]);

  // The last live body, kept for the fold-shut only.
  useEffect(() => {
    if (interaction !== null) {
      setShown(interaction);
      return;
    }
    const timer = window.setTimeout(() => setShown(null), exitFallbackMs);
    return () => window.clearTimeout(timer);
  }, [interaction]);

  const body = interaction ?? shown;
  return (
    <div
      ref={wrapper}
      className={`wait-shelf ${live ? 'open' : ''}`}
      aria-live="polite"
      aria-hidden={live ? undefined : true}
      data-shelf-kind={body?.kind}
      onTransitionEnd={(event) => {
        const folded = event.target === event.currentTarget;
        if (!live && folded && event.propertyName === 'grid-template-rows') setShown(null);
      }}
    >
      <div className="wait-inner">
        <div className="wait-body">
          {body !== null ? (
            <ShelfBody key={body.requestId} {...props} interaction={body} live={live} />
          ) : null}
        </div>
      </div>
    </div>
  );
}

function ShelfBody({
  interaction,
  live,
  capabilities,
  paneRef,
  focused,
  answer,
  onOpenPlan,
  onRequestChanges,
}: InteractionShelfProps & {
  readonly interaction: PendingInteractionWire;
  readonly live: boolean;
}) {
  const registry = useRegistry();
  const root = useRef<HTMLDivElement>(null);
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  const [collapsed, setCollapsed] = useState(false);
  const [progress, setProgress] = useState<QuestionProgress>(initialQuestionProgress);
  // The answer state is the pane's, shared with the plan reader; this body only shows its own
  // request's share of it. Success stays pending until the runtime reports the resolution.
  const mine = live && answer.requestId === interaction.requestId;
  const pending = mine && answer.pending;
  const error = mine ? answer.error : null;
  const respond: InteractionAnswer['respond'] = (response) => {
    if (mine) answer.respond(response);
  };

  // A new request takes the keyboard unless someone is typing, so its digits answer it. Focus
  // nowhere counts as idle only while this pane is the focused one and nothing above it owns keys.
  useEffect(() => {
    const pane = paneRef.current;
    if (!live || !pane || !root.current) return;
    const where = arrivalFocus(pane);
    const paneFocused = focusedRef.current && paneFocusAllowed(registry);
    if (takesKeyboardOnArrival(where, paneFocused)) root.current.focus({ preventScroll: true });
  }, [live, paneRef, registry]);

  const run = (action: ShelfKeyAction) => {
    switch (action.type) {
      case 'approve':
        respond({ kind: 'approval', optionId: action.optionId });
        return;
      case 'tab':
        setProgress((current) => ({ ...current, tab: action.tab }));
        return;
      case 'pick':
        if (interaction.kind === 'question') {
          setProgress((current) => pickOption(interaction.questions, current, action.index));
        }
        return;
      case 'focusOther':
        root.current?.querySelector<HTMLInputElement>('[data-wait-other]')?.focus();
        return;
      case 'submit':
        if (interaction.kind === 'question') {
          respond({
            kind: 'question',
            cancelled: false,
            answers: submittedAnswers(interaction.questions, progress.answers),
          });
        }
        return;
      case 'openPlan':
        onOpenPlan(null);
        return;
      case 'build': {
        const mode = interaction.kind === 'plan' ? interaction.buildModes[action.index] : undefined;
        if (mode !== undefined) respond({ kind: 'plan', decision: 'build', buildMode: mode });
        return;
      }
      case 'requestChanges':
        onRequestChanges();
        return;
    }
  };
  const runRef = useRef(run);
  runRef.current = run;
  const progressRef = useRef(progress);
  progressRef.current = progress;

  useEffect(() => {
    if (!live || collapsed || !focused) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      if (isEditableEventTarget(event.target) || !paneFocusAllowed(registry)) return;
      const action = shelfKeyAction(interaction, progressRef.current, event.key);
      if (action === null) return;
      // The key is consumed here, so its character is never typed. A key that moves focus into a
      // text field moves it once the key is done, so a character delivered apart from the keydown
      // still lands on the shelf, never in the field it opens.
      event.preventDefault();
      if (movesFocusToField(action)) window.setTimeout(() => runRef.current(action), 0);
      else runRef.current(action);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [live, collapsed, focused, interaction, registry]);

  const toggle = () => setCollapsed((value) => !value);
  return (
    <div
      ref={root}
      className="wait-focus"
      tabIndex={-1}
      data-pending={pending ? 'true' : undefined}
      data-shelf-keys={live && !collapsed ? '' : undefined}
    >
      {interaction.kind === 'approval' ? (
        <ApprovalBody
          interaction={interaction}
          collapsed={collapsed}
          pending={pending}
          onToggle={toggle}
          onApprove={(optionId) => run({ type: 'approve', optionId })}
        />
      ) : interaction.kind === 'question' ? (
        <QuestionBody
          interaction={interaction}
          collapsed={collapsed}
          pending={pending}
          progress={progress}
          onProgress={setProgress}
          onToggle={toggle}
          onSubmit={() => run({ type: 'submit' })}
          onCancel={() => respond({ kind: 'question', cancelled: true, answers: {} })}
        />
      ) : (
        <PlanShelf
          interaction={interaction}
          modes={interaction.buildModes.map((mode) => buildModeOption(capabilities, mode))}
          collapsed={collapsed}
          pending={pending}
          onToggle={toggle}
          onBuild={(index) => run({ type: 'build', index })}
          onRequestChanges={onRequestChanges}
          onOpen={onOpenPlan}
        />
      )}
      {error !== null ? (
        <div className="wait-error" role="alert">
          {copy.failed(error)}
        </div>
      ) : null}
    </div>
  );
}

function ApprovalBody({
  interaction,
  collapsed,
  pending,
  onToggle,
  onApprove,
}: {
  readonly interaction: Extract<PendingInteractionWire, { kind: 'approval' }>;
  readonly collapsed: boolean;
  readonly pending: boolean;
  readonly onToggle: () => void;
  readonly onApprove: (optionId: string) => void;
}) {
  const preview = useMemo(
    () => approvalPreview(interaction.toolName, interaction.detail),
    [interaction.toolName, interaction.detail],
  );
  const summary =
    interaction.command ??
    (preview !== null && preview.kind !== 'text'
      ? `${interaction.toolName} · ${preview.path}`
      : interaction.toolName);
  if (collapsed) {
    return <CollapsedBar label={copy.approval.collapsed} detail={summary} onExpand={onToggle} />;
  }
  return (
    <>
      <div className="wait-head">
        <span className="wait-dot" />
        <span>{copy.approval.head(interaction.title)}</span>
        <CollapseButton onClick={onToggle} />
      </div>
      {interaction.command !== null || interaction.cwd !== null || preview !== null ? (
        <div className="wait-cmd">
          {interaction.command !== null ? <span>{interaction.command}</span> : null}
          {preview !== null ? <ApprovalPreviewView preview={preview} /> : null}
          {interaction.cwd !== null ? <small>{interaction.cwd}</small> : null}
        </div>
      ) : null}
      <div className="wait-actions">
        {interaction.options.map((option) => (
          <button
            key={option.id}
            type="button"
            disabled={pending}
            className={`wait-btn ${option.kind === 'allow_once' ? 'primary' : option.kind === 'deny' ? 'deny' : ''}`}
            onClick={() => onApprove(option.id)}
          >
            <Kbd>{option.shortcutDigit}</Kbd> {option.label}
          </button>
        ))}
      </div>
    </>
  );
}

function QuestionBody({
  interaction,
  collapsed,
  pending,
  progress,
  onProgress,
  onToggle,
  onSubmit,
  onCancel,
}: {
  readonly interaction: QuestionInteraction;
  readonly collapsed: boolean;
  readonly pending: boolean;
  readonly progress: QuestionProgress;
  readonly onProgress: (progress: QuestionProgress) => void;
  readonly onToggle: () => void;
  readonly onSubmit: () => void;
  readonly onCancel: () => void;
}) {
  const { questions } = interaction;
  const { tab, answers } = progress;
  const submitTab = questions.length;
  const answered = answeredCount(questions, answers);
  const allAnswered = answered === questions.length;
  const jump = (to: number) => onProgress({ ...progress, tab: to });

  if (collapsed) {
    return (
      <CollapsedBar
        label={copy.question.collapsed(answered, questions.length)}
        detail={
          tab === submitTab
            ? copy.question.readyToSubmit
            : (questions[tab]?.tabLabel ?? `Q${tab + 1}`)
        }
        onExpand={onToggle}
      />
    );
  }

  const head = (
    <div className="wait-head">
      <span className="wait-dot" />
      <div className="wait-tabs" role="tablist">
        {questions.map((question, index) => (
          <button
            key={question.id}
            type="button"
            role="tab"
            aria-selected={index === tab}
            className={`wait-tab ${index === tab ? 'current' : ''}`}
            onClick={() => jump(index)}
          >
            <span>{question.tabLabel}</span>
            {isAnswered(answers[question.id]) ? <span className="wait-tab-chk">✓</span> : null}
          </button>
        ))}
        <button
          type="button"
          role="tab"
          aria-selected={tab === submitTab}
          className={`wait-tab ${tab === submitTab ? 'current' : ''}`}
          onClick={() => jump(submitTab)}
        >
          <span>{copy.question.submitTab}</span>
        </button>
      </div>
      <CollapseButton onClick={onToggle} />
    </div>
  );

  if (tab === submitTab) {
    return (
      <>
        {head}
        <div className="wait-review">
          {questions.map((question, index) => {
            const values = answers[question.id];
            return (
              <div key={question.id} className="wait-review-row">
                <strong>{question.tabLabel}:</strong>
                {isAnswered(values) ? (
                  <span>{reviewText(question, values, copy.question.secretMask)}</span>
                ) : (
                  <span className="missing">
                    {copy.question.unanswered}{' '}
                    <button type="button" className="wait-link" onClick={() => jump(index)}>
                      {copy.question.answerNow}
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
              disabled={!allAnswered || pending}
              onClick={onSubmit}
            >
              <Kbd>↵</Kbd> {copy.question.submit}
            </button>
            <button type="button" className="wait-btn deny" disabled={pending} onClick={onCancel}>
              {copy.question.cancel}
            </button>
          </div>
          <span className="wait-foot-hint">
            {allAnswered
              ? copy.question.allAnswered
              : copy.question.answeredCount(answered, questions.length)}
          </span>
        </div>
      </>
    );
  }

  const question = questions[tab];
  if (question === undefined) return head;
  const values = answers[question.id];

  if (question.options.length === 0) {
    return (
      <>
        {head}
        <div className="wait-q-text">{question.question}</div>
        <FreeText
          key={question.id}
          secret={question.isSecret}
          initial={values?.[0] ?? ''}
          onSave={(text) => onProgress(saveText(questions, progress, text))}
        />
      </>
    );
  }

  const selected = values ?? [];
  const custom = customValue(question, values);
  return (
    <>
      {head}
      <div className="wait-q-text">{question.question}</div>
      <div className="wait-opts">
        {question.options.map((option, index) => {
          const checked = selected.includes(option.id);
          return (
            <button
              key={option.id}
              type="button"
              className="wait-opt"
              role={question.multiSelect ? 'checkbox' : 'radio'}
              aria-checked={checked}
              onClick={() => onProgress(pickOption(questions, progress, index))}
            >
              {question.multiSelect ? (
                <span className="wait-chk">{checked ? '✓' : ''}</span>
              ) : (
                <Kbd>{index + 1}</Kbd>
              )}
              <span className="wait-opt-meta">
                <strong>
                  {option.label}
                  {option.recommended ? (
                    <span className="wait-rec">{copy.question.recommended}</span>
                  ) : null}
                </strong>
                {option.description !== null ? <span>{option.description}</span> : null}
              </span>
              {!question.multiSelect ? <span className="wait-opt-check">✓</span> : null}
            </button>
          );
        })}
        {question.allowCustomAnswer ? (
          <div className="wait-other-row">
            <Kbd>{question.options.length + 1}</Kbd>
            <input
              key={question.id}
              type={question.isSecret ? 'password' : 'text'}
              className="wait-other-input"
              data-wait-other
              autoComplete="off"
              defaultValue={custom}
              placeholder={
                question.multiSelect ? copy.question.otherMulti : copy.question.otherSingle
              }
              onKeyDown={(event) => {
                if (event.key !== 'Enter') return;
                event.preventDefault();
                onProgress(saveText(questions, progress, event.currentTarget.value));
              }}
            />
          </div>
        ) : null}
      </div>
      <div className="wait-q-foot">
        <span className="wait-foot-hint">
          {question.multiSelect
            ? copy.question.multiHint(question.options.length)
            : copy.question.singleHint(question.options.length, question.allowCustomAnswer)}
        </span>
        {question.multiSelect ? (
          <button
            type="button"
            className={`wait-btn ${selected.length > 0 ? 'primary' : ''}`}
            onClick={() => jump(nextTab(questions, answers, tab))}
          >
            {copy.question.continue}
          </button>
        ) : (
          <span className="wait-foot-hint">
            {answered}/{questions.length}
          </span>
        )}
      </div>
    </>
  );
}

function FreeText({
  secret,
  initial,
  onSave,
}: {
  readonly secret: boolean;
  readonly initial: string;
  readonly onSave: (value: string) => void;
}): ReactNode {
  const [value, setValue] = useState(initial);
  const [revealed, setRevealed] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus({ preventScroll: true }), []);
  return (
    <>
      <div className="wait-free-wrap">
        <div className="wait-free-row">
          <input
            ref={input}
            type={secret && !revealed ? 'password' : 'text'}
            className="wait-free-input"
            value={value}
            placeholder={copy.question.freeTextPlaceholder}
            autoComplete="off"
            onChange={(event) => setValue(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                onSave(value);
              }
            }}
          />
          {secret ? (
            <button
              type="button"
              className="wait-eye-btn"
              aria-pressed={revealed}
              onClick={() => setRevealed((shown) => !shown)}
            >
              {revealed ? copy.question.hide : copy.question.show}
            </button>
          ) : null}
        </div>
      </div>
      <div className="wait-q-foot">
        <span className="wait-foot-hint">
          {secret ? copy.question.secretHint : ''}
          {copy.question.freeTextHint}
        </span>
        <button type="button" className="wait-btn primary" onClick={() => onSave(value)}>
          {copy.question.saveAndContinue}
        </button>
      </div>
    </>
  );
}
