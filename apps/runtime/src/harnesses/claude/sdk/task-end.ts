/** When a Claude background task ended, from what Claude says about it, for live frames and stored rows alike. Pure. */
import { cutOffWork, endWork, type JobStretches } from '../../drivers/sdk/index.js';
import { isRecord, type UnknownRecord } from './blocks.js';

export interface ClaudeTaskEnd {
  /** The end Claude recorded (`task_updated`). */
  readonly endTime?: number | null | undefined;
  /** How long Claude says the task ran. */
  readonly durationMs: number | null;
  /** When the end was reported, which can be long after it. */
  readonly heardAt: number | null;
  /** The last sign that the task was still working. */
  readonly lastSeenAt?: number | null | undefined;
}

/**
 * Ends the newest stretch: at Claude's recorded end, else its start plus the reported duration, else when the report
 * came. Never later than the report, nor before the stretch's last sign of work.
 */
export function endClaudeTask(stretches: JobStretches, end: ClaudeTaskEnd): JobStretches {
  const startedAt = stretches.at(-1)?.startedAt ?? null;
  // An end before the start is about an earlier stretch.
  const recorded =
    end.endTime != null && (startedAt === null || end.endTime >= startedAt) ? end.endTime : null;
  const reported =
    recorded ??
    (startedAt !== null && end.durationMs !== null ? startedAt + end.durationMs : end.heardAt);
  if (reported === null) return endWork(stretches, null);
  return endWork(
    stretches,
    Math.max(Math.min(reported, end.heardAt ?? reported), end.lastSeenAt ?? reported),
  );
}

const finite = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

/**
 * Ends the newest stretch from a live `task_notification`. After a worker restart Claude only finds the task gone, so
 * when it ended is unknown.
 */
export function endNotifiedClaudeTask(
  stretches: JobStretches,
  frame: UnknownRecord,
  known: Pick<ClaudeTaskEnd, 'endTime' | 'lastSeenAt'> & { readonly heardAt: number },
): JobStretches {
  if (frame['reason'] === 'worker_restart') return cutOffWork(stretches, known.lastSeenAt ?? null);
  const usage = isRecord(frame['usage']) ? frame['usage'] : {};
  return endClaudeTask(stretches, { ...known, durationMs: finite(usage['duration_ms']) });
}

/** What a `task_updated` frame says about the task's end: its time, `null` when it is running again. */
export function updatedClaudeTaskEnd(frame: UnknownRecord): number | null | undefined {
  const patch = isRecord(frame['patch']) ? frame['patch'] : {};
  return finite(patch['end_time']) ?? (patch['status'] === 'running' ? null : undefined);
}
