import { Clock, Effect } from 'effect';

import type {
  AgentSessionConversationOutput,
  AgentSessionConversationQuery,
} from '@isagi/shared/contracts';

import {
  conversationUnavailable,
  isImplemented,
  type AgentObservations,
  type ConversationUnavailable,
  type ObservedSession,
  type ObservedTurn,
} from '../../harnesses/index.js';
import type { DatabaseError } from '../../platform/persistence/index.js';
import { AgentSessionError, findAgentSessionOrFail } from './errors.js';
import {
  classifyLatestTurn,
  flattenConversationMessages,
  lastAssistantText,
  toAgentSessionTurn,
} from './latest-turn.js';
import type { AgentSessionRepository } from './repository.js';

export interface AgentSessionConversationDeps {
  readonly repository: Pick<AgentSessionRepository['Service'], 'find'>;
  readonly observations: Pick<AgentObservations['Service'], 'refresh' | 'readConversation'>;
}

export function readAgentSessionConversation(
  deps: AgentSessionConversationDeps,
  input: {
    readonly agentSessionId: number;
    readonly query: AgentSessionConversationQuery;
  },
): Effect.Effect<
  AgentSessionConversationOutput,
  DatabaseError | AgentSessionError | ConversationUnavailable
> {
  return Effect.gen(function* () {
    const session = yield* findAgentSessionOrFail(deps.repository, input.agentSessionId);
    if (!isImplemented(session.harness)) {
      return yield* Effect.fail(conversationUnavailable('harness_unavailable'));
    }
    const observed: ObservedSession = {
      id: session.id,
      harness: session.harness,
      cwd: session.cwd,
    };

    if (input.query.scope === 'all') {
      const history = yield* deps.observations.readConversation(observed);
      return {
        agentSessionId: session.id,
        scope: 'all' as const,
        messages: flattenConversationMessages(history),
      };
    }

    const view = yield* deps.observations
      .refresh(session.id)
      .pipe(Effect.mapError(() => conversationUnavailable('observation_unavailable')));
    const now = new Date(yield* Clock.currentTimeMillis).toISOString();
    const latest = classifyLatestTurn({
      agentSessionId: session.id,
      turns: view.turns,
      gaps: view.gaps,
      since: input.query.since,
      live: view.live,
      trustedObservation: false,
      now,
    });

    if (input.query.since !== undefined) {
      switch (latest.status) {
        case 'none':
        case 'died_before_start':
          return yield* Effect.fail(conversationUnavailable('reply_not_found'));
        case 'open':
        case 'ambiguous':
        case 'gapped':
          return yield* Effect.fail(conversationUnavailable('turn_not_ended'));
        case 'ended':
        case 'failed':
          return yield* readLatestReply(deps, observed, latest.turn);
      }
    }

    if (latest.status === 'ended' || latest.status === 'failed') {
      return yield* readLatestReply(deps, observed, latest.turn);
    }

    return yield* readLatestReply(deps, observed, null);
  });
}

function readLatestReply(
  deps: AgentSessionConversationDeps,
  observed: ObservedSession,
  turn: ObservedTurn | null,
): Effect.Effect<AgentSessionConversationOutput, ConversationUnavailable> {
  return Effect.gen(function* () {
    const history = yield* turn === null
      ? deps.observations.readConversation(observed)
      : deps.observations.readConversation(observed, turn.ref);
    const reply = lastAssistantText(history);
    if (reply === null) {
      return yield* Effect.fail(conversationUnavailable('reply_not_found'));
    }
    return {
      agentSessionId: observed.id,
      scope: 'latest' as const,
      reply,
      turn: turn === null ? null : toAgentSessionTurn(turn),
    };
  });
}
