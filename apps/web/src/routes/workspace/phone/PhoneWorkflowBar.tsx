import { ChevronUp, CircleAlert, Network, ScrollText } from 'lucide-react';
import { AnimatePresence, motion, useIsPresent } from 'motion/react';
import { useRef, useState } from 'react';

import { BottomSheet } from '../../../components/phone/index.js';
import { workflowCopy } from '../../../copy/index.js';
import { surfaceTransition } from '../../../lib/motion.js';
import { workflowRunPresentation } from '../../../lib/workspace/workflow/derive.js';
import {
  statusIcon,
  toneClasses,
  useCancelConfirmation,
  workflowPrompt,
  workflowRunActions,
  type WorkflowRunAction,
} from '../workflow/bar-model.js';
import { WorkflowFailureLine, WorkflowLogPanel } from '../workflow/bar-parts.js';
import { inspectorCopy } from '../workflow/copy.js';
import type { WorkflowBarProps } from '../WorkflowBar.js';
import { WorkflowInputFlow, type WorkflowInputDraft } from '../WorkflowInputFlow.js';

/** Held at the foot of the sheet, so a long message never pushes an answer out of reach. */
const PINNED = 'sticky bottom-0 border-t border-line/14 bg-elevated px-4 py-3';

/**
 * The workflow bar on a phone: one row of fixed height, and everything else in a sheet on demand.
 *
 * A workflow often waits for the person to go and talk to the agent, so the row never grows and the
 * sheet never opens by itself: the pane keeps the screen until the person asks for the workflow.
 */
export function PhoneWorkflowBar({
  summary,
  log,
  connection,
  logExpanded,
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
}: Omit<WorkflowBarProps, 'sectionRef'>) {
  const present = useIsPresent();
  /** Named by run, so a sheet never carries over to the run that replaces it. */
  const [openRunId, setOpenRunId] = useState<number | null>(null);
  const open = present && openRunId === summary.runId;

  const presentation = workflowRunPresentation(summary);
  const tone = toneClasses[presentation.tone];
  const waiting = presentation.status === 'waiting_user';
  const heading = summary.uiFeedback?.phase ?? summary.title;
  const label = waiting ? workflowCopy.waitingForYou : presentation.label;
  const body = summary.uiFeedback?.message;
  const prompt = workflowPrompt(summary, presentation);
  const cancel = useCancelConfirmation(summary.runId, presentation.status);
  const close = () => {
    setOpenRunId(null);
    // Leaving is an answer to "Cancel this workflow?": the next opening starts on the run itself.
    cancel.dismiss();
  };
  // The sheet unmounts its content when it closes; a half-written answer waits here.
  const draft = useRef<WorkflowInputDraft | null>(null);

  // The accepted request closes the sheet, not the prompt going away: a paused run stores the answer
  // and keeps its wait until it is resumed. A refusal leaves the sheet open to say why.
  const advance = async (...args: Parameters<WorkflowBarProps['onAdvance']>) => {
    if (await onAdvance(...args)) {
      setOpenRunId((current) => (current === summary.runId ? null : current));
    }
  };

  const actions: readonly (WorkflowRunAction & { readonly reads?: boolean })[] = [
    ...workflowRunActions({
      controls: presentation.controls,
      confirmingCancel: cancel.confirming,
      onPause,
      onResume,
      onRetry,
      onDismiss,
      onCancelIntent: cancel.ask,
    }),
    {
      icon: Network,
      label: inspectorCopy.inspectLabel,
      reads: true,
      onClick: () => {
        close();
        onToggleInspector();
      },
    },
    { icon: ScrollText, label: 'Log', reads: true, active: logExpanded, onClick: onToggleLog },
  ];

  const StatusIcon = actionError ? CircleAlert : statusIcon[presentation.status];

  return (
    <motion.section
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: 10 }}
      transition={surfaceTransition}
      className="relative z-10 flex-none border-t border-line/15 bg-elevated/65 backdrop-blur-md"
      aria-label="Workflow"
    >
      <span aria-hidden className={`absolute inset-x-0 top-0 h-px ${tone.signal}`} />
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpenRunId(summary.runId)}
        className={`flex h-12.5 w-full items-center gap-2.5 px-3.5 text-left font-mono text-[12px] active:bg-tint/8 ${
          waiting ? 'bg-waiting/12' : ''
        }`}
      >
        <StatusIcon size={15} className={`flex-none ${actionError ? 'text-amber' : tone.text}`} />
        <span className={`min-w-0 truncate ${tone.text}`}>{heading}</span>
        <span
          className={`min-w-0 truncate ${
            actionError
              ? 'flex-1 text-amber'
              : waiting
                ? 'flex-none text-fg'
                : 'flex-none text-fg-subtle'
          }`}
        >
          {actionError ?? label}
        </span>
        <ChevronUp aria-hidden size={16} className="ml-auto flex-none text-fg-muted" />
      </button>

      <BottomSheet open={open} onClose={close} title={heading} aside={label}>
        <div className="flex gap-1.5 border-b border-line/14 bg-elevated px-3 py-2.5 [@media(min-height:500px)]:sticky [@media(min-height:500px)]:top-0 [@media(min-height:500px)]:z-10">
          {actions.map(({ icon: Icon, label: name, accent, active, reads, onClick }) => (
            <button
              key={name}
              type="button"
              disabled={actionsLocked && !reads}
              aria-pressed={active || undefined}
              onClick={onClick}
              className={`flex h-11 min-w-0 flex-1 items-center justify-center rounded-sm font-mono text-[11.5px] disabled:opacity-55 ${
                // A failed run can offer five, which fit a narrow phone only with their icons on top.
                actions.length > 4 ? 'flex-col gap-0.5' : 'gap-1.5'
              } ${
                accent
                  ? 'bg-blue/12 text-blue'
                  : active
                    ? 'bg-tint/12 text-fg'
                    : 'bg-tint/5 text-fg-muted active:bg-tint/8'
              }`}
            >
              <Icon aria-hidden size={14} className="flex-none" />
              {name}
            </button>
          ))}
        </div>

        {actionError ? (
          <p
            role="status"
            className="border-b border-amber/18 px-4 py-2.5 font-mono text-[11.5px] text-amber"
          >
            {actionError}
          </p>
        ) : null}

        <div className="px-4 py-3.5 wrap-break-word empty:hidden">
          {body ? <p className="text-[15px] leading-normal text-fg">{body}</p> : null}
          {presentation.reason ? (
            <p className="mt-1 text-[13.5px] leading-normal text-fg-muted">{presentation.reason}</p>
          ) : null}
          <WorkflowFailureLine failure={presentation.failure} />
          {prompt?.wait.kind === 'user_continue' && prompt.wait.label ? (
            <p className="mt-3 text-[15px] leading-normal text-fg">{prompt.wait.label}</p>
          ) : null}
          {prompt && presentation.status === 'paused' ? (
            <p className="mt-3 font-mono text-[11px] text-fg-subtle">
              {workflowCopy.pausedAnswerNote}
            </p>
          ) : null}
        </div>

        <AnimatePresence initial={false}>
          {logExpanded ? <WorkflowLogPanel key="log" log={log} connection={connection} /> : null}
        </AnimatePresence>

        {cancel.confirming ? (
          <div className={PINNED}>
            <p className="font-mono text-[12.5px] text-error">{workflowCopy.cancelConfirm}</p>
            <p className="mt-0.5 mb-3 text-[13.5px] leading-snug text-fg-muted">
              {workflowCopy.cancelConfirmDetail}
            </p>
            <div className="flex gap-2">
              <button
                type="button"
                disabled={actionsLocked}
                onClick={cancel.dismiss}
                className="min-h-11 flex-1 rounded-md bg-tint/6 font-mono text-[12.5px] text-fg-muted disabled:opacity-55"
              >
                {workflowCopy.cancelConfirmBack}
              </button>
              <button
                type="button"
                disabled={actionsLocked}
                onClick={onCancel}
                className="min-h-11 flex-1 rounded-md bg-error/14 font-mono text-[12.5px] text-error disabled:opacity-55"
              >
                {workflowCopy.cancelConfirmAction}
              </button>
            </div>
          </div>
        ) : prompt === null ? null : prompt.wait.kind === 'user_continue' ||
          prompt.wait.questions.length === 0 ? (
          <div className={PINNED}>
            <button
              type="button"
              disabled={actionsLocked}
              onClick={() => void advance(prompt.executionId)}
              className="min-h-11 w-full rounded-md bg-blue/16 font-mono text-[13px] text-blue disabled:opacity-50"
            >
              {workflowCopy.continuePrompt}
            </button>
          </div>
        ) : (
          <WorkflowInputFlow
            questions={prompt.wait.questions}
            draftKey={prompt.executionId}
            savedDraft={draft}
            disabled={actionsLocked}
            touch
            actionsClassName={`${PINNED} [&>button]:flex-1`}
            onSubmit={(answers) => void advance(prompt.executionId, answers)}
          />
        )}
      </BottomSheet>
    </motion.section>
  );
}
