import { agentSessionCopy, ptyCopy, ptySocketErrorCopy } from '../../../copy/index.js';
import type { PtyStreamNotice } from '../pty-stream/index.js';
import type { AttentionState } from '../types.js';
import { isPtyWebSocketErrorCode, type PaneView, type PtyPaneSession } from './view.js';

export type ExitInfo = { readonly exitCode: number | null; readonly signal: string | null };
export const NO_EXIT: ExitInfo = { exitCode: null, signal: null };

export function paneHasSharedActions(viewKind: PaneView['kind']): boolean {
  return viewKind !== 'blocked';
}

/**
 * Attention dot for a pane. The runtime is the single source of truth for session
 * attention (the `fallback`), and the rail dot aggregates those same runtime sources,
 * so on runtime-owned session state the pane and rail always agree. The pane then
 * overlays the connection- and terminal-level facts the runtime's DB projection cannot
 * see — `unsupported`, `moved` and a terminal that failed to build or restore — so in
 * exactly those cases the pane dot may intentionally differ from the rail dot.
 */
export function paneViewAttention(
  view: PaneView,
  fallback: AttentionState,
  session: PtyPaneSession | null,
): AttentionState {
  switch (view.kind) {
    case 'unsupported':
      // The harness has no runtime adapter — a connection-level fact.
      return 'error';
    case 'presentation_failed':
    case 'restore_incomplete':
      return 'error';
    case 'moved':
      // The attachment was taken over by another pane. A moved agent is worth
      // re-homing (waiting); a moved terminal carries no resumable work (idle).
      return session?.kind === 'terminal_session' ? 'idle' : 'waiting';
    default:
      // attachable / needs_fresh / detached / live / empty all trust the runtime source.
      return fallback;
  }
}

/** Whether the pane frame recedes: its body is a prompt standing in for a session. */
export function paneViewDimmed(view: PaneView): boolean {
  switch (view.kind) {
    case 'attachable':
    case 'needs_fresh':
    case 'moved':
    case 'unsupported':
    case 'blocked':
    case 'unavailable':
      return true;
    default:
      return false;
  }
}

/** Whether the pane frame reads as broken: something failed, not merely stopped. */
export function paneViewErrored(view: PaneView): boolean {
  switch (view.kind) {
    case 'unsupported':
    case 'blocked':
    case 'presentation_failed':
    case 'restore_incomplete':
      return true;
    case 'attachable':
      return view.resumeFailed;
    case 'detached':
      return view.rejoinFailed;
    default:
      return false;
  }
}

/**
 * The action that reconnects a detached pane. Claiming a terminal whose process is
 * gone relaunches a shell in place, so it says so rather than promising a reconnect.
 */
export function paneReconnectLabel(
  view: Extract<PaneView, { kind: 'detached' }>,
  session: PtyPaneSession | null,
): string {
  const processGone =
    view.reason === 'exited' ||
    (session !== null && session.status !== 'starting' && session.status !== 'running');
  return session?.kind === 'terminal_session' && processGone
    ? ptyCopy.detached.action.newShell
    : ptyCopy.detached.action.reconnect;
}

/**
 * The header status label for a live session: omits the routine `running` state because the pane
 * header's attention badge already carries live state, while preserving failures, exits, and
 * startup transitions.
 */
export function liveSessionStatusLabel(
  status: PtyPaneSession['status'],
  statusReason: PtyPaneSession['statusReason'],
  exit: ExitInfo,
): string {
  if (status === 'running' && statusReason === null) {
    return '';
  }
  return ptyCopy.sessionStatus(status, statusReason, exit);
}

/** The compact, right-aligned header status for a pane. */
export function paneStatusLabel(
  view: PaneView,
  session: PtyPaneSession | null,
  attaching: boolean,
  exit: ExitInfo,
): string {
  switch (view.kind) {
    case 'empty':
      return ptyCopy.noSession;
    case 'unsupported':
      return ptyCopy.unsupportedHarness.status;
    case 'moved':
      return ptyCopy.movedAttachment.status;
    case 'attachable':
      return view.resumeFailed
        ? agentSessionCopy.status.resume_failed
        : agentSessionCopy.status.resume_available;
    case 'needs_fresh':
      // Sourced from the same place as the start-fresh prompt so the header and
      // the prompt can never drift.
      return agentSessionCopy.status.start_fresh;
    case 'blocked':
    case 'unavailable':
      return agentSessionCopy.launchBlock.status[view.reason];
    case 'detached':
      return view.reason === 'exited'
        ? ptyCopy.detached.status.exited
        : ptyCopy.detached.status.disconnected;
    case 'reconnecting':
      return ptyCopy.reconnecting.status;
    case 'presentation_failed':
      return ptyCopy.presentationFailed.status;
    case 'restore_incomplete':
      return ptyCopy.restoreIncomplete.status;
    case 'live':
      if (attaching) {
        return ptyCopy.attaching;
      }
      return session
        ? liveSessionStatusLabel(session.status, session.statusReason, exit)
        : ptyCopy.noSession;
  }
}

/**
 * The one-line notice bar under the header, when there is something honest to say
 * that the pane body does not already say.
 */
export function paneNotice(
  view: PaneView,
  session: PtyPaneSession | null,
  socketNotice: PtyStreamNotice | null,
  rendererWarning: string | null,
): string | null {
  switch (view.kind) {
    case 'empty':
    case 'unsupported':
    case 'detached':
    case 'reconnecting':
    case 'presentation_failed':
    case 'restore_incomplete':
      return null;
    case 'moved':
      return ptySocketErrorCopy.byReason('session_attachment_moved');
    case 'attachable':
    case 'needs_fresh':
      return session ? ptyCopy.sessionNotice(session.status, session.statusReason) : null;
    case 'blocked':
    case 'unavailable':
      return agentSessionCopy.launchBlock.body[view.reason];
    case 'live':
      return resolveSocketNotice(socketNotice) ?? rendererWarning;
  }
}

function resolveSocketNotice(notice: PtyStreamNotice | null): string | null {
  if (!notice) {
    return null;
  }
  if (notice.code) {
    return ptySocketErrorCopy.byReason(
      isPtyWebSocketErrorCode(notice.code) ? notice.code : 'unknown',
    );
  }
  return notice.message ?? null;
}
