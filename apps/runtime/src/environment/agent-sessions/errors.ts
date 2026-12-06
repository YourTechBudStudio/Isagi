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
  /** The agent is not in terminal mode: Fluidcast controls it, or a switch to Fluidcast failed. */
  | 'not_in_terminal_mode'
  /** The request was made under an earlier controller than the agent's current one. */
  | 'interaction_changed';

/**
 * An agent session operation was refused. Constructed positionally (`new AgentSessionError(code, message)`), as it was
 * before it became a tagged error, so existing call sites keep their shape.
 */
export class AgentSessionError
  extends Data.TaggedError('AgentSessionError')<{
    readonly code: AgentSessionErrorCode;
    readonly message: string;
  }>
  implements SafeDiagnostic
{
  constructor(code: AgentSessionErrorCode, message: string) {
    super({ code, message });
  }

  [describeSafely](): SafeDescription {
    return { label: `Agent session refused ${this.code}`, cause: null };
  }
}

/** The terminal stop that precedes a switch to Fluidcast reported an error, so Fluidcast was not started. */
export class AgentTerminalStopFailed extends Data.TaggedError('AgentTerminalStopFailed')<{
  readonly agentSessionId: number;
  readonly ptyProcessId: number;
  /** Rendered with `describeOperationalCause`, so it is safe to show and log. */
  readonly diagnostic: string;
}> {}

/**
 * The refusal of terminal work while the agent is not in terminal mode. A workflow author reads it
 * on a failed `send_prompt`, so it says what to do.
 */
export function notInTerminalMode(
  agentSessionId: number,
  mode: 'fluidcast' | 'fluidcast_failed',
): AgentSessionError {
  return new AgentSessionError(
    'not_in_terminal_mode',
    `Agent session ${agentSessionId} isn't in terminal mode: ${mode === 'fluidcast' ? 'Fluidcast controls it' : 'its switch to Fluidcast failed'}. Switch its pane back to the terminal, then retry.`,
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
