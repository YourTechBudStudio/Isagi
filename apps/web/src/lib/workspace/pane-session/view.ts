import { Schema } from 'effect';

import {
  harnessLaunchBlockReasonSchema,
  ptyWebSocketErrorCodeSchema,
  type AgentSessionMetadata,
  type AgentSessionRecoveryAction,
  type HarnessLaunchBlockReason,
  type HarnessLaunchProjection,
  type PaneSessionClaimInput,
  type PaneSessionCreateInput,
  type PtyWebSocketErrorCode,
  type SurfacePane,
  type TerminalSessionMetadata,
} from '@isagi/shared/contracts';

import type { TerminalSealReason } from '../terminal-cache/index.js';

/**
 * The session bound to a pane, flattened so the discriminant and the metadata
 * sit at the same level. This is the only session shape the pane UI reasons
 * about.
 */
export type PtyPaneSession =
  | ({ readonly kind: 'agent_session' } & AgentSessionMetadata)
  | ({ readonly kind: 'terminal_session' } & TerminalSessionMetadata);

/**
 * The facts about the pane's PTY attachment that the *view* depends on. The
 * runtime projection says what the session is; these say what this pane's own
 * stream and terminal did, which the projection cannot see.
 */
export type PaneConnectionSnapshot = {
  /**
   * The socket-level error code, when an attach surfaced one. Only the two
   * connection-owned conditions — `unsupported_harness` and
   * `session_attachment_moved` — change the view; every other code is a
   * transient notice on a still-live pane.
   */
  readonly code: PtyWebSocketErrorCode | null;
  /**
   * Whether the user has asked to (re)attach a stopped-but-recoverable agent
   * session, or this pane's stream is still attached to it. Running sessions
   * attach automatically and never need this; it is the "Resume" / "Reclaim"
   * affordance made explicit, and it keeps an attached stream on screen when the
   * runtime reports the exit before the stream's own exit frame arrives.
   */
  readonly attachRequested: boolean;
  /** Why this pane's stream ended, once it has; `null` while connecting, attached or never attached. */
  readonly sealReason: TerminalSealReason | null;
  /** An automatic rejoin of the session's replacement process failed (a failure, not a refusal). */
  readonly rejoinFailed: boolean;
  /** The connection was lost and the pane is rejoining the same live process by itself. */
  readonly reconnecting: boolean;
  /**
   * The terminal itself failed: it never got built (`build`), or its cold restore never
   * completed (`restore`). Both say nothing about the session, which is otherwise fine.
   */
  readonly terminalFailure: PaneTerminalFailure | null;
};

export type PaneTerminalFailure = {
  readonly kind: 'build' | 'restore';
  readonly detail: string | null;
};

// Contract-backed: the code already arrived on a schema-validated message, so the
// authoritative union is the single source of truth. A hand-maintained list here
// silently dropped launch-block codes (`harness_disabled` and friends) before they
// could reach a pane, which is exactly the drift we no longer want.
export const isPtyWebSocketErrorCode: (code: unknown) => code is PtyWebSocketErrorCode = Schema.is(
  ptyWebSocketErrorCodeSchema,
);

// Derived from the contract for the same reason as above.
const isHarnessLaunchBlockCode = Schema.is(harnessLaunchBlockReasonSchema);

/**
 * Whether a launch-block code should move a pane out of its stale blocker on the
 * next control-plane snapshot. The runtime projection is authoritative for the
 * view; this only decides whether a socket/claim failure warrants a refetch.
 */
export function isLaunchBlockCode(code: string | null | undefined): boolean {
  return code != null && isHarnessLaunchBlockCode(code);
}

/**
 * What a pane should render. A pure projection of the backend session state and
 * the connection snapshot — the single place pane presentation precedence lives.
 * Everything a pane shows about its state (body, header status, notice, attention,
 * framing) derives from this one value, so they cannot disagree.
 */
export type PaneView =
  | { readonly kind: 'empty' }
  /** Mount the terminal: the session is running, or we are attaching/resuming. */
  | { readonly kind: 'live' }
  /** Stopped agent session that claim+attach can recover. */
  | { readonly kind: 'attachable'; readonly resumeFailed: boolean }
  /** Stopped agent session that can only be replaced — claim+attach would fail. */
  | { readonly kind: 'needs_fresh' }
  /** The attachment was taken over by another pane. */
  | { readonly kind: 'moved' }
  /** The harness has no runtime adapter wired yet. */
  | { readonly kind: 'unsupported' }
  /**
   * Recovering this pane would create a process, but harness policy forbids it
   * (disabled, or the config/onboarding is not in a launchable state), or this
   * version of Isagi does not ship the harness. Terminal
   * and close-only — retry-in-place would just fail for the same reason. It clears
   * itself when policy makes the harness launchable again.
   */
  | { readonly kind: 'blocked'; readonly reason: HarnessLaunchBlockReason }
  /**
   * Recovering this pane would create a process, but the harness is unavailable or
   * inventory is still settling. Retained, with an honest recheck that refreshes
   * inventory before re-evaluating.
   */
  | { readonly kind: 'unavailable'; readonly reason: HarnessLaunchBlockReason }
  /**
   * The pane's stream ended and nothing above accounts for it: the process exited, the
   * socket dropped or failed, or another attachment replaced this one. The final output
   * stays on screen beneath a recovery prompt; reconnecting claims the session again,
   * which relaunches a fresh shell in place for a terminal whose process is gone.
   */
  | {
      readonly kind: 'detached';
      readonly reason: Exclude<TerminalSealReason, 'moved'>;
      readonly rejoinFailed: boolean;
    }
  /**
   * Only the connection was lost: the process is believed alive and the pane is on its way back to
   * it. The final output stays on screen. It ends as `live`, or as `detached` after a while.
   */
  | { readonly kind: 'reconnecting' }
  /** The terminal could not be built for a session that is otherwise fine. */
  | { readonly kind: 'presentation_failed'; readonly detail: string | null }
  /**
   * The terminal was built but its cold restore never completed. The partial buffer is
   * never shown: half a session reads as a real one and would be trusted like one.
   */
  | { readonly kind: 'restore_incomplete'; readonly detail: string | null };

export function ptyPaneSession(session: SurfacePane['session']): PtyPaneSession | null {
  if (!session) {
    return null;
  }
  switch (session.kind) {
    case 'agent_session':
      return { kind: 'agent_session', ...session.agentSession };
    case 'terminal_session':
      return { kind: 'terminal_session', ...session.terminalSession };
    case 'editor_context':
    case 'browser_session':
      // Editor contexts and browser sessions are not PTY-backed: they own no
      // attachment, attach token, or terminal view.
      return null;
  }
}

/** A pane that has not connected: its view then depends only on the session and its harness. */
export const DISCONNECTED_PANE: PaneConnectionSnapshot = {
  code: null,
  attachRequested: false,
  sealReason: null,
  rejoinFailed: false,
  reconnecting: false,
  terminalFailure: null,
};

/**
 * Decide what a pane renders. The backend's `recoveryAction` is the single
 * source of truth for whether a stopped agent session can be recovered:
 *
 *  - `connect_existing` → claim+attach connects to an existing process
 *  - `resume_existing` → claim+attach relaunches with harness resume metadata
 *  - `relaunch_fresh` → claim+attach relaunches fresh in the same durable session
 *  - `create_replacement` → claim+attach is guaranteed to fail → needs_fresh
 *
 * Terminals have no durable harness session; reattaching relaunches a fresh
 * shell in place, so a stopped terminal has no Resume / Start-fresh prompt. Once
 * a pane's own stream has ended, though, it shows the `detached` prompt like any
 * other session, so reconnecting is always an action the user takes in the
 * middle of the pane rather than a control tucked into a corner.
 *
 * Precedence: connection-owned takeovers (`unsupported`, `moved`), then the
 * runtime's recovery verdict for a stopped agent, then a rejoin under way, then
 * terminal failures, then the end of this pane's stream, then `live`.
 */
export function derivePaneView(
  session: PtyPaneSession | null,
  connection: PaneConnectionSnapshot,
  launch: HarnessLaunchProjection,
): PaneView {
  if (!session) {
    return { kind: 'empty' };
  }
  if (connection.code === 'unsupported_harness') {
    return { kind: 'unsupported' };
  }
  if (connection.code === 'session_attachment_moved' || connection.sealReason === 'moved') {
    // Reclaiming a moved attachment connects to a live process — it never creates
    // one — so it stays available even under a blocked launch projection.
    return { kind: 'moved' };
  }

  const running = session.status === 'starting' || session.status === 'running';
  // Ahead of the terminal failures: a restore cut short by the dropped connection is redone whole.
  if (running && connection.reconnecting) {
    return { kind: 'reconnecting' };
  }
  if (running || session.kind === 'terminal_session') {
    return terminalFailureView(connection) ?? detachedView(connection) ?? { kind: 'live' };
  }

  // Non-running agent session. If recovering it would create a process and the
  // runtime says this harness is not launchable, surface the blocker instead of a
  // Resume / Start-fresh action that would fail for the same reason. Pure attach
  // (`connect_existing`) is never gated here.
  if (recoveryRequiresProcessCreation(session.recoveryAction) && launch.status === 'blocked') {
    return blockedView(launch.reason);
  }

  if (session.recoveryAction === 'create_replacement') {
    return { kind: 'needs_fresh' };
  }
  // A terminal that failed to build or restore is reported whether or not the
  // request that hit it is spent (a failed replay always ends its stream); its
  // retry is the same claim+attach that Resume would make.
  const failure = terminalFailureView(connection);
  if (failure) {
    return failure;
  }
  // A request the stream already answered by ending is spent; the stopped session
  // falls back to its recovery prompt.
  if (connection.attachRequested && connection.sealReason === null) {
    return { kind: 'live' };
  }
  return {
    kind: 'attachable',
    resumeFailed: session.diagnosticCode === 'harness_resume_failed',
  };
}

function terminalFailureView(connection: PaneConnectionSnapshot): PaneView | null {
  const failure = connection.terminalFailure;
  if (!failure) return null;
  return failure.kind === 'build'
    ? { kind: 'presentation_failed', detail: failure.detail }
    : { kind: 'restore_incomplete', detail: failure.detail };
}

function detachedView(connection: PaneConnectionSnapshot): PaneView | null {
  const reason = connection.sealReason;
  if (reason === null || reason === 'moved') return null;
  return { kind: 'detached', reason, rejoinFailed: connection.rejoinFailed };
}

/**
 * What a mounted pane asks of the terminal cache. The two answers are deliberately
 * independent:
 *
 *  - `connect` is transport intent. It collapses the moment a session exits or its socket
 *    drops, because holding a dead socket open would be a lie.
 *  - `mounted` is rendering presence. A pane bound to a session occupies its placement for
 *    as long as it is on screen, and it keeps showing the sealed final output of a session
 *    that already exited, beneath that pane's recovery prompt. Retention keys off this, so a terminal the user can still read is
 *    never an eviction candidate.
 *
 * Collapsing the two — letting a lost connection also drop rendering presence — makes a
 * visible sealed terminal look hidden, and retention will dispose it out from under the pane.
 */
export function derivePaneAttachmentIntent(
  session: PtyPaneSession | null,
  connectRequested: boolean,
): { readonly connect: boolean; readonly mounted: boolean } {
  return { connect: session !== null && connectRequested, mounted: session !== null };
}

// `connect_existing` attaches to an already-running process; the other recovery
// actions relaunch/replace and therefore need a fresh process the launch policy
// governs.
export function recoveryRequiresProcessCreation(action: AgentSessionRecoveryAction): boolean {
  return (
    action === 'resume_existing' || action === 'relaunch_fresh' || action === 'create_replacement'
  );
}

// Policy blocks (disabled / onboarding / config) are terminal from the pane —
// only a config change fixes them, so the state is close-only. Availability blocks
// are recheckable in place.
function blockedView(reason: HarnessLaunchBlockReason): PaneView {
  if (
    reason === 'harness_disabled' ||
    reason === 'onboarding_incomplete' ||
    reason === 'config_invalid' ||
    // This version of Isagi does not ship the harness: rechecking cannot change that.
    reason === 'harness_unavailable'
  ) {
    return { kind: 'blocked', reason };
  }
  return { kind: 'unavailable', reason };
}

export function claimInputForSession(
  paneId: number,
  session: PtyPaneSession,
  expectedProcessIncarnation?: string,
): PaneSessionClaimInput {
  const expected = expectedProcessIncarnation === undefined ? {} : { expectedProcessIncarnation };
  return session.kind === 'agent_session'
    ? {
        action: 'claim_agent_session',
        paneId,
        agentSessionId: session.id,
        expectedInteractionGeneration: session.interaction.generation,
        ...expected,
      }
    : { action: 'claim_terminal_session', paneId, terminalSessionId: session.id, ...expected };
}

export function startFreshInputForSession(
  paneId: number,
  session: PtyPaneSession,
): PaneSessionCreateInput {
  return session.kind === 'agent_session'
    ? { kind: 'agent_session', paneId, harness: session.harness }
    : { kind: 'terminal_session', paneId };
}
