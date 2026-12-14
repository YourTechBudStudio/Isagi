import { Effect } from 'effect';

import {
  AgentInputWriteError,
  admitTerminalPrompt,
  admissionPollMs,
  defaultSendReadyTimeoutMs,
  interruptTerminal,
  PromptAdmissionError,
  writeInputSteps,
  type AdmitPromptError,
  type PromptAdmissionCode,
  type PromptAdmissionDeps,
  type PromptAdmissionReason,
} from '../../controllers/terminal/index.js';
import { describeOperationalCause } from '../../platform/diagnostics/index.js';
import type { DatabaseError } from '../../platform/persistence/index.js';
import type { PtyInputError } from '../../pty-processes/index.js';
import { AgentSessionError } from './errors.js';

export {
  admissionPollMs,
  AgentInputWriteError,
  defaultSendReadyTimeoutMs,
  interruptTerminal,
  PromptAdmissionError,
  writeInputSteps,
  type AdmitPromptError,
  type PromptAdmissionCode,
  type PromptAdmissionDeps,
  type PromptAdmissionReason,
};

export const admitPrompt = admitTerminalPrompt<AgentSessionError>;

/**
 * Maps PTY write/service failures from `admitPrompt` / `interruptTerminal` to `AgentSessionError`
 * or `AgentInputWriteError`, letting `DatabaseError` propagate.
 */
export function mapPtyInputFailure(
  agentSessionId: number,
  error: PtyInputError,
): Effect.Effect<never, DatabaseError | AgentSessionError | AgentInputWriteError> {
  if (error._tag === 'DatabaseError') return Effect.fail(error);
  if (error._tag === 'PtyServiceError') {
    switch (error.code) {
      case 'active_process_missing':
        return Effect.fail(
          new AgentSessionError(
            'active_process_missing',
            `Agent session ${agentSessionId} has no active PTY process.`,
          ),
        );
      case 'active_process_not_running':
      case 'session_not_running':
      case 'backend_session_missing':
        return Effect.fail(
          new AgentSessionError(
            'active_process_not_running',
            `Agent session ${agentSessionId} active process is not running.`,
          ),
        );
      default:
        break;
    }
  }
  const diagnostic = describeOperationalCause(error);
  const ptyProcessId = error.ptyProcessId ?? null;
  return Effect.logWarning('Agent session terminal input write failed').pipe(
    Effect.annotateLogs({ agentSessionId, ptyProcessId, cause: diagnostic }),
    Effect.andThen(
      Effect.fail(new AgentInputWriteError({ agentSessionId, ptyProcessId, diagnostic })),
    ),
  );
}
