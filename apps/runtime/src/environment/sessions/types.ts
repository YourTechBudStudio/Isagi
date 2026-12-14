import type { AgentHarness, HarnessInterface } from '@isagi/shared/contracts';

import type { ResumeHint } from '../../harnesses/index.js';
// Read-side composition only: a session row carries the process the runtime
// joined onto it. The PTY domain owns the row itself (ADR 0005/0008).
import type { PtyProcessRow } from '../../pty-processes/index.js';

/**
 * Deliberately NOT `PaneSessionKind`. This is the inventory of pane-bound
 * sessions that own a PTY incarnation the runtime relaunches and collects, and
 * an editor context is not one of them: its incarnation is recreated on demand,
 * not eagerly at boot. Widening this literal would silently enroll editors in
 * session restore and session GC. That exclusion is story #8's to revisit.
 */
export interface PaneSessionBinding {
  readonly paneId: number;
  readonly sessionKind: 'agent_session' | 'terminal_session';
  readonly sessionId: number;
  readonly activePtyProcessId: number | null;
}

export type ActiveExecutionRef =
  | {
      readonly kind: 'pty';
      readonly ptyProcessId: number;
      readonly incarnation: `pty:${number}`;
    }
  | {
      readonly kind: 'sdk';
      readonly executionId: string;
      readonly incarnation: `sdk:${string}`;
    };

export interface AgentSessionRow {
  readonly id: number;
  readonly worktreeId: number;
  readonly harness: AgentHarness;
  readonly cwd: string;
  readonly interfaceMode: HarnessInterface;
  /** The session's `harness.json`: present and decodable, or why not. */
  readonly marker: {
    readonly status: 'valid' | 'missing' | 'invalid';
    readonly diagnostic: string | null;
  };
  /** How a relaunch would continue, from observation's cached identity (the launch itself asks fresh). */
  readonly resumeHint: ResumeHint;
  /** A diagnostic copy of the native session ID; nothing decides behaviour from it (A §9.4). */
  readonly nativeSessionIdForDiagnostics: string | null;
  readonly activePtyProcessId: number | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastSeenAt: string | null;
  readonly activePtyProcess: PtyProcessRow | null;
}

export type StopUnlessPlacedOutcome =
  | { readonly kind: 'placed'; readonly surfaceId: number; readonly paneId: number }
  | { readonly kind: 'stopped' }
  | { readonly kind: 'stop_failed'; readonly cause: unknown };

export interface TerminalSessionRow {
  readonly id: number;
  readonly worktreeId: number;
  readonly cwd: string;
  readonly shellCommand: string;
  readonly shellArgs: readonly string[];
  readonly shellArgsJson: string;
  readonly activePtyProcessId: number | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly activePtyProcess: PtyProcessRow | null;
}
