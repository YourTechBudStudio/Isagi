import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';

import type { HarnessCapabilitiesWire, PendingInteractionWire } from '@isagi/shared/contracts';

import { Kbd } from '../../components/Kbd.js';
import { interactionShelfCopy as copy } from '../../copy/index.js';
import {
  answeredCount,
  approvalPreview,
  canSubmitQuestions,
  customValue,
  initialQuestionProgress,
  isAnswered,
  isSingleQuestion,
  movesFocusToField,
  nextTab,
  pickOption,
  reviewText,
  saveText,
  shelfKeyAction,
  submittedAnswers,
  takesKeyboardOnArrival,
  visibleQuestions,
  type Answers,
  type ArrivalFocus,
  type QuestionInteraction,
  type QuestionItem,
  type QuestionProgress,
  type ShelfKeyAction,
} from '../../lib/chat/interaction-shelf.js';
import { modKey } from '../../lib/platform.js';
import { isEditableEventTarget } from '../../lib/shortcuts/editable.js';
import { useRegistry } from '../../lib/state/registry.js';
import { focusProgrammatically, paneFocusAllowed } from '../../lib/workspace/activation.js';
import { PlanShelf } from './PlanShelf.js';
import { buildModeOption, composerIn } from './shelf-model.js';
import { ApprovalPreviewView, CollapseButton, CollapsedBar } from './shelf-parts.js';
import type { InteractionAnswer } from './useInteractionAnswer.js';

export interface InteractionShelfProps {
  readonly interaction: PendingInteractionWire | null;
  /** Further requests queued behind this one. */
  readonly moreRequests?: number | undefined;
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
  const registry = useRegistry();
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
      focusProgrammatically(registry, composerIn(paneRef.current), { preventScroll: true });
    }
    element.inert = !live;
    wasLive.current = live;
  }, [live, paneRef, registry]);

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
  moreRequests = 0,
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

  const submitAnswers = (answers: Answers) => {
    if (interaction.kind !== 'question') return;
    respond({
      kind: 'question',
      cancelled: false,
      answers: submittedAnswers(interaction.questions, answers),
    });
  };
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
      case 'pickAndSubmit':
        if (interaction.kind === 'question') {
          submitAnswers(pickOption(interaction.questions, progress, action.index).answers);
        }
        return;
      case 'submit':
        submitAnswers(progress.answers);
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
          moreRequests={moreRequests}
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
          onSubmit={submitAnswers}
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
  moreRequests,
  collapsed,
  pending,
  onToggle,
  onApprove,
}: {
  readonly interaction: Extract<PendingInteractionWire, { kind: 'approval' }>;
  readonly moreRequests: number;
  readonly collapsed: boolean;
  readonly pending: boolean;
  readonly onToggle: () => void;
  readonly onApprove: (optionId: string) => void;
}) {
  /** The swarm agent asking; absent for the chat's own agent. */
  const agentName = interaction.agentName;
  const preview = useMemo(
    () => approvalPreview(interaction.toolName, interaction.detail),
    [interaction.toolName, interaction.detail],
  );
  const summary =
    interaction.command ??
    (preview !== null && preview.kind !== 'text'
      ? `${interaction.toolName} · ${preview.path}`
      : interaction.toolName);
  const head =
    agentName === undefined
      ? copy.approval.head(interaction.title)
      : interaction.command !== null
        ? copy.approval.agentCommand(agentName)
        : preview?.kind === 'diff'
          ? copy.approval.agentEdit(agentName)
          : preview?.kind === 'write'
            ? copy.approval.agentWrite(agentName)
            : copy.approval.agentHead(agentName, interaction.title);
  if (collapsed) {
    return (
      <CollapsedBar
        label={
          agentName === undefined
            ? copy.approval.collapsed
            : copy.approval.agentCollapsed(agentName)
        }
        detail={
          moreRequests > 0 ? `${summary} · ${copy.approval.moreRequests(moreRequests)}` : summary
        }
        onExpand={onToggle}
      />
    );
  }
  return (
    <>
      <div className="wait-head">
        <span className="wait-dot" />
        <span className={agentName === undefined ? undefined : 'wait-head-title'}>{head}</span>
        {moreRequests > 0 ? (
          <span className="wait-more">{copy.approval.moreRequests(moreRequests)}</span>
        ) : null}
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

interface QuestionBodyProps {
  readonly interaction: QuestionInteraction;
  readonly collapsed: boolean;
  readonly pending: boolean;
  readonly progress: QuestionProgress;
  readonly onProgress: (progress: QuestionProgress) => void;
  readonly onToggle: () => void;
  readonly onSubmit: (answers: Answers) => void;
  readonly onCancel: () => void;
}

/**
 * A lone question answers in place; more than one runs as tabs with a Submit review. The choice
 * counts every question, not the visible ones, so a conditional form never changes layout.
 */
function QuestionBody(props: QuestionBodyProps) {
  const question = props.interaction.questions[0];
  return isSingleQuestion(props.interaction) && question !== undefined ? (
    <DirectQuestion {...props} question={question} />
  ) : (
    <TabbedQuestions {...props} />
  );
}

function DirectQuestion({
  interaction,
  question,
  collapsed,
  pending,
  progress,
  onProgress,
  onToggle,
  onSubmit,
  onCancel,
}: QuestionBodyProps & { readonly question: QuestionItem }) {
  const { questions } = interaction;
  const { answers } = progress;
  const title = interaction.title.trim() !== '' ? interaction.title : question.tabLabel;

  if (collapsed) {
    return <CollapsedBar label={copy.question.collapsedOne} detail={title} onExpand={onToggle} />;
  }

  const head = (
    <div className="wait-head">
      <span className="wait-dot" />
      <span className="wait-head-title">{title}</span>
      <CollapseButton onClick={onToggle} />
    </div>
  );
  const cancel = (
    <button type="button" className="wait-btn deny" disabled={pending} onClick={onCancel}>
      {copy.question.cancel}
    </button>
  );
  const values = answers[question.id];

  if (question.options.length === 0) {
    return (
      <>
        {head}
        <div className="wait-q-text">{question.question}</div>
        <FreeText
          key={question.id}
          question={question}
          initial={values?.[0] ?? question.defaultValue ?? ''}
          direct
          pending={pending}
          onSave={(text) => onSubmit(saveText(questions, progress, text).answers)}
          cancel={cancel}
        />
      </>
    );
  }

  const canSubmit = canSubmitQuestions(questions, answers);
  return (
    <>
      {head}
      <div className="wait-q-text">{question.question}</div>
      <OptionList
        question={question}
        values={values}
        otherPlaceholder={
          question.multiSelect ? copy.question.otherMulti : copy.question.otherSingleDirect
        }
        onPick={(index) =>
          question.multiSelect
            ? onProgress(pickOption(questions, progress, index))
            : onSubmit(pickOption(questions, progress, index).answers)
        }
        onSaveOther={(text) => {
          const next = saveText(questions, progress, text);
          if (question.multiSelect) onProgress(next);
          else if (next !== progress) onSubmit(next.answers);
        }}
      />
      <div className="wait-q-foot">
        <span className="wait-foot-hint">
          {question.multiSelect
            ? copy.question.directMultiHint(question.options.length)
            : copy.question.directSingleHint(question.options.length, question.allowCustomAnswer)}
        </span>
        <div className="wait-actions">
          {question.multiSelect ? (
            <button
              type="button"
              className="wait-btn primary"
              disabled={!canSubmit || pending}
              onClick={() => onSubmit(answers)}
            >
              <Kbd>↵</Kbd> {copy.question.directSubmit}
            </button>
          ) : null}
          {cancel}
        </div>
      </div>
    </>
  );
}

function TabbedQuestions({
  interaction,
  collapsed,
  pending,
  progress,
  onProgress,
  onToggle,
  onSubmit,
  onCancel,
}: QuestionBodyProps) {
  const { questions } = interaction;
  const { tab, answers } = progress;
  const submitTab = questions.length;
  const visible = visibleQuestions(questions, answers);
  const answered = answeredCount(questions, answers);
  const allAnswered = answered === visible.length;
  const canSubmit = canSubmitQuestions(questions, answers);
  const jump = (to: number) => onProgress({ ...progress, tab: to });

  if (collapsed) {
    return (
      <CollapsedBar
        label={copy.question.collapsed(answered, visible.length)}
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
        {questions.map((question, index) =>
          visible.includes(question) ? (
            <button
              key={question.id}
              type="button"
              role="tab"
              aria-selected={index === tab}
              className={`wait-tab ${index === tab ? 'current' : ''}`}
              onClick={() => jump(index)}
            >
              <span>{question.tabLabel}</span>
              {isAnswered(question, answers[question.id]) ? (
                <span className="wait-tab-chk">✓</span>
              ) : null}
            </button>
          ) : null,
        )}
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
          {visible.map((question) => {
            const values = answers[question.id];
            const index = questions.indexOf(question);
            return (
              <div key={question.id} className="wait-review-row">
                <strong>{question.tabLabel}:</strong>
                {isAnswered(question, values) ? (
                  <span>{reviewText(question, values, copy.question.secretMask)}</span>
                ) : (
                  <span className="missing">
                    {question.allowEmpty === true
                      ? copy.question.leftBlank
                      : copy.question.unanswered}{' '}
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
              disabled={!canSubmit || pending}
              onClick={() => onSubmit(answers)}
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
              : copy.question.answeredCount(answered, visible.length)}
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
          question={question}
          initial={values?.[0] ?? question.defaultValue ?? ''}
          direct={false}
          pending={pending}
          onSave={(text) => onProgress(saveText(questions, progress, text))}
          cancel={null}
        />
      </>
    );
  }

  const selected = values ?? [];
  return (
    <>
      {head}
      <div className="wait-q-text">{question.question}</div>
      <OptionList
        question={question}
        values={values}
        otherPlaceholder={
          question.multiSelect ? copy.question.otherMulti : copy.question.otherSingle
        }
        onPick={(index) => onProgress(pickOption(questions, progress, index))}
        onSaveOther={(text) => onProgress(saveText(questions, progress, text))}
      />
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
            {answered}/{visible.length}
          </span>
        )}
      </div>
    </>
  );
}

/** A question's options as digit-keyed rows, plus the write-in row when one is allowed. */
function OptionList({
  question,
  values,
  otherPlaceholder,
  onPick,
  onSaveOther,
}: {
  readonly question: QuestionItem;
  readonly values: readonly string[] | undefined;
  readonly otherPlaceholder: string;
  readonly onPick: (index: number) => void;
  readonly onSaveOther: (text: string) => void;
}) {
  const selected = values ?? [];
  return (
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
            onClick={() => onPick(index)}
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
            defaultValue={customValue(question, values)}
            placeholder={question.placeholder ?? otherPlaceholder}
            onKeyDown={(event) => {
              if (event.key !== 'Enter') return;
              event.preventDefault();
              onSaveOther(event.currentTarget.value);
            }}
          />
        </div>
      ) : null}
    </div>
  );
}

/**
 * A 0-option question's text field: one line (Enter saves) or, for `multiline`, a textarea where
 * Enter is a new line and ⌘/Ctrl+Enter saves. In the direct layout saving submits, beside Cancel.
 */
function FreeText({
  question,
  initial,
  direct,
  pending,
  onSave,
  cancel,
}: {
  readonly question: QuestionItem;
  readonly initial: string;
  readonly direct: boolean;
  readonly pending: boolean;
  readonly onSave: (value: string) => void;
  readonly cancel: ReactNode;
}): ReactNode {
  const registry = useRegistry();
  const [value, setValue] = useState(initial);
  const [revealed, setRevealed] = useState(false);
  const field = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  useEffect(() => {
    focusProgrammatically(registry, field.current, { preventScroll: true });
  }, [registry]);
  const multiline = question.multiline === true;
  const secret = question.isSecret && !multiline;
  const blocked = direct && (pending || (question.allowEmpty !== true && value.trim() === ''));
  const save = () => {
    if (!blocked) onSave(value);
  };
  const fieldProps = {
    ref: field,
    className: multiline ? 'wait-free-input wait-free-area' : 'wait-free-input',
    value,
    placeholder: question.placeholder ?? copy.question.freeTextPlaceholder,
    autoComplete: 'off',
    onChange: (event: { readonly target: { readonly value: string } }) =>
      setValue(event.target.value),
    onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => {
      if (event.key !== 'Enter') return;
      if (multiline && !event.metaKey && !event.ctrlKey) return;
      event.preventDefault();
      save();
    },
  };
  const hint = multiline
    ? direct
      ? copy.question.multilineDirectHint(modKey)
      : copy.question.multilineHint(modKey)
    : direct
      ? copy.question.directTextHint
      : copy.question.freeTextHint;
  return (
    <>
      <div className="wait-free-wrap">
        <div className={multiline ? 'wait-free-row multiline' : 'wait-free-row'}>
          {multiline ? (
            <textarea {...fieldProps} rows={4} />
          ) : (
            <input {...fieldProps} type={secret && !revealed ? 'password' : 'text'} />
          )}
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
          {hint}
        </span>
        {direct ? (
          <div className="wait-actions">
            <button type="button" className="wait-btn primary" disabled={blocked} onClick={save}>
              <Kbd>{multiline ? `${modKey}↵` : '↵'}</Kbd> {copy.question.directSubmit}
            </button>
            {cancel}
          </div>
        ) : (
          <button type="button" className="wait-btn primary" onClick={save}>
            {multiline ? (
              <>
                <Kbd>{modKey}↵</Kbd> {copy.question.saveAndContinue}
              </>
            ) : (
              copy.question.saveAndContinue
            )}
          </button>
        )}
      </div>
    </>
  );
}
