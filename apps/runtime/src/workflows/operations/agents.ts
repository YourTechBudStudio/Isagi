import { Cause, Effect } from 'effect';

import type { SplitPaneDirection, SurfaceLayoutNode } from '@isagi/shared/contracts';

import {
  defaultSendReadyTimeoutMs,
  PromptAdmissionError,
  type ActiveExecutionRef,
  type AgentSessionService,
  type SurfaceService,
} from '../../environment/index.js';
import {
  type AgentObservations,
  type HarnessPrompt,
  type Incarnation,
  type OpenCodeLaunchOptions,
  type TurnRef,
} from '../../harnesses/index.js';
import { describeOperationalCause, diagnosticPhase } from '../../platform/diagnostics/index.js';
import type { DatabaseError } from '../../platform/persistence/index.js';
import type { PtyService } from '../../pty-processes/index.js';
import type {
  AgentPort,
  AgentTurnHistory,
  AgentReadError,
  AgentSendError,
  AgentSpawnError,
} from '../engine/runtime.js';
import { WorkflowOperationFailed, type WorkflowEngineError } from '../errors.js';
import { errorMessage } from '../state/pure.js';
import type { WorkflowAgentHarness, WorkflowConversationMessage } from '../types.js';

/**
 * The agent-session side effects a node function can perform: spawn a session in a new pane, send
 * it a prompt, close a pane, read its conversation.
 *
 * Owner calls only. The operation log around them lives in `context.ts`. A prompt is admitted only
 * when the receiving terminal is ready and not busy (A §11.2): no fixed delay, no re-sent submit.
 */

export interface AgentDeps {
  readonly agents: AgentSessionService['Service'];
  readonly surfaces: SurfaceService['Service'];
  readonly pty: PtyService['Service'];
  readonly observations: AgentObservations['Service'];
}

/** How long a spawn may take from launching its agent to the harness picking up the seed prompt. */
export const spawnStartupTimeoutMs = 30_000;
/** How long a send waits for its agent to become ready before refusing. */
export const sendReadyTimeoutMs = defaultSendReadyTimeoutMs;
/** How often pickup re-reads observation while waiting for a spawned seed turn. */
const pollMs = 100;

/** The live agent port: owner calls into agent sessions, surfaces, PTYs and observation. */
export function makeAgentPort(deps: AgentDeps): AgentPort {
  return {
    spawn: (input) => spawnAgentSession(deps, input),
    send: (input) => sendAgentPrompt(deps, input),
    closePane: (input) => closePane(deps, input),
    harnessOf: (agentSessionId) =>
      Effect.map(deps.agents.get(agentSessionId), (session) => session.harness),
    conversation: (agentSessionId, turn) => conversationHistory(deps, agentSessionId, turn),
    turns: (agentSessionId, refresh) =>
      (refresh
        ? deps.observations.refresh(agentSessionId)
        : deps.observations.view(agentSessionId)
      ).pipe(Effect.map((view): AgentTurnHistory => ({ turns: view.turns, gaps: view.gaps }))),
    isAlive: (agentSessionId) =>
      deps.agents.isControllerLive(agentSessionId).pipe(Effect.orElseSucceed(() => false)),
  };
}

/**
 * Adds a new agent pane to the run's surface — its first pane when the surface is empty, otherwise a
 * split — starts it, and sends the seed prompt. A spawn that fails once its pane exists closes that
 * pane again, and its failure says so.
 */
export function spawnAgentSession(
  deps: AgentDeps,
  input: {
    readonly worktreeId: number;
    readonly surfaceId: number;
    readonly harness: WorkflowAgentHarness;
    readonly model?: string | undefined;
    readonly effort?: string | undefined;
    readonly opencode?: OpenCodeLaunchOptions | undefined;
    readonly prompt: HarnessPrompt;
    /** Called once the pane and session exist, so the operation log can name them early. */
    readonly onCreated: (created: {
      readonly paneId: number;
      readonly agentSessionId: number;
    }) => Effect.Effect<void, DatabaseError | WorkflowEngineError>;
  },
): Effect.Effect<
  {
    readonly agentSessionId: number;
    readonly paneId: number;
    readonly sentAt: string;
    readonly harnessSessionId: string | null;
  },
  AgentSpawnError
> {
  return Effect.gen(function* () {
    const phase = { surfaceId: input.surfaceId, harness: input.harness };
    const surface = yield* diagnosticPhase(
      'workflow.spawn.get_surface',
      phase,
      deps.surfaces.getSurfaceDetail(input.surfaceId),
    );
    const newPane = { kind: 'agent_session', harness: input.harness } as const;
    const split = surface.layout === null ? null : chooseSpawnSplit(surface.layout);
    const created = yield* split === null
      ? diagnosticPhase(
          'workflow.spawn.start_pane',
          phase,
          deps.surfaces.startPane({
            surfaceId: input.surfaceId,
            start: { newPane },
            boot: 'deferred',
          }),
        )
      : diagnosticPhase(
          'workflow.spawn.split_pane',
          {
            ...phase,
            sourcePaneId: split.sourcePaneId,
            direction: split.direction,
          },
          deps.surfaces.splitPane({
            worktreeId: input.worktreeId,
            split: {
              paneId: split.sourcePaneId,
              direction: split.direction,
              newPane,
            },
            boot: 'deferred',
          }),
        );
    if (created.agentSessionId === null) {
      return yield* Effect.fail(
        new WorkflowOperationFailed({
          message: `Surface ${created.surfaceId} pane ${created.paneId} was created without an agent session.`,
        }),
      );
    }
    const spawned = {
      surfaceId: created.surfaceId,
      paneId: created.paneId,
      agentSessionId: created.agentSessionId,
    };
    // From here until it returns, this spawn alone owns the pane, the session and (once launched)
    // the process. A failure of any kind releases them, so a failed spawn never leaves a live agent
    // behind for a Retry to start a second one next to.
    const ownership: SpawnOwnership = {
      state: 'held',
      phase: 'record_session',
      execution: null,
    };
    const release = releaseFailedSpawn(deps, spawned, ownership);
    return yield* startSpawnedSession(deps, input, { ...phase, ...spawned }, ownership).pipe(
      // One budget for the whole start: a slow machine can spend it in any phase.
      Effect.timeoutOrElse({
        duration: `${spawnStartupTimeoutMs} millis`,
        orElse: () =>
          Effect.fail(
            new WorkflowOperationFailed({
              message: `Timed out after ${spawnStartupTimeoutMs / 1_000}s waiting for agent session ${spawned.agentSessionId} ${spawnPhaseWait[ownership.phase]}.`,
            }),
          ),
      }),
      Effect.catch((error) =>
        Effect.flatMap(release, (cleanup) => Effect.fail(withCleanup(error, cleanup))),
      ),
      // Defects and interruption release too; after the branch above this is a no-op.
      Effect.onError(() => Effect.asVoid(release)),
    );
  });
}

type SpawnPhase = 'record_session' | 'launch' | 'seed' | 'pickup';

const spawnPhaseWait: Record<SpawnPhase, string> = {
  record_session: 'to be recorded',
  launch: 'to start',
  seed: 'to become ready for its prompt',
  pickup: 'to start working on its prompt',
};

/**
 * What a spawn in progress holds. `held` until the spawn hands its resources on: `decided` once the
 * placement check has stopped the process or found it serving another pane, `released` once a
 * failure has given them back. Local to one spawn and only touched by its own fiber.
 */
interface SpawnOwnership {
  state: 'held' | 'decided' | 'released';
  phase: SpawnPhase;
  execution: ActiveExecutionRef | null;
}

type SpawnedPane = {
  readonly surfaceId: number;
  readonly paneId: number;
  readonly agentSessionId: number;
};

/** The start of a spawn once its pane and session exist: launch, check placement, seed. */
function startSpawnedSession(
  deps: AgentDeps,
  input: Parameters<typeof spawnAgentSession>[1],
  session: SpawnedPane & { readonly harness: WorkflowAgentHarness },
  ownership: SpawnOwnership,
) {
  return Effect.gen(function* () {
    const { agentSessionId, paneId } = session;
    const startedAt = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
    yield* input.onCreated({ paneId, agentSessionId });

    ownership.phase = 'launch';
    const execution = yield* diagnosticPhase(
      'workflow.spawn.ensure_execution',
      session,
      deps.agents
        .ensureActiveExecution(agentSessionId, {
          model: input.model,
          effort: input.effort,
          opencode: input.opencode,
        })
        .pipe(
          Effect.catchTag('WorkerSetupError', (error) =>
            Effect.fail(
              new WorkflowOperationFailed({
                message: `Agent session ${agentSessionId} SDK setup failed (${error.reason}).`,
                cause: error,
              }),
            ),
          ),
        ),
    );
    ownership.execution = execution;
    yield* requireSpawnPlacement(deps, { ...session, execution }, () => {
      ownership.state = 'decided';
    });

    ownership.phase = 'seed';
    const nowMs = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
    const readyTimeoutMs = Math.max(1_000, startedAt + spawnStartupTimeoutMs - 2 * pollMs - nowMs);
    const admitted = yield* diagnosticPhase(
      'workflow.spawn.inject_seed',
      { ...session, incarnation: execution.incarnation },
      deps.agents
        .sendPrompt({
          agentSessionId,
          prompt: input.prompt.text ?? undefined,
          modifiers: input.prompt.modifiers,
          readyTimeoutMs,
        })
        .pipe(
          Effect.catchTags({
            PromptAdmissionError: (error) => Effect.fail(mapAdmissionError(error)),
            PromptInputError: (error) =>
              Effect.fail(new WorkflowOperationFailed({ message: error.message, cause: error })),
            AgentInputWriteError: (error) =>
              Effect.fail(
                new WorkflowOperationFailed({
                  message: `Writing to agent session ${agentSessionId} failed: ${error.diagnostic}`,
                  cause: error,
                }),
              ),
          }),
        ),
    );
    ownership.phase = 'pickup';
    const harnessSessionId = yield* diagnosticPhase(
      'workflow.spawn.await_pickup',
      { ...session, incarnation: execution.incarnation },
      waitForPickup(deps, agentSessionId, {
        sentAt: admitted.sentAt,
        incarnation: execution.incarnation,
      }),
    );
    return { agentSessionId, paneId, sentAt: admitted.sentAt, harnessSessionId };
  });
}

/**
 * Gives back what a failed spawn created, at most once. The pane is closed only if it still holds
 * the spawned session when the delete commits. The session domain then stops the process unless
 * another pane now holds the session, so the report rests on that stop's own outcome rather than
 * on the pane delete's best-effort teardown. Never fails and cannot be interrupted: the spawn's own
 * failure is the one reported, and this returns the sentence that says what cleanup did.
 */
function releaseFailedSpawn(
  deps: AgentDeps,
  spawned: SpawnedPane,
  ownership: SpawnOwnership,
): Effect.Effect<string | null> {
  return Effect.suspend(() => {
    if (ownership.state !== 'held') return Effect.succeed(null);
    ownership.state = 'released';
    const { surfaceId, paneId, agentSessionId } = spawned;
    return Effect.gen(function* () {
      const deleted = yield* deps.surfaces.deleteSurfacePane({
        surfaceId,
        paneId,
        ifAgentSessionId: agentSessionId,
      });
      const closed = deleted.deletedPaneIds.includes(paneId);
      const { execution } = ownership;
      // No launch returned an execution, so the pane delete's own teardown is all there is.
      if (execution === null) return closed ? `Its pane ${paneId} was closed.` : null;
      const outcome = yield* deps.agents.stopUnlessPlaced({ agentSessionId, execution });
      const label =
        execution.kind === 'pty'
          ? `process ${execution.ptyProcessId}`
          : `execution ${execution.executionId}`;
      switch (outcome.kind) {
        case 'placed':
          return `It was left running in pane ${outcome.paneId} on surface ${outcome.surfaceId}.`;
        case 'stopped':
          return closed
            ? `Its pane ${paneId} was closed and its agent stopped.`
            : `Its ${label} was stopped.`;
        case 'stop_failed':
          return `${closed ? `Its pane ${paneId} was closed, but its` : 'Its'} ${label} could not be stopped: ${errorMessage(outcome.cause)}`;
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning('Could not release a workflow agent spawn that failed').pipe(
          Effect.annotateLogs({
            ...spawned,
            cause: describeOperationalCause(Cause.squash(cause)),
          }),
          Effect.as(`Its pane ${paneId} could not be closed and its agent may still be running.`),
        ),
      ),
      Effect.uninterruptible,
    );
  });
}

/** Adds what cleanup did to a spawn failure the author will read. */
function withCleanup<E>(error: E, cleanup: string | null): E | WorkflowOperationFailed {
  if (cleanup === null || !(error instanceof WorkflowOperationFailed)) return error;
  return new WorkflowOperationFailed({
    message: `${error.message} ${cleanup}`,
    cause: error.cause,
  });
}

/**
 * The spawned session must still be in the pane it was created in. Unplaced — its
 * surface was closed — means nothing will ever show or stop this process, so it
 * is stopped, and the failure says whether that stop actually happened. Placed
 * elsewhere — another client claimed it — means the process serves that pane
 * now: it is left running and only this spawn fails. The decision and the stop
 * are one locked step in the agent-session domain, so a claim cannot land
 * between them.
 */
function requireSpawnPlacement(
  deps: AgentDeps,
  spawned: {
    readonly surfaceId: number;
    readonly paneId: number;
    readonly agentSessionId: number;
    readonly execution: ActiveExecutionRef;
  },
  /** Called once a decision other than "still in this pane" owns the execution. */
  onDecided: () => void,
) {
  return Effect.gen(function* () {
    const outcome = yield* deps.agents.stopUnlessPlaced({
      agentSessionId: spawned.agentSessionId,
      execution: spawned.execution,
    });
    if (outcome.kind !== 'placed' || outcome.paneId !== spawned.paneId) onDecided();
    const label =
      spawned.execution.kind === 'pty'
        ? `process ${spawned.execution.ptyProcessId}`
        : `execution ${spawned.execution.executionId}`;
    switch (outcome.kind) {
      case 'placed':
        if (outcome.paneId === spawned.paneId) return;
        return yield* Effect.fail(
          new WorkflowOperationFailed({
            message: `Agent session ${spawned.agentSessionId} moved to pane ${outcome.paneId} on surface ${outcome.surfaceId} while it was starting; it was left running there.`,
          }),
        );
      case 'stopped':
        return yield* Effect.fail(
          new WorkflowOperationFailed({
            message: `Surface ${spawned.surfaceId} pane ${spawned.paneId} was closed while agent session ${spawned.agentSessionId} was starting; its ${label} was stopped.`,
          }),
        );
      case 'stop_failed':
        return yield* Effect.fail(
          new WorkflowOperationFailed({
            message: `Surface ${spawned.surfaceId} pane ${spawned.paneId} was closed while agent session ${spawned.agentSessionId} was starting, and its ${label} could not be stopped: ${errorMessage(outcome.cause)}`,
          }),
        );
    }
  });
}

/**
 * Sends a prompt into an existing session (terminal or GUI) through `AgentSessionService.sendPrompt`:
 * refused while the agent is busy, and while Fluidcast controls it (`agent_in_voice_mode`).
 */
export function sendAgentPrompt(
  deps: AgentDeps,
  input: { readonly agentSessionId: number; readonly prompt: HarnessPrompt },
): Effect.Effect<{ readonly agentSessionId: number; readonly sentAt: string }, AgentSendError> {
  return deps.agents
    .sendPrompt({
      agentSessionId: input.agentSessionId,
      prompt: input.prompt.text ?? undefined,
      modifiers: input.prompt.modifiers,
      readyTimeoutMs: sendReadyTimeoutMs,
    })
    .pipe(
      Effect.catchTags({
        PromptAdmissionError: (error) => Effect.fail(mapAdmissionError(error)),
        PromptInputError: (error) =>
          Effect.fail(new WorkflowOperationFailed({ message: error.message, cause: error })),
        AgentInputWriteError: (error) =>
          Effect.fail(
            new WorkflowOperationFailed({
              message: `Writing to agent session ${input.agentSessionId} failed: ${error.diagnostic}`,
              cause: error,
            }),
          ),
      }),
    );
}

export type AdmissionRefusal =
  | 'agent_not_ready'
  | 'agent_busy'
  | 'capture_gap'
  | 'program_status_unreported'
  | 'harness_unavailable';

const refusalReasons: Record<AdmissionRefusal, string> = {
  agent_not_ready: 'the agent has not become ready for input',
  agent_busy: 'the agent is working',
  capture_gap: "part of the agent's status was lost, so whether it is busy is unknown",
  program_status_unreported: 'the agent has not reported its status',
  harness_unavailable: 'its agent harness is not available in this version',
};

function mapAdmissionError(error: PromptAdmissionError): WorkflowOperationFailed {
  const code: AdmissionRefusal =
    error.reason === 'working' || error.reason === 'blocked' || error.reason === 'capture_advanced'
      ? 'agent_busy'
      : error.reason === 'readiness_timeout'
        ? 'agent_not_ready'
        : error.reason;
  return new WorkflowOperationFailed({
    message: `Cannot send a prompt into agent session ${error.agentSessionId}: ${refusalReasons[code]} (${code}).`,
  });
}

/**
 * Pickup (program design §13.3): the seed is picked up once a turn starts in the receiving
 * incarnation at or after `sentAt`. A turn a report opened before the seed never counts. Returns the
 * diagnostic native session ID, which may still be null.
 */
function waitForPickup(
  deps: AgentDeps,
  agentSessionId: number,
  admitted: { readonly sentAt: string; readonly incarnation: Incarnation },
): Effect.Effect<string | null> {
  const sentAt = Date.parse(admitted.sentAt);
  return Effect.gen(function* () {
    const view = yield* deps.observations.view(agentSessionId);
    const picked = view.turns.some(
      (turn) => turn.incarnation === admitted.incarnation && Date.parse(turn.startedAt) >= sentAt,
    );
    if (picked) return view.description.nativeSessionId;
    yield* Effect.sleep(`${pollMs} millis`);
    return yield* waitForPickup(deps, agentSessionId, admitted);
  });
}

export function closePane(
  deps: AgentDeps,
  input: { readonly surfaceId: number; readonly paneId: number },
) {
  return deps.surfaces.deleteSurfacePane(input).pipe(Effect.asVoid);
}

/** The session's conversation: its latest one, or one turn's reply when `turn` is given. */
export function conversationHistory(
  deps: AgentDeps,
  agentSessionId: number,
  turn?: TurnRef,
): Effect.Effect<readonly WorkflowConversationMessage[], AgentReadError> {
  return Effect.gen(function* () {
    const session = yield* deps.agents.get(agentSessionId);
    return yield* deps.observations
      .readConversation({ id: session.id, harness: session.harness, cwd: session.cwd }, turn)
      .pipe(
        Effect.mapError(
          (unavailable) =>
            new WorkflowOperationFailed({
              message: `The conversation of agent session ${agentSessionId} could not be read (${unavailable.reason}).`,
            }),
        ),
      );
  });
}

export function chooseSpawnSplit(layout: SurfaceLayoutNode): {
  readonly sourcePaneId: number;
  readonly direction: SplitPaneDirection;
} {
  if (layout.kind === 'leaf') return { sourcePaneId: layout.paneId, direction: 'right' };
  return { sourcePaneId: lastLeafPaneId(layout), direction: 'down' };
}

/** An empty split is a layout invariant the surfaces module never produces; a throw here is a defect. */
function lastLeafPaneId(layout: SurfaceLayoutNode): number {
  if (layout.kind === 'leaf') return layout.paneId;
  const last = layout.children.at(-1);
  if (!last) throw new Error('Cannot choose a spawn split from an empty layout split.');
  return lastLeafPaneId(last);
}
