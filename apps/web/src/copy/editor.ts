import type { EditorAttemptFailureReason, EditorProcessDiagnostic } from '@isagi/shared/contracts';

import type { EditorPaneView, EditorSettledReason } from '../lib/editor/view.js';

// User-facing prose for the embedded editor: the editor pane from first launch
// through every settled failure.
//
// Every map here is keyed by a contract string union, so a new reason is a
// compile error rather than a blank surface. Two states are allowed a light
// touch — `idle`, where nothing has run, and `unknown`, where Isagi cannot
// confirm the retained editor is usable. Every actual failure is flat and
// factual, and says what was and was not done. Raw process output is never
// phrased; it is labelled evidence.

// ---------------------------------------------------------------------------
// The pane
// ---------------------------------------------------------------------------

/**
 * Shared with `copy/errors.ts`, which builds `editor_launch_failed`'s reason map
 * from it: a launch failure has to read identically whether it arrives as an API
 * response or is read back from the durable projection.
 */
export const editorAttemptFailureCopy = {
  session_socket_unavailable: "Couldn't create the editor's local socket.",
  launch_allocation_failed: "Couldn't start the editor process.",
  launch_interrupted: 'The launch was interrupted before the editor came up.',
  previous_incarnation_not_stopped:
    "The previous editor process wouldn't stop, so nothing was replaced.",
  launch_target_missing: "The worktree folder this editor points at isn't there any more.",
} satisfies Record<EditorAttemptFailureReason, string>;

export const editorProcessDiagnosticCopy = {
  launch_failed: 'Code Server failed to start.',
  attach_failed: "Isagi couldn't attach to the editor process.",
  process_missing: 'The editor process is gone.',
  exited: 'Code Server exited.',
  killed: 'The editor process was killed.',
} satisfies Record<EditorProcessDiagnostic, string>;

/** The header's right-hand status word. Lowercase, like every other pane's. */
export const editorPaneStatusCopy = {
  launching: 'starting',
  waiting_for_workbench: 'waiting',
  ready: 'ready',
  idle: 'idle',
  settled: 'stopped',
} satisfies Record<EditorPaneView['kind'], string>;

const editorProcessStatusCopy = {
  launch_failed: 'failed',
  attach_failed: 'failed',
  process_missing: 'gone',
  exited: 'exited',
  killed: 'killed',
} satisfies Record<EditorProcessDiagnostic, string>;

const editorSettledStatusCopy = {
  attempt_failed: 'failed',
  unreachable: 'unreachable',
  unknown: 'unknown',
} satisfies Record<Exclude<EditorSettledReason['kind'], 'process'>, string>;

/** A settled pane says what settled it, not just that something did. */
export function editorSettledStatusLabel(reason: EditorSettledReason): string {
  return reason.kind === 'process'
    ? editorProcessStatusCopy[reason.diagnostic]
    : editorSettledStatusCopy[reason.kind];
}

export function editorSettledCopy(reason: EditorSettledReason): string {
  switch (reason.kind) {
    case 'attempt_failed':
      return editorAttemptFailureCopy[reason.reason];
    case 'process':
      return editorProcessDiagnosticCopy[reason.diagnostic];
    case 'unreachable':
      return editorCopy.unreachable;
    case 'unknown':
      return editorCopy.unknown;
  }
}

export const editorCopy = {
  idle: 'No editor running for this worktree yet.',
  launching: 'Starting the editor…',
  waitingForWorkbench: 'Waiting for the workbench…',
  frameLoading: 'Loading the workbench…',
  unreachable: "The editor is running but isn't answering on its port.",
  // Isagi cannot confirm whether the retained editor is usable. This is
  // uncertainty rather than failure, so the treatment stays calm.
  unknown:
    "Isagi can't confirm whether this editor is usable. Restarting replaces its process with a fresh one.",
  action: {
    start: 'Start editor',
    restart: 'Restart editor',
    retry: 'Retry',
    starting: 'Starting…',
  },
  diagnostics: {
    show: 'Show startup output',
    hide: 'Hide startup output',
    /** Framing, not narration: what follows is Code Server's, never parsed by us. */
    label: (ptyProcessId: number) => `raw output · code-server · pid ${ptyProcessId}`,
    truncated: (droppedBytes: number) => `… ${formatBytes(droppedBytes)} dropped from the front`,
    empty: 'Isagi kept no startup output for this run.',
    retry: 'Try again',
  },
} as const;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kib = bytes / 1024;
  return kib < 1024 ? `${Math.round(kib)} KiB` : `${(kib / 1024).toFixed(1)} MiB`;
}
