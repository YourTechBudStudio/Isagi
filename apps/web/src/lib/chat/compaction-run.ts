/**
 * The compaction the pane is living through, folded from runtime events so that ones arriving
 * between two renders are never missed. The peek draws it; the transcript's seam is the record.
 *
 * `running` ends only on `CompactionState false`, an outcome, `Settled`, a fault or a new snapshot:
 * an unrelated entry does not mean the compaction stopped. `awaiting` is the gap between the harness
 * saying it stopped and the entry or notice that says how; anything else moving on ends it. A
 * `finished` run outlives `Settled`, which normally follows straight after, so the result is seen.
 */
import type {
  CompactionTriggerWire,
  ContextSizeWire,
  LiveSdkEventWire,
  LiveSdkSnapshotWire,
  SessionContextUsageWire,
} from '@isagi/shared/contracts';

interface CompactionRunFacts {
  readonly startedAt: number;
  /** `manual` when Isagi asked for it; `null` when nothing proves who did. */
  readonly trigger: CompactionTriggerWire | null;
  readonly instructions: string | null;
  /** The context as it was when the run began, so later readings can't move the starting tray. */
  readonly before: ContextSizeWire | null;
}

export type CompactionRun =
  | (CompactionRunFacts & { readonly phase: 'running' | 'awaiting' })
  | (CompactionRunFacts & { readonly phase: 'finished'; readonly entryId: string });

const compactionNoticeCodes = [
  'compaction_interrupted',
  'compaction_failed',
  'compaction_nothing_to_compact',
] as const;

export type CompactionNoticeCode = (typeof compactionNoticeCodes)[number];

export const isCompactionNotice = (code: string): code is CompactionNoticeCode =>
  (compactionNoticeCodes as readonly string[]).includes(code);

function sizeOf(context: SessionContextUsageWire | null): ContextSizeWire | null {
  if (context === null || context.usedTokens === null) return null;
  return {
    tokens: context.usedTokens,
    estimated: context.estimated,
    groups: context.groups?.items ?? null,
  };
}

function startRun(
  current: CompactionRun | null,
  startedAt: number,
  trigger: CompactionTriggerWire | null,
  instructions: string | null,
  context: SessionContextUsageWire | null,
): CompactionRun {
  // Some harnesses say it twice; the runtime keeps one start time per run.
  if (current !== null && current.phase !== 'finished' && current.startedAt === startedAt) {
    return {
      ...current,
      phase: 'running',
      trigger: current.trigger ?? trigger,
      instructions: current.instructions ?? instructions,
    };
  }
  return { phase: 'running', startedAt, trigger, instructions, before: sizeOf(context) };
}

export function foldCompactionRun(
  run: CompactionRun | null,
  event: LiveSdkEventWire,
  context: SessionContextUsageWire | null,
): CompactionRun | null {
  switch (event._tag) {
    case 'CompactionState':
      if (event.compacting) {
        const unfinished = run !== null && run.phase !== 'finished' ? run.startedAt : null;
        return startRun(
          run,
          event.startedAt ?? unfinished ?? Date.now(),
          event.trigger ?? null,
          event.instructions ?? null,
          context,
        );
      }
      return run?.phase === 'running' ? { ...run, phase: 'awaiting' } : run;
    case 'Entry':
      if (event.entry.parentToolUseId !== null || run === null) return run;
      if (event.entry._tag === 'compaction') {
        if (run.phase === 'finished') return null;
        return { ...run, phase: 'finished', entryId: event.entry.id };
      }
      return run.phase === 'awaiting' ? null : run;
    case 'TextDelta':
    case 'ToolCallDelta':
      // The turn is already writing again, long before the finished entry says so.
      return run?.phase === 'awaiting' && event.parentToolUseId === null ? null : run;
    case 'Notice':
      return isCompactionNotice(event.code) ? null : run;
    case 'Settled':
      return run?.phase === 'finished' ? run : null;
    case 'SessionFaulted':
      return null;
    default:
      return run;
  }
}

/** A reconnect picks up a running compaction; a finished one is already in the snapshot's history. */
export function restoredCompactionRun(
  current: CompactionRun | null,
  snapshot: LiveSdkSnapshotWire,
): CompactionRun | null {
  const startedAt = snapshot.compactingStartedAt ?? null;
  if (startedAt === null) return null;
  return startRun(
    current,
    startedAt,
    snapshot.compactingTrigger ?? null,
    snapshot.compactingInstructions ?? null,
    snapshot.context,
  );
}
