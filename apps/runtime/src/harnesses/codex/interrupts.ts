/**
 * Codex rollout lifecycle records and the pre-readiness interrupt (program design §9.3, A §5.4). Codex records no turn
 * before `Ready`, so its only pre-readiness native use is a sticky `Interrupted` from an attributed `turn_aborted`;
 * it opens and closes no turn.
 */
import type { Incarnation, Observation, RecordedReport } from '../contract.js';
import { attributeCodexRecords, type SessionStartBoundary } from './attribution.js';
import type { CodexRolloutEntry } from './native-artifacts.js';

/** A native rollout entry as an observer stores it. Codex writes no Isagi marker into it. */
export interface CodexRolloutRecord {
  readonly seq: number;
  readonly recordedAt: string;
  readonly entry: CodexRolloutEntry;
}

/** A rollout record attributed to an execution (`attributeCodexRecords`). */
export interface CodexRolloutLifecycleRecord extends CodexRolloutRecord {
  readonly incarnation: Incarnation | null;
}

export type CodexLifecycleType = 'task_started' | 'task_complete' | 'turn_aborted';

/** An `event_msg` record's payload, or null. */
export function eventMessage(entry: CodexRolloutEntry): Record<string, unknown> | null {
  if (entry.type !== 'event_msg') return null;
  const payload = entry.payload;
  return payload && typeof payload === 'object' && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : null;
}

/** The lifecycle type of a rollout record, or null for every other record. */
export function lifecycleType(entry: CodexRolloutEntry): CodexLifecycleType | null {
  const type = eventMessage(entry)?.type;
  return type === 'task_started' || type === 'task_complete' || type === 'turn_aborted'
    ? type
    : null;
}

/**
 * `Interrupted` observations for a Codex incarnation with no tracked turn whose latest attributed lifecycle record is
 * a `turn_aborted`. Placed at the incarnation's last program-status line at or before the abort and re-emitted at
 * every later line, so the sticky interrupt survives the reports that follow it. Attribution uses `SessionStart`
 * boundaries only (`intervals: []`). No program-status line, no observation.
 */
export function codexPreReadyInterrupt(input: {
  readonly rollout: readonly CodexRolloutRecord[];
  readonly sessionStarts: readonly SessionStartBoundary[];
  readonly incarnation: Incarnation;
  readonly lines: readonly RecordedReport[];
  readonly trackedTurn: boolean;
}): readonly Observation[] {
  if (input.trackedTurn || input.lines.length === 0) return [];
  const attributed = attributeCodexRecords({
    records: input.rollout,
    sessionStarts: input.sessionStarts,
    intervals: [],
  }).filter(
    (record) => record.incarnation === input.incarnation && lifecycleType(record.entry) !== null,
  );
  const latest = attributed
    .toSorted((left, right) => Date.parse(left.recordedAt) - Date.parse(right.recordedAt))
    .at(-1);
  if (!latest || lifecycleType(latest.entry) !== 'turn_aborted') return [];
  const abortedAt = Date.parse(latest.recordedAt);
  const lastBefore = input.lines.findLastIndex((line) => Date.parse(line.receivedAt) <= abortedAt);
  return input.lines
    .slice(Math.max(lastBefore, 0))
    .map((line) => ({ _tag: 'Interrupted', at: line.receivedAt }));
}
