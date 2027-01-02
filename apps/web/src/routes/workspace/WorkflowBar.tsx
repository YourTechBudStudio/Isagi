import { ChevronDown, ChevronUp, Network, type LucideIcon } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';

import type { WorkflowRunSummary } from '@isagi/shared/contracts';

import { Tooltip } from '../../components/Tooltip.js';
import { workflowCopy } from '../../copy/index.js';
import { surfaceTransition } from '../../lib/motion.js';
import { workflowRunPresentation } from '../../lib/workspace/workflow/derive.js';
import type { RuntimeConnectionPhase } from '../../lib/workspace/workflow/live.js';
import type { WorkflowLogView } from '../../lib/workspace/workflow/queries.js';
import {
  statusIcon,
  toneClasses,
  useCancelConfirmation,
  workflowPrompt,
  workflowRunActions,
  type WorkflowPrompt,
} from './workflow/bar-model.js';
import { WorkflowFailureLine, WorkflowLogPanel } from './workflow/bar-parts.js';
import { inspectorCopy } from './workflow/copy.js';
import { WorkflowInputFlow, type WorkflowInputAnswers } from './WorkflowInputFlow.js';

export interface WorkflowBarProps {
  readonly summary: WorkflowRunSummary;
  readonly log: WorkflowLogView;
  readonly connection: RuntimeConnectionPhase;
  readonly logExpanded: boolean;
  readonly inspectorOpen: boolean;
  /**
   * The bar's own element.
   *
   * The inspector overlay stops above the bar rather than covering it, which it can only do if
   * somebody measures how tall the bar currently is — and it changes, because the log panel and the
   * question form both grow it. A person answering a question while the inspector is open is the
   * whole reason this is not a modal.
   */
  readonly sectionRef?: React.Ref<HTMLElement> | undefined;
  /**
   * True while any control mutation is in flight.
   *
   * The whole cluster waits, not just the button that was pressed. These are run-level controls and
   * issuing two at once means nothing, while leaving the others live let a fast action clear the
   * indicator with a slower one still outstanding.
   */
  readonly actionsLocked: boolean;
  readonly actionError: string | null;
  readonly onToggleLog: () => void;
  readonly onToggleInspector: () => void;
  readonly onPause: () => void;
  readonly onResume: () => void;
  readonly onCancel: () => void;
  readonly onRetry: () => void;
  readonly onDismiss: () => void;
  /** Answers the user wait of the named waiting execution; resolves to whether the runtime took it. */
  readonly onAdvance: (executionId: number, answers?: WorkflowInputAnswers) => Promise<boolean>;
}

/** The workspace's workflow bar. The phone has its own, `phone/PhoneWorkflowBar.tsx`. */
export function WorkflowBar({
  summary,
  log,
  connection,
  logExpanded,
  inspectorOpen,
  sectionRef,
  actionsLocked,
  actionError,
  onToggleLog,
  onToggleInspector,
  onPause,
  onResume,
  onCancel,
  onRetry,
  onDismiss,
  onAdvance,
}: WorkflowBarProps) {
  const presentation = workflowRunPresentation(summary);
  const presentationStatus = presentation.status;
  const tone = toneClasses[presentation.tone];
  const StatusIcon = statusIcon[presentationStatus];
  const heading = summary.uiFeedback?.phase ?? summary.title;
  const body = summary.uiFeedback?.message;
  const reason = presentation.reason;
  const prompt = workflowPrompt(summary, presentation);
  const cancel = useCancelConfirmation(summary.runId, presentationStatus);

  return (
    <motion.section
      ref={sectionRef}
      key={`workflow-bar-${summary.runId}`}
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: 10 }}
      transition={surfaceTransition}
      className="relative z-10 flex flex-none flex-col overflow-hidden border-t border-line/15 bg-elevated/65 backdrop-blur-md"
      aria-label="Workflow"
    >
      <span aria-hidden className={`absolute inset-x-0 top-0 h-px ${tone.signal}`} />
      <div className="flex min-h-16 flex-none items-center gap-2.5 px-3.5 py-2">
        <StatusIcon size={13} className={tone.text} aria-hidden />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <span className={`truncate font-mono text-[11px] ${tone.text}`}>{heading}</span>
            <span className="truncate font-mono text-[10.5px] text-fg-subtle">
              {presentation.label}
            </span>
          </div>
          {body && <p className="mt-0.5 text-[13.5px] leading-snug text-fg">{body}</p>}
          {reason && <p className="mt-0.5 text-[12.5px] leading-snug text-fg-muted">{reason}</p>}
          <WorkflowFailureLine failure={presentation.failure} />
        </div>
        <div className="ml-3 flex flex-none items-center gap-0.5">
          {workflowRunActions({
            controls: presentation.controls,
            confirmingCancel: cancel.confirming,
            onPause,
            onResume,
            onRetry,
            onDismiss,
            onCancelIntent: cancel.ask,
          }).map((action) => (
            <WorkflowBarControl key={action.label} {...action} busy={actionsLocked} />
          ))}
          <span aria-hidden className="mx-1 h-4 w-px bg-line/20" />
          {/* Inspection is a read, so it sits after the separator with the log toggle rather than
              among the controls that change the run. */}
          <WorkflowBarControl
            icon={Network}
            label={inspectorCopy.inspectLabel}
            onClick={onToggleInspector}
            active={inspectorOpen}
            ariaExpanded={inspectorOpen}
          />
          <WorkflowBarControl
            icon={logExpanded ? ChevronDown : ChevronUp}
            label={logExpanded ? 'Hide log' : 'Show log'}
            onClick={onToggleLog}
            active={logExpanded}
            ariaExpanded={logExpanded}
          />
        </div>
      </div>

      <AnimatePresence initial={false}>
        {cancel.confirming && (
          <CancelConfirm
            key="cancel-confirm"
            busy={actionsLocked}
            onCancel={onCancel}
            onBack={cancel.dismiss}
          />
        )}
      </AnimatePresence>

      <AnimatePresence initial={false}>
        {actionError && <ActionError key="action-error" message={actionError} />}
      </AnimatePresence>

      <AnimatePresence initial={false}>
        {prompt && !cancel.confirming && (
          <WorkflowPromptForm
            // One prompt node, deliberately not keyed by wait. Keying it would leave the previous
            // wait's form on screen — and editable — for the length of its exit animation, which is
            // a form a person can still type into for a question the run has already left. The
            // draft's own identity (`draftKey`) is what resets the fields when the wait changes.
            key="prompt"
            wait={prompt.wait}
            executionId={prompt.executionId}
            paused={presentationStatus === 'paused'}
            busy={actionsLocked}
            onAdvance={(executionId, answers) => void onAdvance(executionId, answers)}
          />
        )}
      </AnimatePresence>

      <AnimatePresence initial={false}>
        {logExpanded && <WorkflowLogPanel key="log" log={log} connection={connection} />}
      </AnimatePresence>
    </motion.section>
  );
}

function WorkflowBarControl({
  icon: Icon,
  label,
  hint,
  onClick,
  accent = false,
  active = false,
  busy = false,
  ariaExpanded,
}: {
  readonly icon: LucideIcon;
  readonly label: string;
  readonly hint?: string | undefined;
  readonly onClick?: () => void;
  readonly accent?: boolean | undefined;
  readonly active?: boolean | undefined;
  readonly busy?: boolean | undefined;
  readonly ariaExpanded?: boolean | undefined;
}) {
  return (
    <Tooltip label={hint ? `${label} — ${hint}` : label}>
      <button
        type="button"
        aria-label={label}
        onClick={onClick}
        disabled={busy}
        aria-expanded={ariaExpanded}
        aria-pressed={active || undefined}
        className={`grid size-7 place-items-center rounded-md transition duration-micro ease-expo disabled:cursor-not-allowed disabled:opacity-55 ${
          accent
            ? 'text-blue hover:bg-blue/12'
            : active
              ? 'bg-tint/8 text-fg'
              : 'text-fg-muted hover:bg-tint/6 hover:text-fg'
        }`}
      >
        <Icon size={14} aria-hidden />
      </button>
    </Tooltip>
  );
}

function CancelConfirm({
  busy,
  onCancel,
  onBack,
}: {
  readonly busy: boolean;
  readonly onCancel: () => void;
  readonly onBack: () => void;
}) {
  return (
    <motion.div
      initial={{ height: 0, opacity: 0 }}
      animate={{ height: 'auto', opacity: 1 }}
      exit={{ height: 0, opacity: 0 }}
      transition={surfaceTransition}
      className="overflow-hidden border-t border-error/18"
    >
      <div className="flex flex-wrap items-center gap-3 px-3.5 py-3">
        <span className="min-w-0 flex-1">
          <span className="block font-mono text-[12px] text-error">
            {workflowCopy.cancelConfirm}
          </span>
          <span className="block text-[12px] leading-snug text-fg-muted">
            {workflowCopy.cancelConfirmDetail}
          </span>
        </span>
        <button
          type="button"
          onClick={onBack}
          disabled={busy}
          className="rounded-md bg-tint/6 px-3 py-1.5 font-mono text-[11.5px] text-fg-muted transition duration-micro ease-expo hover:bg-tint/10 disabled:cursor-not-allowed disabled:opacity-55"
        >
          {workflowCopy.cancelConfirmBack}
        </button>
        <button
          type="button"
          onClick={onCancel}
          disabled={busy}
          className="rounded-md bg-error/14 px-3 py-1.5 font-mono text-[11.5px] text-error transition duration-micro ease-expo hover:bg-error/20 disabled:cursor-not-allowed disabled:opacity-55"
        >
          {workflowCopy.cancelConfirmAction}
        </button>
      </div>
    </motion.div>
  );
}

function ActionError({ message }: { readonly message: string }) {
  return (
    <motion.p
      role="status"
      initial={{ height: 0, opacity: 0 }}
      animate={{ height: 'auto', opacity: 1 }}
      exit={{ height: 0, opacity: 0 }}
      transition={surfaceTransition}
      className="overflow-hidden border-t border-amber/18 px-3.5 py-2 font-mono text-[11px] text-amber"
    >
      {message}
    </motion.p>
  );
}

function WorkflowPromptForm({
  wait,
  executionId,
  paused,
  busy,
  onAdvance,
}: {
  readonly wait: WorkflowPrompt['wait'];
  readonly executionId: number;
  readonly paused: boolean;
  readonly busy: boolean;
  readonly onAdvance: (executionId: number, answers?: WorkflowInputAnswers) => void;
}) {
  return (
    <motion.div
      initial={{ height: 0, opacity: 0 }}
      animate={{ height: 'auto', opacity: 1 }}
      exit={{ height: 0, opacity: 0 }}
      transition={surfaceTransition}
      className="overflow-hidden border-t border-line/12"
    >
      <div className="px-3.5 py-3">
        {wait.kind === 'user_continue' && wait.label && (
          <p className="mb-2 text-[13px] leading-snug text-fg">{wait.label}</p>
        )}
        {paused && (
          // Answering while paused records the answer; it does not start the graph moving again.
          <p className="mb-2 font-mono text-[10.5px] text-fg-subtle">
            {workflowCopy.pausedAnswerNote}
          </p>
        )}
        {wait.kind === 'user_continue' || wait.questions.length === 0 ? (
          <div className="flex justify-end">
            <button
              type="button"
              disabled={busy}
              onClick={() => onAdvance(executionId)}
              className="rounded-md bg-blue/16 px-3 py-1.5 font-mono text-[11.5px] text-blue transition duration-micro ease-expo hover:bg-blue/22 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {workflowCopy.continuePrompt}
            </button>
          </div>
        ) : (
          <WorkflowInputFlow
            questions={wait.questions}
            // The draft belongs to one wait. Keying it means a question that changes under a person
            // mid-sentence resets the form instead of submitting yesterday's answer to today's
            // question.
            draftKey={executionId}
            disabled={busy}
            autoFocus
            onSubmit={(answers) => onAdvance(executionId, answers)}
          />
        )}
      </div>
    </motion.div>
  );
}
