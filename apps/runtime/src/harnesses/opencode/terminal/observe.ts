/**
 * OpenCode's observer (program design §4.7). Live state comes from the root OSC 7501 summary; how each turn ended comes
 * from the plugin ledger. `pairTurnEnds` replaces each closing `idle` of an eligible span with that span's recorded
 * outcome, keeps a turn open through OpenCode's wake-ups while a background job started in it still runs (W-1, as in
 * Claude), and turns a missing outcome into an honest gap.
 */
import { Effect } from 'effect';

import type {
  Degraded,
  Incarnation,
  IncarnationObserver,
  IncarnationSources,
  Observation,
  ObservationResult,
  ObservedSession,
} from '../../contract.js';
import { hookLedger } from '../../hook-ledger.js';
import type { SessionFolder } from '../../ledger.js';
import { reportObservations } from '../../observation/program-status.js';
import { compareTimes } from '../../observation/reduce.js';
import { readOpenCodeLedger, type OpenCodeLedger } from '../ledger.js';
import { ignoreOpenCodeSessionRecord, openCodeReadiness } from './readiness.js';

/** How long after an idle its outcome may still be recorded. Writer lag is 1–3 ms and outcomes precede idles. */
export const openCodeOutcomeGraceMs = 1_000;
/** How long after a turn's last job ends a wake-up may still continue the turn. Wake-ups follow in 26–42 ms. */
export const openCodeJobReleaseGraceMs = 1_000;
export const openCodeLedgerSource = 'opencode plugin ledger';

const terminalJobStatuses: ReadonlySet<string> = new Set(['completed', 'error', 'cancelled']);

export function openCodeObserver(
  _session: ObservedSession,
  incarnation: Incarnation,
  folder: SessionFolder,
): IncarnationObserver {
  const ledger = hookLedger(folder);
  return {
    poll: ledger.poll.pipe(
      Effect.map((result) => ({
        changed: result.changed,
        unreadable: result.unreadable,
        observe: (sources: IncarnationSources): ObservationResult => {
          const readiness = openCodeReadiness(sources.programStatus, sources.capture);
          const readyAt = readiness.readyAt === null ? null : Date.parse(readiness.readyAt);
          const base = reportObservations(sources.programStatus, {
            readiness,
            ignore: ignoreOpenCodeSessionRecord,
            classifyWorking: (_report, line) =>
              readyAt !== null && Date.parse(line.receivedAt) > readyAt ? 'eligible' : 'ineligible',
          });
          const paired = pairTurnEnds({
            base: base.observations,
            ledger: incarnationLedger(readOpenCodeLedger(ledger.records()), incarnation),
            now: observationNow(sources),
          });
          const recheckAt = earliest(readiness.recheckAt, paired.recheckAt);
          return {
            observations: paired.observations,
            degraded: [...base.degraded, ...paired.degraded],
            ...(recheckAt === undefined ? {} : { recheckAt }),
          };
        },
      })),
    ),
  };
}

/** The ledger as one incarnation's pairing sees it: children from every record, facts from this incarnation only. */
export function incarnationLedger(all: OpenCodeLedger, incarnation: Incarnation): OpenCodeLedger {
  const own = <T extends { readonly incarnation: Incarnation | null }>(facts: readonly T[]) =>
    facts.filter((fact) => fact.incarnation === incarnation);
  return {
    children: all.children,
    executionStarts: own(all.executionStarts),
    outcomes: own(all.outcomes),
    jobUpdates: own(all.jobUpdates),
  };
}

/**
 * The time graces are judged at: the capture read's runtime time; `Infinity` once the incarnation has ended (no record
 * that matters can still come); null when live with no capture read yet.
 */
export function observationNow(sources: IncarnationSources): number | null {
  if (!sources.live) return Number.POSITIVE_INFINITY;
  return sources.capture.capturedAt === null ? null : Date.parse(sources.capture.capturedAt);
}

type Outcome = OpenCodeLedger['outcomes'][number];

/**
 * Walks `base` (reportObservations output, in emission order) once, copying every observation except the closing
 * `idle` of an eligible span, which becomes that span's outcome at the idle's own time `I` (§4.7):
 *
 * - `succeeded` → `done`, `failed` → `error`, unless a job that went `running` in this turn still runs at the cut:
 *   then nothing is emitted and the next span (a wake-up, or a prompt typed into the pane) continues the turn; with no
 *   next span the end is released `openCodeJobReleaseGraceMs` after the last held job ended.
 * - `interrupted` → `Interrupted` then `idle` (never held; the `idle` lets admission read the agent as free).
 * - none within `openCodeOutcomeGraceMs` → `Gap` + `idle` with a degradation; before that, nothing and a recheck.
 *
 * A turn is a run of eligible spans joined by held idles. It ends at an emitted end, at a base `Gap`, or at an idle
 * whose outcome is decided later, at its own `I`. While an idle's outcome is still pending, nothing after it is emitted
 * (only `Ready`): the reducer would otherwise fold a later span's end into the turn still open before that idle, an end
 * that the decision (a `Gap` at that idle) would then withdraw. The wait is at most `openCodeOutcomeGraceMs`, and the
 * agent reads busy throughout it.
 */
export function pairTurnEnds(input: {
  readonly base: readonly Observation[];
  readonly ledger: OpenCodeLedger;
  /** Milliseconds; `Infinity` when not live; null when live with no capture read. */
  readonly now: number | null;
}): {
  readonly observations: readonly Observation[];
  readonly degraded: readonly Degraded[];
  readonly recheckAt?: string;
} {
  const { base, ledger, now } = input;
  const observations: Observation[] = [];
  const degraded: Degraded[] = [];
  let recheck: number | null = null;
  const recheckAt = (at: number) => {
    recheck = recheck === null ? at : Math.min(recheck, at);
  };
  const elapsed = (at: number) => now !== null && now >= at;

  let span: { readonly opened: number; readonly eligible: boolean } | null = null;
  /** The open turn's first `working`, while a held idle lets the next span continue it. */
  let turnOpened: number | null = null;
  /** An eligible idle's outcome is still pending: everything after it waits for that decision. */
  let pending = false;

  for (let index = 0; index < base.length; index += 1) {
    const observation = base[index] as Observation;
    if (pending && observation._tag !== 'Ready') continue;
    switch (observation._tag) {
      case 'Gap':
        span = null;
        turnOpened = null;
        observations.push(observation);
        continue;
      case 'Activity':
        break;
      default:
        observations.push(observation);
        continue;
    }
    const at = Date.parse(observation.at);
    if (observation.state === 'working') {
      if (span === null) {
        const eligible = turnOpened !== null || observation.turnStart === 'eligible';
        span = { opened: at, eligible };
        if (eligible) turnOpened ??= at;
      }
      observations.push(observation);
      continue;
    }
    if (observation.state !== 'idle') {
      // OpenCode reports no `done` or `error`; were one to come, it ends the span and turn as the reducer reads it.
      span = null;
      turnOpened = null;
      observations.push(observation);
      continue;
    }
    if (span === null) {
      // An idle with no span: copied, except inside a held turn, where the reducer would read it as an interrupt.
      if (turnOpened === null) observations.push(observation);
      continue;
    }
    const closing = span;
    span = null;
    if (!closing.eligible) {
      observations.push(observation);
      continue;
    }
    const turnStart: number = turnOpened ?? closing.opened;
    turnOpened = null;
    const nextWorking = nextWorkingAt(base, index + 1);
    const outcome = spanOutcome(ledger.outcomes, closing.opened, at, nextWorking);
    if (outcome === null) {
      if (elapsed(at + openCodeOutcomeGraceMs)) {
        observations.push(
          { _tag: 'Gap', at: observation.at, lost: 0 },
          { _tag: 'Activity', at: observation.at, state: 'idle' },
        );
        degraded.push({
          code: 'native_source_unreadable',
          source: openCodeLedgerSource,
          detail: `no OpenCode execution outcome was recorded for the turn that went idle at ${observation.at}`,
        });
      } else {
        recheckAt(at + openCodeOutcomeGraceMs);
        pending = true;
      }
      continue;
    }
    if (outcome.kind === 'interrupted') {
      observations.push(
        { _tag: 'Interrupted', at: observation.at },
        { _tag: 'Activity', at: observation.at, state: 'idle' },
      );
      continue;
    }
    const end: Observation = {
      _tag: 'Activity',
      at: observation.at,
      state: outcome.kind === 'succeeded' ? 'done' : 'error',
    };
    const held = heldJobs(ledger.jobUpdates, turnStart, Math.max(at, Date.parse(outcome.at)));
    if (held.length === 0) {
      observations.push(end);
      continue;
    }
    if (nextWorking !== null) {
      turnOpened = turnStart;
      continue;
    }
    const lastEnd = lastHeldJobEnd(ledger.jobUpdates, held);
    if (lastEnd === null) {
      // A held job is still running: the turn stays open until a record ends it or the incarnation ends.
      turnOpened = turnStart;
      continue;
    }
    if (elapsed(lastEnd + openCodeJobReleaseGraceMs)) {
      observations.push(end);
    } else {
      turnOpened = turnStart;
      recheckAt(lastEnd + openCodeJobReleaseGraceMs);
    }
  }

  const finalRecheck = recheck as number | null;
  return {
    observations,
    degraded,
    ...(finalRecheck === null ? {} : { recheckAt: new Date(finalRecheck).toISOString() }),
  };
}

function nextWorkingAt(base: readonly Observation[], from: number): number | null {
  for (let index = from; index < base.length; index += 1) {
    const observation = base[index] as Observation;
    if (observation._tag === 'Activity' && observation.state === 'working') {
      return Date.parse(observation.at);
    }
  }
  return null;
}

/**
 * The outcome that belongs to the span `(opened, idle]`: the last recorded inside it, else the first recorded within
 * the grace after the idle and before the next span opens. Placement is the only attribution; a record outside every
 * span's tiers serves none.
 */
function spanOutcome(
  outcomes: readonly Outcome[],
  opened: number,
  idle: number,
  nextWorking: number | null,
): Outcome | null {
  const inside = outcomes.filter((outcome) => {
    const at = Date.parse(outcome.at);
    return at > opened && at <= idle;
  });
  const last = inside.at(-1);
  if (last !== undefined) return last;
  const limit = Math.min(idle + openCodeOutcomeGraceMs, nextWorking ?? Number.POSITIVE_INFINITY);
  return (
    outcomes.find((outcome) => {
      const at = Date.parse(outcome.at);
      return at > idle && at < limit;
    }) ?? null
  );
}

/** Jobs that first went `running` inside this turn (`(turnStart, cut]`) and whose latest update by `cut` is `running`. */
function heldJobs(
  updates: OpenCodeLedger['jobUpdates'],
  turnStart: number,
  cut: number,
): readonly { readonly jobId: string; readonly cut: number }[] {
  const firstRunning = new Map<string, number>();
  const latestStatus = new Map<string, string>();
  for (const update of updates) {
    const at = Date.parse(update.at);
    if (at > cut) continue;
    if (update.status === 'running' && !firstRunning.has(update.jobId)) {
      firstRunning.set(update.jobId, at);
    }
    latestStatus.set(update.jobId, update.status);
  }
  return [...firstRunning]
    .filter(([jobId, at]) => at > turnStart && latestStatus.get(jobId) === 'running')
    .map(([jobId]) => ({ jobId, cut }));
}

/** When the last held job ended, or null while one has no terminal update after the cut. */
function lastHeldJobEnd(
  updates: OpenCodeLedger['jobUpdates'],
  held: readonly { readonly jobId: string; readonly cut: number }[],
): number | null {
  let last = Number.NEGATIVE_INFINITY;
  for (const job of held) {
    const ended = updates.find(
      (update) =>
        update.jobId === job.jobId &&
        Date.parse(update.at) > job.cut &&
        terminalJobStatuses.has(update.status),
    );
    if (ended === undefined) return null;
    last = Math.max(last, Date.parse(ended.at));
  }
  return last;
}

function earliest(...times: readonly (string | undefined)[]): string | undefined {
  return times
    .filter((time): time is string => time !== undefined)
    .toSorted(compareTimes)
    .at(0);
}
