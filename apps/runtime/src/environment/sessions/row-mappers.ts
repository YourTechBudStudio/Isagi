import { type InferSelectModel } from 'drizzle-orm';
import { Effect } from 'effect';

import type { AgentObservations, MarkerRead } from '../../harnesses/index.js';
import { ptyProcessRow } from '../../pty-processes/index.js';
import { ptyProcesses } from '../../pty-processes/tables.js';
import { agentSessions, terminalSessions } from '../tables.js';
import type { AgentSessionRow, TerminalSessionRow } from './types.js';

type PtyProcessRecord = InferSelectModel<typeof ptyProcesses>;
type AgentSessionRecord = InferSelectModel<typeof agentSessions>;
type TerminalSessionRecord = InferSelectModel<typeof terminalSessions>;

/**
 * Joins a session row with its observation view (marker, resume hint, diagnostic native ID) and active process. The
 * view builds a missing entry from disk first, so a just-created session maps correctly. Runs once per row read:
 * untraced.
 */
export const agentSessionRow = Effect.fnUntraced(function* (
  view: AgentObservations['Service']['view'],
  row: AgentSessionRecord,
  process: PtyProcessRecord | null,
): Effect.fn.Return<AgentSessionRow> {
  const observed = yield* view(row.id);
  return {
    marker: markerFields(observed.marker),
    resumeHint: observed.resumeHint,
    nativeSessionIdForDiagnostics: observed.description.nativeSessionId,
    id: row.id,
    worktreeId: row.worktreeId,
    harness: row.harness,
    cwd: row.cwd,
    interfaceMode: row.interfaceMode,
    activePtyProcessId: row.activePtyProcessId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    lastSeenAt: row.lastSeenAt,
    activePtyProcess: process ? ptyProcessRow(process) : null,
  };
});

function markerFields(marker: MarkerRead): AgentSessionRow['marker'] {
  switch (marker.status) {
    case 'valid':
      return { status: 'valid', diagnostic: null };
    case 'missing':
      return { status: 'missing', diagnostic: `Harness metadata file is missing: ${marker.path}` };
    case 'invalid':
      return { status: 'invalid', diagnostic: marker.diagnostic };
  }
}

export function terminalSessionRow(
  row: TerminalSessionRecord,
  process: PtyProcessRecord | null,
): TerminalSessionRow {
  return {
    id: row.id,
    worktreeId: row.worktreeId,
    cwd: row.cwd,
    shellCommand: row.shellCommand,
    shellArgs: decodeArgs(row.shellArgsJson),
    shellArgsJson: row.shellArgsJson,
    activePtyProcessId: row.activePtyProcessId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    activePtyProcess: process ? ptyProcessRow(process) : null,
  };
}

function decodeArgs(json: string) {
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed)
      ? parsed.filter((value): value is string => typeof value === 'string')
      : [];
  } catch {
    return [];
  }
}
