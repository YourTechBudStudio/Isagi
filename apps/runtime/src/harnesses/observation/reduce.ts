/**
 * The shared reducer (A §5.2 as amended by program design §20.4): one incarnation's observations, folded in `at`
 * order, into live state and turns. No harness branches; it does not import the roster.
 */
import type { AttentionState } from '@isagi/shared/contracts';

import type { BlockedKind, Observation } from '../contract.js';

export interface IncarnationTurn {
  readonly startedAt: string;
  readonly end:
    | { readonly at: string; readonly outcome: 'ended' }
    | {
        readonly at: string;
        readonly outcome: 'failed';
        readonly reason: 'harness_error' | 'new_start_supersedes' | 'session_died';
      }
    | { readonly at: string; readonly outcome: 'ambiguous' }
    | null;
  readonly interrupted: boolean;
}

export interface IncarnationState {
  readonly activity: 'idle' | 'working' | 'blocked' | 'interrupted' | 'error' | 'unknown';
  readonly attention: AttentionState;
  /** Non-null iff `activity === 'blocked'`. Held `null` during `holdInterrupted()`. */
  readonly blockedKind: BlockedKind | null;
  readonly turns: readonly IncarnationTurn[];
  /** `at` of every `Gap`. */
  readonly gaps: readonly string[];
  /** False from a `Gap` until an observed boundary (`idle`, `done` or `error` with no open turn). */
  readonly synced: boolean;
  /** `at` of the first `Ready`; latched. */
  readonly readyAt: string | null;
}

interface MutableTurn {
  startedAt: string;
  end: IncarnationTurn['end'];
  interrupted: boolean;
}

/** Orders by time, keeping emission order for equal times (a stable sort). */
export function byAt(left: { readonly at: string }, right: { readonly at: string }): number {
  return compareTimes(left.at, right.at);
}

export function compareTimes(left: string, right: string): number {
  const a = Date.parse(left);
  const b = Date.parse(right);
  if (Number.isNaN(a) || Number.isNaN(b)) return left.localeCompare(right);
  return a - b;
}

export function reduceIncarnation(
  observations: readonly Observation[],
  live: boolean,
): IncarnationState {
  let activity: IncarnationState['activity'] = 'idle';
  let attention: AttentionState = 'idle';
  let blockedKind: BlockedKind | null = null;
  let synced = true;
  let readyAt: string | null = null;
  const turns: MutableTurn[] = [];
  const gaps: string[] = [];
  let open: MutableTurn | null = null;

  const startTurn = (at: string) => {
    open = { startedAt: at, end: null, interrupted: false };
    turns.push(open);
  };
  const endOpen = (end: NonNullable<IncarnationTurn['end']>) => {
    if (open) open.end = end;
    open = null;
  };
  /** A terminal report (`idle`, `done`, `error`) or a block during an interrupted turn changes nothing. */
  const holdInterrupted = () => {
    activity = 'interrupted';
    attention = 'waiting';
    blockedKind = null;
  };

  for (const observation of observations.toSorted(byAt)) {
    const current = open as MutableTurn | null;
    switch (observation._tag) {
      case 'Activity': {
        const { at } = observation;
        switch (observation.state) {
          case 'working':
            activity = 'working';
            attention = 'working';
            blockedKind = null;
            if (observation.turnStart === 'ineligible') break;
            if (current === null) {
              if (synced) startTurn(at);
            } else if (current.interrupted) {
              endOpen({ at, outcome: 'failed', reason: 'new_start_supersedes' });
              startTurn(at);
            }
            break;
          case 'idle':
            if (current === null) {
              activity = 'idle';
              attention = 'idle';
              blockedKind = null;
              synced = true;
            } else {
              current.interrupted = true;
              holdInterrupted();
            }
            break;
          case 'done':
            if (current === null) {
              activity = 'idle';
              attention = 'idle';
              blockedKind = null;
              synced = true;
            } else if (current.interrupted) {
              holdInterrupted();
            } else {
              endOpen({ at, outcome: 'ended' });
              activity = 'idle';
              attention = 'idle';
              blockedKind = null;
            }
            break;
          case 'error':
            if (current === null) {
              activity = 'error';
              attention = 'error';
              blockedKind = null;
              synced = true;
            } else if (current.interrupted) {
              holdInterrupted();
            } else {
              endOpen({ at, outcome: 'failed', reason: 'harness_error' });
              activity = 'error';
              attention = 'error';
              blockedKind = null;
            }
            break;
        }
        break;
      }
      case 'Blocked':
        if (current?.interrupted) holdInterrupted();
        else {
          activity = 'blocked';
          attention = 'waiting';
          blockedKind = observation.kind;
        }
        break;
      case 'Interrupted':
        if (current !== null) current.interrupted = true;
        holdInterrupted();
        break;
      case 'Gap':
        if (current !== null) endOpen({ at: observation.at, outcome: 'ambiguous' });
        gaps.push(observation.at);
        synced = false;
        activity = 'unknown';
        attention = 'error';
        blockedKind = null;
        break;
      case 'Ready':
        readyAt ??= observation.at;
        break;
    }
  }

  const stillOpen = open as MutableTurn | null;
  if (!live && stillOpen !== null) {
    endOpen({ at: stillOpen.startedAt, outcome: 'failed', reason: 'session_died' });
  }

  return {
    activity,
    attention,
    blockedKind,
    turns: turns.map((turn) => ({ ...turn })),
    gaps,
    synced,
    readyAt,
  };
}
