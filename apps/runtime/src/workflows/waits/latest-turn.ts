import type { TurnRef } from '../../harnesses/index.js';
import type { AgentTurnHistory } from '../engine/runtime.js';
import type { AgentTurnEvent, AgentTurnTarget } from '../types.js';

/**
 * The latest-turn rule (ADR 0009, A §12.1): which agent turn answers an agent-turn wait.
 *
 * ```text
 * turns that started at or after sentAt → take the LATEST
 *   open, ambiguous, or followed by lost status → keep waiting
 *   ended → deliver "ended";  failed → deliver "failed" or "interrupted/session_died"
 * ```
 *
 * One rule for waiting, Resume and Retry. A newer turn always wins, so a turn the person started by hand after a
 * failure is what a Retry picks up. `sentAt` and every turn time are the runtime's own clock (capture receipt
 * times), so the `>=` comparison has no clock skew.
 *
 * Strict gap rule (user decision): when observation lost part of the agent's status at or after the latest turn's
 * start, the wait keeps waiting until a turn it can trust answers.
 *
 * Pure: it classifies observation's turns and gaps and nothing else.
 */
export type LatestTurnResult =
  | { readonly kind: 'waiting'; readonly started: boolean }
  | { readonly kind: 'delivered'; readonly event: AgentTurnEvent; readonly turn: TurnRef };

export function latestTurn(target: AgentTurnTarget, history: AgentTurnHistory): LatestTurnResult {
  const sentAt = Date.parse(target.sentAt);
  const latest = history.turns
    .filter(
      (turn) =>
        turn.ref.agentSessionId === target.agentSessionId && Date.parse(turn.startedAt) >= sentAt,
    )
    .toSorted(
      (left, right) =>
        Date.parse(left.startedAt) - Date.parse(right.startedAt) || left.ref.seq - right.ref.seq,
    )
    .at(-1);
  if (latest === undefined) return { kind: 'waiting', started: false };
  const startedAt = Date.parse(latest.startedAt);
  if (history.gaps.some((gap) => Date.parse(gap) >= startedAt)) {
    return { kind: 'waiting', started: true };
  }
  const end = latest.end;
  if (end === null || end.outcome === 'ambiguous') {
    return { kind: 'waiting', started: true };
  }
  if (end.outcome === 'ended') {
    return {
      kind: 'delivered',
      event: { kind: 'agent_turn', outcome: 'ended', recordedAt: end.at },
      turn: latest.ref,
    };
  }
  return {
    kind: 'delivered',
    event:
      end.reason === 'session_died'
        ? { kind: 'agent_turn', outcome: 'interrupted', recordedAt: end.at, reason: 'session_died' }
        : { kind: 'agent_turn', outcome: 'failed', recordedAt: end.at, reason: end.reason },
    turn: latest.ref,
  };
}

/** Whether lost status lies at or after `at`: the dead-process rule then has nothing it can trust. */
export function hasGapSince(history: AgentTurnHistory, at: string): boolean {
  const since = Date.parse(at);
  return history.gaps.some((gap) => Date.parse(gap) >= since);
}
