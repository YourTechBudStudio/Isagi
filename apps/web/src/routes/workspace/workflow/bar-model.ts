import {
  Activity,
  Check,
  CircleAlert,
  CircleSlash,
  MessageCircle,
  Pause,
  Play,
  RotateCw,
  X,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useState } from 'react';

import type { WorkflowRunSummary } from '@isagi/shared/contracts';

import { workflowCopy } from '../../../copy/index.js';
import type {
  WorkflowPresentationStatus,
  WorkflowRunPresentation,
  WorkflowTone,
  WorkflowUserWait,
} from '../../../lib/workspace/workflow/derive.js';

// What the desktop workflow bar and the phone's row and sheet agree on, whatever their layout.

export const statusIcon: Record<WorkflowPresentationStatus, LucideIcon> = {
  preparing: Activity,
  driving: Activity,
  waiting_user: MessageCircle,
  paused: Pause,
  failed: CircleAlert,
  cancelled: CircleSlash,
  done: Check,
};

export const toneClasses: Record<WorkflowTone, { readonly text: string; readonly signal: string }> =
  {
    working: { text: 'text-working', signal: 'bg-working' },
    waiting: { text: 'text-waiting', signal: 'bg-waiting' },
    idle: { text: 'text-fg-subtle', signal: 'bg-idle' },
    error: { text: 'text-error', signal: 'bg-error' },
    success: { text: 'text-green', signal: 'bg-green' },
  };

export interface WorkflowPrompt {
  readonly wait: WorkflowUserWait;
  readonly executionId: number;
}

/**
 * What the run is asking the person, if anything.
 *
 * A paused run still accepts an answer, and showing the form then is honest as long as it does not
 * imply the graph resumed.
 */
export function workflowPrompt(
  summary: WorkflowRunSummary,
  presentation: WorkflowRunPresentation,
): WorkflowPrompt | null {
  return presentation.canAnswer && presentation.wait !== null && summary.current !== null
    ? { wait: presentation.wait, executionId: summary.current.executionId }
    : null;
}

/**
 * Which run the person confirmed cancelling — not merely that they confirmed something.
 *
 * The bar is one component across run swaps, so a boolean here outlives the run it was raised
 * for. A committed render could then show run 77's confirmation while `onCancel` already pointed
 * at run 88, and a click in that frame would cancel a workflow nobody confirmed. Comparing the id
 * during render closes the window; an effect cannot, because it runs a paint too late.
 */
export function useCancelConfirmation(runId: number, status: WorkflowPresentationStatus) {
  const [confirmingRunId, setConfirmingRunId] = useState<number | null>(null);

  useEffect(() => {
    // A run that moved on has nothing left to confirm; the render-time comparison already hides it,
    // and this clears the stale id so it cannot match again if the same run returns.
    setConfirmingRunId(null);
  }, [runId, status]);

  return {
    confirming: confirmingRunId === runId,
    ask: () => setConfirmingRunId(runId),
    dismiss: () => setConfirmingRunId(null),
  };
}

export interface WorkflowRunAction {
  readonly icon: LucideIcon;
  readonly label: string;
  readonly hint?: string | undefined;
  readonly accent?: boolean | undefined;
  readonly active?: boolean | undefined;
  readonly onClick: () => void;
}

/**
 * Availability comes from the runtime, not from the presentation status.
 *
 * The summary's `controls` are rechecked at mutation time, so offering exactly what they permit is
 * what stops the bar from showing a button the runtime is guaranteed to refuse.
 */
export function workflowRunActions(input: {
  readonly controls: WorkflowRunPresentation['controls'];
  readonly confirmingCancel: boolean;
  readonly onPause: () => void;
  readonly onResume: () => void;
  readonly onRetry: () => void;
  readonly onDismiss: () => void;
  readonly onCancelIntent: () => void;
}): readonly WorkflowRunAction[] {
  const { controls } = input;
  const actions: WorkflowRunAction[] = [];
  if (controls.pause) actions.push({ icon: Pause, label: 'Pause', onClick: input.onPause });
  if (controls.resume) {
    actions.push({ icon: Play, label: 'Resume', onClick: input.onResume, accent: true });
  }
  if (controls.retry) {
    actions.push({
      icon: RotateCw,
      label: 'Retry',
      hint: workflowCopy.retryPinNote,
      onClick: input.onRetry,
      accent: true,
    });
  }
  if (controls.cancel) {
    actions.push({
      icon: X,
      label: 'Cancel',
      onClick: input.onCancelIntent,
      active: input.confirmingCancel,
    });
  }
  if (controls.dismiss) {
    actions.push({
      icon: X,
      label: workflowCopy.dismissLabel,
      hint: workflowCopy.dismissDetail,
      onClick: input.onDismiss,
    });
  }
  return actions;
}
