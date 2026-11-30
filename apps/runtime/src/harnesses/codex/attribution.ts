import type { Incarnation } from '../incarnation.js';
import type { CodexRolloutLifecycleRecord, CodexRolloutRecord } from './interrupts.js';

/** One `SessionStart` hook record of a Codex thread: the execution that started or resumed it. */
export interface SessionStartBoundary {
  readonly incarnation: Incarnation | null;
  readonly recordedAt: string;
}

/**
 * Attributes one Codex thread's rollout records to the execution that wrote them.
 *
 * Rollout files carry no Isagi marker, so a record's execution is inferred from its own timestamp: it belongs to the
 * execution of the latest `SessionStart` at or before it. A record before every `SessionStart`, or without a
 * timestamp, is unattributed (`null`): unknown provenance, never current. All times come from one machine clock.
 */
export function attributeCodexRecords(input: {
  readonly records: ReadonlyArray<CodexRolloutRecord>;
  readonly sessionStarts: ReadonlyArray<SessionStartBoundary>;
}): ReadonlyArray<CodexRolloutLifecycleRecord> {
  const boundaries = input.sessionStarts
    .map((boundary) => ({ incarnation: boundary.incarnation, at: Date.parse(boundary.recordedAt) }))
    .filter((boundary) => !Number.isNaN(boundary.at));

  const attribute = (recordedAt: string): Incarnation | null => {
    const at = Date.parse(recordedAt);
    if (Number.isNaN(at)) return null;
    let latest: { readonly incarnation: Incarnation | null; readonly at: number } | null = null;
    for (const boundary of boundaries) {
      if (boundary.at <= at && (latest === null || boundary.at >= latest.at)) latest = boundary;
    }
    return latest?.incarnation ?? null;
  };

  return input.records.map((record) => ({ ...record, incarnation: attribute(record.recordedAt) }));
}
