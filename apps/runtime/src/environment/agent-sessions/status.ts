import { Clock, Effect } from 'effect';

import type { AgentSessionStatusOutput } from '@isagi/shared/contracts';

import type { AgentObservations } from '../../harnesses/index.js';
import type { DatabaseError } from '../../platform/persistence/index.js';
import type { AgentSessionRow } from '../sessions/types.js';
import { deriveAgentSessionAttention } from './attention.js';
import { AgentSessionError, findAgentSessionOrFail } from './errors.js';
import type { AgentControl, AgentSessionInteraction } from './interaction.js';
import { classifyLatestTurn, toAgentLatestTurn, toAgentSessionTurn } from './latest-turn.js';
import type { AgentSessionRepository } from './repository.js';

/**
 * Whether the agent session's current controller is live: a live Fluidcast worker in `fluidcast`
 * mode, otherwise a `starting` or `running` PTY process (matching `isLiveExecution` and
 * `deriveAgentSessionState`).
 */
export function isControllerLiveForSession(
  session: Pick<AgentSessionRow, 'activePtyProcessId' | 'activePtyProcess'>,
  control: AgentControl,
): boolean {
  if (control.mode === 'fluidcast') return control.worker.state === 'live';
  const status = session.activePtyProcess?.status;
  return session.activePtyProcessId !== null && (status === 'starting' || status === 'running');
}

export interface AgentSessionStatusDeps {
  readonly repository: Pick<AgentSessionRepository['Service'], 'find' | 'findPlacement'>;
  readonly interaction: Pick<AgentSessionInteraction['Service'], 'control'>;
  readonly observations: Pick<AgentObservations['Service'], 'view'>;
}

/**
 * Lightweight, zero-disk-I/O live status projection served from a single atomic
 * `AgentObservations.view` snapshot (D4) with runtime-derived ADR 0009 `latestTurn` (D2).
 */
export function getAgentSessionStatus(
  deps: AgentSessionStatusDeps,
  input: {
    readonly agentSessionId: number;
    readonly since?: string | undefined;
  },
): Effect.Effect<AgentSessionStatusOutput, DatabaseError | AgentSessionError> {
  return Effect.gen(function* () {
    const session = yield* findAgentSessionOrFail(deps.repository, input.agentSessionId);
    const placement = yield* deps.repository.findPlacement(input.agentSessionId);
    const control = deps.interaction.control(input.agentSessionId);
    const view = yield* deps.observations.view(input.agentSessionId);
    const attention = deriveAgentSessionAttention(session, control, view);
    const now = new Date(yield* Clock.currentTimeMillis).toISOString();
    const latest = classifyLatestTurn({
      agentSessionId: session.id,
      turns: view.turns,
      gaps: view.gaps,
      since: input.since,
      live: view.live,
      trustedObservation: view.observed && view.unreadable.length === 0,
      now,
    });
    return {
      agentSessionId: session.id,
      harness: session.harness,
      worktreeId: session.worktreeId,
      surfaceId: placement?.surfaceId ?? null,
      paneId: placement?.paneId ?? null,
      live: view.live,
      activity: view.activity,
      attention,
      blockedKind: view.blockedKind,
      turns: view.turns.map(toAgentSessionTurn),
      latestTurn: toAgentLatestTurn(latest),
    };
  });
}
