import { Clock, Effect } from 'effect';

import type {
  AgentSessionStatusOutput,
  AgentSessionSummary,
  ListAgentSessionsQuery,
} from '@isagi/shared/contracts';

import type { FluidcastSessions } from '../../controllers/fluidcast/index.js';
import type { ControllerRegistry } from '../../controllers/registry/index.js';
import type { AgentObservations, AgentObservationView } from '../../harnesses/index.js';
import type { DatabaseError } from '../../platform/persistence/index.js';
import type { AgentSessionRow } from '../sessions/types.js';
import { deriveAgentSessionAttention } from './attention.js';
import { readAgentControl, type AgentControl } from './control.js';
import { AgentSessionError, findAgentSessionOrFail } from './errors.js';
import { classifyLatestTurn, toAgentLatestTurn, toAgentSessionTurn } from './latest-turn.js';
import type { AgentSessionRepository } from './repository.js';

/**
 * Whether the agent session's current controller is live: strictly when the hosted SDK execution is
 * `'live'` for `'gui'` and `'fluidcast'` (never `'inactive'` or `'faulted'`), false for
 * `'fluidcast_failed'`, and a `'starting'` or `'running'` PTY for `'terminal'`.
 */
export function isControllerLiveForSession(
  session: Pick<AgentSessionRow, 'activePtyProcessId' | 'activePtyProcess'>,
  control: AgentControl,
): boolean {
  if (control.mode === 'gui') return control.hosted?.status === 'live';
  if (control.mode === 'fluidcast') {
    return control.hosted?.status === 'live' && control.worker.state === 'live';
  }
  if (control.mode === 'fluidcast_failed' && control.returnInterface === 'gui') return false;
  const status = session.activePtyProcess?.status;
  return session.activePtyProcessId !== null && (status === 'starting' || status === 'running');
}

export interface AgentSessionStatusDeps {
  readonly repository: Pick<
    AgentSessionRepository['Service'],
    'find' | 'findPlacement' | 'listPlaced'
  >;
  readonly registry: Pick<
    ControllerRegistry['Service'],
    'getGeneration' | 'getVoiceOverlay' | 'getHostedSdk'
  >;
  readonly fluidcast: Pick<FluidcastSessions['Service'], 'execution'>;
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
    const control = yield* readAgentControl(deps.registry, deps.fluidcast, session);
    const view = yield* deps.observations.view(input.agentSessionId);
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
      ...agentSessionState(session, control, view),
      surfaceId: placement?.surfaceId ?? null,
      paneId: placement?.paneId ?? null,
      turns: view.turns.map(toAgentSessionTurn),
      latestTurn: toAgentLatestTurn(latest),
    };
  });
}

/**
 * Every agent session a pane holds, each from its own observation snapshot (no disk I/O), narrowed
 * by the query's filters.
 */
export function listAgentSessions(
  deps: AgentSessionStatusDeps,
  query: ListAgentSessionsQuery,
): Effect.Effect<readonly AgentSessionSummary[], DatabaseError> {
  return Effect.gen(function* () {
    const placed = yield* deps.repository.listPlaced({
      worktreeId: query.worktreeId,
      surfaceId: query.surfaceId,
    });
    const summaries = yield* Effect.forEach(placed, ({ session, surfaceId, paneId }) =>
      Effect.gen(function* () {
        const control = yield* readAgentControl(deps.registry, deps.fluidcast, session);
        const view = yield* deps.observations.view(session.id);
        return {
          ...agentSessionState(session, control, view),
          surfaceId,
          paneId,
        };
      }),
    );
    return query.attention === undefined
      ? summaries
      : summaries.filter((summary) => summary.attention === query.attention);
  });
}

function agentSessionState(
  session: AgentSessionRow,
  control: AgentControl,
  view: AgentObservationView,
) {
  return {
    agentSessionId: session.id,
    harness: session.harness,
    harnessSessionId: session.nativeSessionIdForDiagnostics,
    cwd: session.cwd,
    worktreeId: session.worktreeId,
    mode: control.mode,
    live: view.live,
    activity: view.activity,
    attention: deriveAgentSessionAttention(session, control, view),
    blockedKind: view.blockedKind,
  };
}
