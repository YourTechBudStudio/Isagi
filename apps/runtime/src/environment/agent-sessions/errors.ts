import { Data, Effect } from 'effect';

import {
  describeSafely,
  type SafeDescription,
  type SafeDiagnostic,
} from '../../platform/diagnostics/index.js';
import type { DatabaseError } from '../../platform/persistence/index.js';
import type { AgentSessionRow } from '../sessions/types.js';
import type { AgentSessionRepository } from './repository.js';

export type AgentSessionErrorCode =
  | 'session_not_found'
  | 'active_process_missing'
  | 'active_process_not_running'
  /** The incarnation an attach named is no longer the session's live process. */
  | 'process_incarnation_stale'
  | 'harness_metadata_missing'
  | 'harness_metadata_invalid'
  /** No pane holds the session any more, so it may not get a new controller. */
  | 'session_not_placed'
  /** A worktree or project delete holds the session's worktree or project. */
  | 'session_deleting'
  /** The agent is not in terminal mode (used by terminal-only PTY attach guards). */
  | 'not_in_terminal_mode'
  /** The agent is under Fluidcast voice control (or failed voice handoff), refusing prompt/interrupt. */
  | 'agent_in_voice_mode'
  /** The request requires GUI mode, but the agent is under another controller. */
  | 'gui_mode_required'
  /** The agent's harness does not support GUI mode. */
  | 'gui_unavailable'
  /** The agent's hosted GUI SDK session faulted in-session; explicit relaunch is required. */
  | 'gui_session_faulted'
  /** The agent is in GUI mode, but no live hosted SDK session is currently open. */
  | 'gui_session_not_live'
  /** The request was made under an earlier controller than the agent's current one. */
  | 'interaction_changed';

export type GuiResumeErrorCode =
  | 'gui_session_busy'
  | 'gui_action_failed'
  | 'gui_resume_session_in_use'
  | 'gui_resume_session_not_found'
  | 'gui_resume_unsupported'
  | 'gui_resume_listing_unavailable';

export class GuiResumeError
  extends Data.TaggedError('GuiResumeError')<{
    readonly code: GuiResumeErrorCode;
    readonly message: string;
    readonly reason?: 'probe_failed' | 'store_unreadable' | undefined;
  }>
  implements SafeDiagnostic
{
  constructor(
    code: GuiResumeErrorCode,
    message: string,
    extra?: { readonly reason?: 'probe_failed' | 'store_unreadable' | undefined },
  ) {
    super({ code, message, ...extra });
  }

  [describeSafely](): SafeDescription {
    return { label: `GUI resume refused ${this.code}`, cause: null };
  }
}

/**
 * An agent session operation was refused.
 */
export class AgentSessionError
  extends Data.TaggedError('AgentSessionError')<{
    readonly code: AgentSessionErrorCode;
    readonly message: string;
    readonly voiceMode?: 'fluidcast' | 'fluidcast_failed' | undefined;
    readonly fault?: { readonly code: string; readonly detail: string } | undefined;
  }>
  implements SafeDiagnostic
{
  constructor(
    code: AgentSessionErrorCode,
    message: string,
    extra?: {
      readonly voiceMode?: 'fluidcast' | 'fluidcast_failed' | undefined;
      readonly fault?: { readonly code: string; readonly detail: string } | undefined;
    },
  ) {
    super({ code, message, ...extra });
  }

  [describeSafely](): SafeDescription {
    return { label: `Agent session refused ${this.code}`, cause: null };
  }
}

/** The terminal stop that precedes a driver switch reported an error, so the switch aborted. */
export class AgentTerminalStopFailed extends Data.TaggedError('AgentTerminalStopFailed')<{
  readonly agentSessionId: number;
  readonly ptyProcessId: number;
  /** Rendered with `describeOperationalCause`, so it is safe to show and log. */
  readonly diagnostic: string;
}> {}

export function notInTerminalMode(
  agentSessionId: number,
  mode: 'gui' | 'fluidcast' | 'fluidcast_failed',
): AgentSessionError {
  return new AgentSessionError(
    'not_in_terminal_mode',
    `Agent session ${agentSessionId} is not in terminal mode (current controller: ${mode}).`,
  );
}

export function agentInVoiceMode(
  agentSessionId: number,
  mode: 'fluidcast' | 'fluidcast_failed',
): AgentSessionError {
  return new AgentSessionError(
    'agent_in_voice_mode',
    `Agent session ${agentSessionId} is in ${mode} voice mode. Switch it back to gui or terminal mode, then retry.`,
    { voiceMode: mode },
  );
}

export function interactionChanged(agentSessionId: number): AgentSessionError {
  return new AgentSessionError(
    'interaction_changed',
    `Agent session ${agentSessionId} changed controllers after this request was made.`,
  );
}

export const findAgentSessionOrFail = Effect.fnUntraced(function* (
  repository: Pick<AgentSessionRepository['Service'], 'find'>,
  agentSessionId: number,
): Effect.fn.Return<AgentSessionRow, DatabaseError | AgentSessionError> {
  const session = yield* repository.find(agentSessionId);
  if (!session) {
    return yield* new AgentSessionError(
      'session_not_found',
      `Agent session ${agentSessionId} was not found.`,
    );
  }
  return session;
});
