import type {
  AgentSessionRecoveryAction,
  AgentSessionStatusReason,
  SessionDiagnosticCode,
  SessionStatus,
  TerminalSessionStatusReason,
} from '@isagi/shared/contracts';

import { ptyIncarnation, type Incarnation, type ResumeHint } from '../../harnesses/index.js';
import { exitDetail } from '../../pty-processes/index.js';
import type { AgentControl } from '../agent-sessions/control.js';
import type { DerivedAgentSessionState, DerivedTerminalSessionState } from '../surfaces/types.js';
import type { AgentSessionRow, TerminalSessionRow } from './types.js';

/**
 * The agent's status from its row and its current controller. In Fluidcast mode the interaction
 * overrides the persisted PTY pointer, which still names the stopped terminal.
 */
export function deriveAgentSessionState(
  session: AgentSessionRow,
  control: AgentControl,
): DerivedAgentSessionState {
  const process = session.activePtyProcess;
  if (session.marker.status === 'invalid') {
    return agentState(
      'failed',
      'harness_metadata_invalid',
      'harness_metadata_invalid',
      session.marker.diagnostic ?? 'Harness metadata is invalid.',
      'create_replacement',
    );
  }
  if (session.marker.status === 'missing') {
    return agentState(
      'failed',
      'harness_metadata_missing',
      'harness_metadata_missing',
      'Harness metadata is missing.',
      'create_replacement',
    );
  }
  if (control.mode === 'fluidcast') {
    return control.worker.state === 'live' && control.hosted?.status === 'live'
      ? agentState('running', null, null, null, 'connect_existing')
      : agentState(
          'failed',
          'agent_worker_failed',
          null,
          control.hosted?.status === 'faulted'
            ? control.hosted.fault.detail
            : control.worker.state === 'ended'
              ? control.worker.reason
              : 'session_missing',
          'connect_existing',
        );
  }
  if (control.mode === 'fluidcast_failed') {
    return agentState(
      'failed',
      'agent_worker_failed',
      null,
      control.failure.code,
      'connect_existing',
    );
  }
  if (control.mode === 'gui') {
    if (control.hosted === null) {
      return agentState('starting', null, null, null, 'connect_existing');
    }
    if (control.hosted.status === 'live') {
      return agentState('running', null, null, null, 'connect_existing');
    }
    return agentState(
      'failed',
      'agent_worker_failed',
      null,
      control.hosted.fault.detail,
      'connect_existing',
    );
  }
  if (!session.activePtyProcessId) {
    return agentState('starting', null, null, null, 'connect_existing');
  }
  if (process?.status === 'starting' || process?.status === 'running') {
    return agentState(process.status, null, null, null, 'connect_existing');
  }
  // A process that is not running is recovered by a relaunch, which needs a plan: a hint that cannot give one fails
  // the session with its code. A running or starting session is never failed by its hint.
  if (session.resumeHint._tag === 'unknown') {
    return agentState(
      'failed',
      session.resumeHint.code,
      session.resumeHint.code,
      unknownHintDetail(session.resumeHint.code),
      'create_replacement',
    );
  }
  const recovery = recoveryFor(session.resumeHint);
  if (!process) {
    return agentState(
      'failed',
      'pty_process_missing',
      'pty_process_missing',
      'No active PTY process exists for this agent session.',
      recovery,
    );
  }
  switch (process.status) {
    case 'killed':
      return agentState(
        'killed',
        process.statusReason === 'runtime_shutdown' ? 'runtime_shutdown' : 'harness_process_killed',
        null,
        null,
        recovery,
      );
    case 'exited':
      return agentState('exited', 'harness_process_exited', null, exitDetail(process), recovery);
    case 'failed':
      if (process.statusReason === 'backend_launch_failed')
        return recovery === 'resume_existing'
          ? agentState(
              'failed',
              'harness_resume_failed',
              'harness_resume_failed',
              exitDetail(process),
              'resume_existing',
            )
          : agentState(
              'failed',
              'harness_launch_failed',
              'harness_launch_failed',
              exitDetail(process),
              'relaunch_fresh',
            );
      if (process.statusReason === 'backend_attach_failed')
        return agentState(
          'failed',
          'process_attach_failed',
          'pty_process_attach_failed',
          exitDetail(process),
          recovery,
        );
      if (
        process.statusReason === 'backend_process_missing' ||
        process.statusReason === 'runtime_ephemeral_lost'
      )
        return agentState(
          'failed',
          'pty_process_missing',
          'pty_process_missing',
          exitDetail(process),
          recovery,
        );
      return agentState(
        'failed',
        'harness_process_exited',
        'pty_process_not_running',
        exitDetail(process),
        recovery,
      );
  }
}

/** How a stopped session is recovered under its resume hint. */
export function recoveryFor(hint: ResumeHint): AgentSessionRecoveryAction {
  switch (hint._tag) {
    case 'resume':
      return 'resume_existing';
    case 'fresh':
      return 'relaunch_fresh';
    case 'unknown':
      return 'create_replacement';
  }
}

function unknownHintDetail(code: 'harness_metadata_missing' | 'harness_metadata_invalid') {
  return code === 'harness_metadata_missing'
    ? 'Harness metadata is missing.'
    : "The agent's native session could not be determined from its records.";
}

/**
 * The session's live terminal process incarnation, the opaque token clients bind a terminal
 * presentation to (ADR 0006). `null` whenever no terminal process is live: none launched yet, the
 * last one stopped, or (passing the agent's `control`) the agent is not in terminal mode. Under
 * Fluidcast the worker streams no terminal; after a failed switch no terminal is offered, even
 * one whose stop failed and that is still running.
 */
export function sessionProcessIncarnation(
  session: AgentSessionRow | TerminalSessionRow,
  control?: AgentControl,
): Incarnation | null {
  if (control !== undefined && control.mode !== 'terminal') return null;
  const process = session.activePtyProcess;
  if (session.activePtyProcessId === null || process === null) return null;
  return process.status === 'starting' || process.status === 'running'
    ? ptyIncarnation(session.activePtyProcessId)
    : null;
}

export function deriveTerminalSessionState(
  session: TerminalSessionRow,
): DerivedTerminalSessionState {
  const process = session.activePtyProcess;
  if (!session.activePtyProcessId) {
    return terminalState('starting', null, null, null);
  }
  if (!process) {
    return terminalState(
      'failed',
      'pty_process_missing',
      'pty_process_missing',
      'No active PTY process exists for this terminal session.',
    );
  }
  switch (process.status) {
    case 'starting':
    case 'running':
      return terminalState(process.status, null, null, null);
    case 'killed':
      return terminalState(
        'killed',
        process.statusReason === 'runtime_shutdown' ? 'runtime_shutdown' : 'shell_killed',
        null,
        null,
      );
    case 'exited':
      return terminalState('exited', 'shell_exited', null, exitDetail(process));
    case 'failed':
      if (process.statusReason === 'backend_launch_failed')
        return terminalState(
          'failed',
          'shell_launch_failed',
          'pty_process_launch_failed',
          exitDetail(process),
        );
      if (process.statusReason === 'backend_attach_failed')
        return terminalState(
          'failed',
          'process_attach_failed',
          'pty_process_attach_failed',
          exitDetail(process),
        );
      if (
        process.statusReason === 'backend_process_missing' ||
        process.statusReason === 'runtime_ephemeral_lost'
      )
        return terminalState(
          'failed',
          'pty_process_missing',
          'pty_process_missing',
          exitDetail(process),
        );
      return terminalState(
        'failed',
        'shell_exited',
        'pty_process_not_running',
        exitDetail(process),
      );
  }
}

function agentState(
  status: SessionStatus,
  statusReason: AgentSessionStatusReason | null,
  diagnosticCode: SessionDiagnosticCode | null,
  diagnosticDetail: string | null,
  recoveryAction: AgentSessionRecoveryAction,
): DerivedAgentSessionState {
  return { status, statusReason, diagnosticCode, diagnosticDetail, recoveryAction };
}

function terminalState(
  status: SessionStatus,
  statusReason: TerminalSessionStatusReason | null,
  diagnosticCode: SessionDiagnosticCode | null,
  diagnosticDetail: string | null,
): DerivedTerminalSessionState {
  return { status, statusReason, diagnosticCode, diagnosticDetail };
}
