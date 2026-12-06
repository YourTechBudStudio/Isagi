import type {
  AgentConversationMessage,
  AgentLatestTurn,
  AgentSessionTurn,
  AgentTurnFailedReason,
} from '@isagi/shared/contracts';

import type { ConversationMessage, ObservedTurn } from '../../harnesses/index.js';

/**
 * The runtime-owned ADR 0009 latest-turn classification core.
 *
 * ```text
 * turns for agentSessionId started at or after `since` (or all turns when omitted) -> take LATEST
 *   no matching turn:
 *     !live && trustedObservation && !hasGap -> died_before_start
 *     otherwise -> none
 *   gap at or after latest.startedAt -> gapped (strict gap rule)
 *   latest.end === null -> open (preserving `interrupted`)
 *   latest.end.outcome === 'ambiguous' -> ambiguous
 *   latest.end.outcome === 'ended' -> ended
 *   latest.end.outcome === 'failed' -> failed (carrying `reason`)
 * ```
 *
 * Pure: consumer wait policies (workflow waits vs. interactive CLI waits) decide how to act on
 * `open(interrupted: true)` and blocked sessions outside this module.
 */
export type LatestTurnClassification =
  | { readonly status: 'none' }
  | { readonly status: 'died_before_start'; readonly recordedAt: string }
  | { readonly status: 'gapped'; readonly turn: ObservedTurn }
  | { readonly status: 'open'; readonly turn: ObservedTurn; readonly interrupted: boolean }
  | { readonly status: 'ambiguous'; readonly turn: ObservedTurn }
  | { readonly status: 'ended'; readonly turn: ObservedTurn; readonly endedAt: string }
  | {
      readonly status: 'failed';
      readonly turn: ObservedTurn;
      readonly endedAt: string;
      readonly reason: AgentTurnFailedReason;
    };

export function classifyLatestTurn(input: {
  readonly agentSessionId: number;
  readonly turns: readonly ObservedTurn[];
  readonly gaps: readonly string[];
  readonly since?: string | undefined;
  readonly live: boolean;
  readonly trustedObservation: boolean;
  readonly now: string;
}): LatestTurnClassification {
  const sinceMs = input.since === undefined ? null : Date.parse(input.since);
  const latest = input.turns
    .filter(
      (turn) =>
        turn.ref.agentSessionId === input.agentSessionId &&
        (sinceMs === null || Date.parse(turn.startedAt) >= sinceMs),
    )
    .toSorted(
      (left, right) =>
        Date.parse(left.startedAt) - Date.parse(right.startedAt) || left.ref.seq - right.ref.seq,
    )
    .at(-1);

  if (latest === undefined) {
    const hasGap = hasGapSince(input.gaps, input.since);
    if (!input.live && input.trustedObservation && !hasGap) {
      return { status: 'died_before_start', recordedAt: input.now };
    }
    return { status: 'none' };
  }

  const startedAtMs = Date.parse(latest.startedAt);
  if (input.gaps.some((gap) => Date.parse(gap) >= startedAtMs)) {
    return { status: 'gapped', turn: latest };
  }
  if (latest.end === null) {
    return { status: 'open', turn: latest, interrupted: latest.interrupted };
  }
  if (latest.end.outcome === 'ambiguous') {
    return { status: 'ambiguous', turn: latest };
  }
  if (latest.end.outcome === 'ended') {
    return { status: 'ended', turn: latest, endedAt: latest.end.at };
  }
  return {
    status: 'failed',
    turn: latest,
    endedAt: latest.end.at,
    reason: latest.end.reason,
  };
}

/** Whether lost status lies at or after `since` (or anywhere when `since` is omitted). */
export function hasGapSince(gaps: readonly string[], since: string | undefined): boolean {
  if (since === undefined) return gaps.length > 0;
  const sinceMs = Date.parse(since);
  return gaps.some((gap) => Date.parse(gap) >= sinceMs);
}

export function toAgentSessionTurn(turn: ObservedTurn): AgentSessionTurn {
  return {
    seq: turn.ref.seq,
    startedAt: turn.startedAt,
    end: turn.end,
    interrupted: turn.interrupted,
  };
}

export function toAgentLatestTurn(classification: LatestTurnClassification): AgentLatestTurn {
  switch (classification.status) {
    case 'none':
      return { status: 'none' };
    case 'died_before_start':
      return { status: 'died_before_start', recordedAt: classification.recordedAt };
    case 'gapped':
      return { status: 'gapped', turn: toAgentSessionTurn(classification.turn) };
    case 'open':
      return { status: 'open', turn: toAgentSessionTurn(classification.turn) };
    case 'ambiguous':
      return { status: 'ambiguous', turn: toAgentSessionTurn(classification.turn) };
    case 'ended':
      return { status: 'ended', turn: toAgentSessionTurn(classification.turn) };
    case 'failed':
      return {
        status: 'failed',
        turn: toAgentSessionTurn(classification.turn),
        reason: classification.reason,
      };
  }
}

export function messageText(message: {
  readonly parts: readonly { readonly text: string }[];
}): string {
  return message.parts
    .map((part) => part.text)
    .join('\n')
    .trim();
}

/** The last non-empty thing the assistant said in a conversation, or null when it said nothing. */
export function lastAssistantText(
  history: readonly {
    readonly role: string;
    readonly parts: readonly { readonly text: string }[];
  }[],
): string | null {
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const message = history[index]!;
    if (message.role !== 'assistant') continue;
    const text = messageText(message);
    if (text.length > 0) return text;
  }
  return null;
}

export function flattenConversationMessages(
  history: readonly ConversationMessage[],
): readonly AgentConversationMessage[] {
  const flattened: AgentConversationMessage[] = [];
  for (const message of history) {
    const text = messageText(message);
    if (text.length > 0) {
      flattened.push({ role: message.role, text });
    }
  }
  return flattened;
}
