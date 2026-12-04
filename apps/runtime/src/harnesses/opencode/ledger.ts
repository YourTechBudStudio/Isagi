/**
 * The one interpreter of OpenCode ledger payloads (program design §3.3.2, §4.6), used by identity and the observer.
 * Pure. Records are the plugin's raw bus events; a record without the fields a fact needs contributes nothing, so 1.x
 * records (other payloads) are ignored.
 */
import { ledgerIncarnation, type Incarnation } from '../incarnation.js';
import type { AgentSessionHarnessJsonlRecord } from '../ledger.js';

export type LedgerFact<T> = T & { readonly at: string; readonly incarnation: Incarnation | null };

export type OpenCodeOutcomeKind = 'succeeded' | 'failed' | 'interrupted';

export interface OpenCodeLedger {
  /** Child sessions (subagents): never identity, never a turn's outcome. */
  readonly children: ReadonlySet<string>;
  readonly executionStarts: readonly LedgerFact<{ readonly sessionId: string }>[];
  readonly outcomes: readonly LedgerFact<{
    readonly sessionId: string;
    readonly kind: OpenCodeOutcomeKind;
  }>[];
  readonly jobUpdates: readonly LedgerFact<{
    readonly sessionId: string;
    readonly jobId: string;
    readonly status: string;
  }>[];
}

const outcomeKinds: Readonly<Record<string, OpenCodeOutcomeKind>> = {
  'session.execution.succeeded': 'succeeded',
  'session.execution.failed': 'failed',
  'session.execution.interrupted': 'interrupted',
};

/**
 * Children from every record; the three lists keep only root-filed facts, in the given order (the hook ledger's
 * `recordedAt`, then file order).
 */
export function readOpenCodeLedger(
  records: readonly AgentSessionHarnessJsonlRecord[],
): OpenCodeLedger {
  const own = records.filter((record) => record.harness === 'opencode');
  const children = new Set<string>();
  for (const record of own) {
    if (record.nativeEvent !== 'session.created') continue;
    if (nonEmptyString(eventData(record.event)?.['parentID']))
      children.add(record.harnessSessionId);
  }
  const executionStarts: OpenCodeLedger['executionStarts'][number][] = [];
  const outcomes: OpenCodeLedger['outcomes'][number][] = [];
  const jobUpdates: OpenCodeLedger['jobUpdates'][number][] = [];
  for (const record of own) {
    if (children.has(record.harnessSessionId)) continue;
    const data = eventData(record.event);
    if (data === null) continue;
    const fact = { at: record.recordedAt, incarnation: ledgerIncarnation(record) };
    const kind = outcomeKinds[record.nativeEvent];
    if (record.nativeEvent === 'session.execution.started' || kind !== undefined) {
      const sessionId = data['sessionID'];
      if (!nonEmptyString(sessionId)) continue;
      if (kind === undefined) executionStarts.push({ ...fact, sessionId });
      else outcomes.push({ ...fact, sessionId, kind });
    } else if (record.nativeEvent === 'experimental.job.updated') {
      const info = objectOrNull(data['info']);
      const jobId = info?.['id'];
      const status = info?.['status'];
      if (!nonEmptyString(jobId) || !nonEmptyString(status)) continue;
      jobUpdates.push({ ...fact, sessionId: record.harnessSessionId, jobId, status });
    }
  }
  return { children, executionStarts, outcomes, jobUpdates };
}

function eventData(event: unknown) {
  return objectOrNull(objectOrNull(event)?.['data']);
}

function objectOrNull(value: unknown): Readonly<Record<string, unknown>> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}
