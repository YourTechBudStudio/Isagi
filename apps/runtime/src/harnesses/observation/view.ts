/**
 * The session view (program design §8.2): incarnation states combined into what the pane, the row and workflows read.
 * Pure. Phase 03's `AgentObservations` caches it per session.
 */
import type { AttentionState } from '@isagi/shared/contracts';

import type {
  BlockedKind,
  Degraded,
  HarnessDescription,
  IdentityRead,
  Incarnation,
  NativeRef,
  TurnRef,
} from '../contract.js';
import type { MarkerRead } from '../ledger.js';
import { compareTimes, type IncarnationState, type IncarnationTurn } from './reduce.js';
import { decideResumePlan } from './resume.js';

export type ResumeHint =
  | { readonly _tag: 'resume' }
  | { readonly _tag: 'fresh' }
  | {
      readonly _tag: 'unknown';
      readonly code: 'harness_metadata_missing' | 'harness_metadata_invalid';
    };

export interface ObservedTurn {
  readonly ref: TurnRef;
  readonly incarnation: Incarnation;
  readonly startedAt: string;
  readonly end: IncarnationTurn['end'];
  readonly interrupted: boolean;
}

export interface AgentObservationView {
  readonly marker: MarkerRead;
  readonly live: boolean;
  /** False only on `minimalView` / `absentView` fallbacks (target missing, target read failed, or harness unavailable). */
  readonly observed: boolean;
  readonly attention: AttentionState;
  readonly activity: IncarnationState['activity'];
  readonly blockedKind: BlockedKind | null;
  readonly ready: boolean;
  readonly turns: readonly ObservedTurn[];
  readonly gaps: readonly string[];
  /** At least one turn has ended in the current native conversation. */
  readonly conversationHasTurn: boolean;
  readonly resumeHint: ResumeHint;
  readonly description: HarnessDescription;
  readonly unreadable: readonly string[];
  readonly degraded: readonly Degraded[];
}

export interface ViewIncarnation {
  readonly incarnation: Incarnation;
  readonly state: IncarnationState;
  readonly live: boolean;
}

export interface ViewInput {
  readonly agentSessionId: number;
  readonly marker: MarkerRead;
  readonly incarnations: readonly ViewIncarnation[];
  readonly identity: IdentityRead;
  readonly describe: (native: NativeRef | null) => HarnessDescription;
  readonly unreadable: readonly string[];
  readonly degraded: readonly Degraded[];
}

export function combineView(input: ViewInput): AgentObservationView {
  const live = input.incarnations.find((incarnation) => incarnation.live);
  const turns = sessionTurns(input.agentSessionId, input.incarnations);
  const since = input.identity.conversationSince;
  const conversationHasTurn = turns.some(
    (turn) => turn.end !== null && (since === null || compareTimes(turn.end.at, since) >= 0),
  );
  const liveAttention = live?.state.attention ?? 'idle';
  return {
    marker: input.marker,
    live: live !== undefined,
    observed: true,
    // The conversation rule promotes only a live incarnation's idle; with none live, attention is idle.
    attention:
      live !== undefined && liveAttention === 'idle' && conversationHasTurn
        ? 'waiting'
        : liveAttention,
    activity: live?.state.activity ?? 'idle',
    blockedKind: live?.state.blockedKind ?? null,
    ready: live ? live.state.readyAt !== null : false,
    turns,
    gaps: [...new Set(input.incarnations.flatMap((incarnation) => incarnation.state.gaps))].sort(
      compareTimes,
    ),
    conversationHasTurn,
    resumeHint: resumeHintOf(input.marker, input.identity),
    description: input.describe(input.identity.latest?.native ?? null),
    unreadable: input.unreadable,
    degraded: input.degraded,
  };
}

/** Every incarnation's turns in start order, numbered by a per-session `seq` that is stable across rebuilds. */
export function sessionTurns(
  agentSessionId: number,
  incarnations: readonly ViewIncarnation[],
): readonly ObservedTurn[] {
  return incarnations
    .flatMap(({ incarnation, state }) =>
      state.turns.map((turn, index) => ({ incarnation, turn, index })),
    )
    .sort(
      (left, right) =>
        compareTimes(left.turn.startedAt, right.turn.startedAt) ||
        left.incarnation.localeCompare(right.incarnation) ||
        left.index - right.index,
    )
    .map(({ incarnation, turn }, index) => ({
      ref: { agentSessionId, seq: index + 1 },
      incarnation,
      startedAt: turn.startedAt,
      end: turn.end,
      interrupted: turn.interrupted,
    }));
}

export function resumeHintOf(marker: MarkerRead, identity: IdentityRead): ResumeHint {
  const plan = decideResumePlan({ marker, identity });
  switch (plan._tag) {
    case 'Resume':
      return { _tag: 'resume' };
    case 'Fresh':
      return { _tag: 'fresh' };
    case 'Unknown':
      return { _tag: 'unknown', code: plan.code };
  }
}

/**
 * The string whose change publishes `agent_session_changed`: attention, activity, readiness, gaps, the conversation
 * rule, the hint, the description's ID, the degraded codes and the unreadable set.
 */
export function viewMarker(view: AgentObservationView): string {
  return JSON.stringify([
    view.marker.status,
    view.attention,
    view.activity,
    view.ready,
    view.gaps,
    view.conversationHasTurn,
    view.resumeHint,
    view.description.nativeSessionId,
    [...new Set(view.degraded.map((degraded) => `${degraded.code}:${degraded.source}`))].sort(),
    [...view.unreadable].sort(),
    view.live,
    view.blockedKind,
  ]);
}
