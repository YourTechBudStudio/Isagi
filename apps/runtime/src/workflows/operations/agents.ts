import { Cause, Effect } from 'effect';

import type { SplitPaneDirection, SurfaceLayoutNode } from '@isagi/shared/contracts';

import type { AgentSessionService, SurfaceService } from '../../environment/index.js';
import {
  harnessInput,
  ptyIncarnation,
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
export const sendReadyTimeoutMs = 30_000;
/** How often admission and pickup re-read observation while they wait. */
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
          }),
        );
    const detail = yield* deps.surfaces.getSurfaceDetail(created.surfaceId);
    const pane = detail.panes.find((candidate) => candidate.id === created.paneId);
    if (!pane || pane.session?.kind !== 'agent_session') {
      return yield* Effect.fail(
        new WorkflowOperationFailed({
          message: `Surface ${created.surfaceId} pane ${created.paneId} was created without an agent session.`,
        }),
      );
    }
    const spawned = {
      surfaceId: created.surfaceId,
      paneId: created.paneId,
      agentSessionId: pane.session.agentSession.id,
    };
    // From here until it returns, this spawn alone owns the pane, the session and (once launched)
    // the process. A failure of any kind releases them, so a failed spawn never leaves a live agent
    // behind for a Retry to start a second one next to.
    const ownership: SpawnOwnership = {
      state: 'held',
      phase: 'record_session',
      ptyProcessId: null,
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
  ptyProcessId: number | null;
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
    const ptyProcessId = yield* diagnosticPhase(
      'workflow.spawn.ensure_pty',
      session,
      deps.agents.ensureActivePtyProcess(agentSessionId, {
        model: input.model,
        effort: input.effort,
        opencode: input.opencode,
      }),
    );
    ownership.ptyProcessId = ptyProcessId;
    // A launch starts a process by session id, so a pane closed after the read
    // above (the person closing the run's surface while its agent starts) would
    // leave this process running with nowhere to show. Checked after the launch
    // has recorded the process on the session: a close that commits later sees
    // that process in its own cleanup, and one that committed earlier is caught
    // here. Once it reaches a decision other than "still in this pane", that
    // decision owns the process, so a failure after it releases nothing.
    yield* requireSpawnPlacement(deps, { ...session, ptyProcessId }, () => {
      ownership.state = 'decided';
    });

    ownership.phase = 'seed';
    const generation = yield* deps.agents.requireTerminalMode(agentSessionId);
    const { cwd } = yield* deps.agents.get(agentSessionId);
    const admitted = yield* diagnosticPhase(
      'workflow.spawn.inject_seed',
      { ...session, ptyProcessId },
      admitPrompt(deps, {
        agentSessionId,
        generation,
        harness: session.harness,
        cwd,
        prompt: input.prompt,
        // Just inside the spawn's own budget, so a never-ready agent is refused with its code
        // (`agent_not_ready` or `program_status_unreported`) rather than a bare timeout.
        deadline: startedAt + spawnStartupTimeoutMs - 2 * pollMs,
      }),
    );
    ownership.phase = 'pickup';
    const harnessSessionId = yield* diagnosticPhase(
      'workflow.spawn.await_pickup',
      { ...session, ptyProcessId },
      waitForPickup(deps, agentSessionId, admitted),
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
      const { ptyProcessId } = ownership;
      // No launch returned a process, so the pane delete's own teardown is all there is.
      if (ptyProcessId === null) return closed ? `Its pane ${paneId} was closed.` : null;
      const outcome = yield* deps.agents.stopUnlessPlaced({ agentSessionId, ptyProcessId });
      switch (outcome.kind) {
        case 'placed':
          return `It was left running in pane ${outcome.paneId} on surface ${outcome.surfaceId}.`;
        case 'stopped':
          return closed
            ? `Its pane ${paneId} was closed and its agent stopped.`
            : `Its process ${ptyProcessId} was stopped.`;
        case 'stop_failed':
          return `${closed ? `Its pane ${paneId} was closed, but its` : 'Its'} process ${ptyProcessId} could not be stopped: ${errorMessage(outcome.cause)}`;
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
    readonly ptyProcessId: number;
  },
  /** Called once a decision other than "still in this pane" owns the process. */
  onDecided: () => void,
) {
  return Effect.gen(function* () {
    const outcome = yield* deps.agents.stopUnlessPlaced({
      agentSessionId: spawned.agentSessionId,
      ptyProcessId: spawned.ptyProcessId,
    });
    if (outcome.kind !== 'placed' || outcome.paneId !== spawned.paneId) onDecided();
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
            message: `Surface ${spawned.surfaceId} pane ${spawned.paneId} was closed while agent session ${spawned.agentSessionId} was starting; its process ${spawned.ptyProcessId} was stopped.`,
          }),
        );
      case 'stop_failed':
        return yield* Effect.fail(
          new WorkflowOperationFailed({
            message: `Surface ${spawned.surfaceId} pane ${spawned.paneId} was closed while agent session ${spawned.agentSessionId} was starting, and its process ${spawned.ptyProcessId} could not be stopped: ${errorMessage(outcome.cause)}`,
          }),
        );
    }
  });
}

/**
 * Sends a prompt into an existing session's terminal, through admission: refused while the agent
 * is busy, and while it is not in terminal mode (Fluidcast controls it, or its switch to Fluidcast
 * failed). There is no pickup wait: the wait that follows finds the turn (A §11.2).
 */
export function sendAgentPrompt(
  deps: AgentDeps,
  input: { readonly agentSessionId: number; readonly prompt: HarnessPrompt },
): Effect.Effect<{ readonly agentSessionId: number; readonly sentAt: string }, AgentSendError> {
  return Effect.gen(function* () {
    // The unsupported-mode gate: before admission reads anything.
    const generation = yield* deps.agents.requireTerminalMode(input.agentSessionId);
    const session = yield* deps.agents.get(input.agentSessionId);
    const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
    const admitted = yield* admitPrompt(deps, {
      agentSessionId: input.agentSessionId,
      generation,
      harness: session.harness,
      cwd: session.cwd,
      prompt: input.prompt,
      deadline: now + sendReadyTimeoutMs,
    });
    return { agentSessionId: input.agentSessionId, sentAt: admitted.sentAt };
  });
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

function admissionRefused(agentSessionId: number, code: AdmissionRefusal) {
  return new WorkflowOperationFailed({
    message: `Cannot send a prompt into agent session ${agentSessionId}: ${refusalReasons[code]} (${code}).`,
  });
}

/**
 * Admission (program design §13.2). Waits for readiness only, polling with the agent lock held for
 * each short read, then decides and writes in one step under the lock, from the receiving PTY's own
 * lines: a busy agent (`working` or `blocked`) is refused at once, never queued. The first write is
 * conditional on the capture not having advanced since the decision; if it has, that is `agent_busy`,
 * with no retry. Later writes (each further invocation, the text, Enter) are not conditional: refusing
 * midway would leave a half-filled composer. Returns the runtime-clock `sentAt` and the receiving incarnation.
 */
export function admitPrompt(
  deps: AgentDeps,
  input: {
    readonly agentSessionId: number;
    readonly generation: number;
    readonly harness: WorkflowAgentHarness;
    readonly cwd: string;
    readonly prompt: HarnessPrompt;
    /** Epoch milliseconds after which a not-yet-ready agent is refused. */
    readonly deadline: number;
  },
): Effect.Effect<{ readonly sentAt: string; readonly incarnation: Incarnation }, AgentSendError> {
  const session = { id: input.agentSessionId, harness: input.harness, cwd: input.cwd };
  const read = (ptyProcessId: number) => deps.observations.terminalAdmission(session, ptyProcessId);
  const awaitReady = (sawReport: boolean): Effect.Effect<void, AgentSendError> =>
    Effect.gen(function* () {
      const admission = yield* deps.agents.withRunningTerminal(
        input.agentSessionId,
        input.generation,
        read,
      );
      if (admission.live.ready) return;
      const reported = sawReport || admission.live.activity !== 'unknown';
      const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
      if (now >= input.deadline) {
        return yield* admissionRefused(
          input.agentSessionId,
          reported ? 'agent_not_ready' : 'program_status_unreported',
        );
      }
      yield* Effect.sleep(`${pollMs} millis`);
      return yield* awaitReady(reported);
    });

  return Effect.gen(function* () {
    yield* awaitReady(false);
    return yield* deps.agents.withRunningTerminal(
      input.agentSessionId,
      input.generation,
      (ptyProcessId) =>
        Effect.gen(function* () {
          const { snapshot, live } = yield* read(ptyProcessId);
          if (snapshot === null)
            return yield* admissionRefused(input.agentSessionId, 'program_status_unreported');
          if (!live.ready) return yield* admissionRefused(input.agentSessionId, 'agent_not_ready');
          if (live.activity === 'working' || live.activity === 'blocked')
            return yield* admissionRefused(input.agentSessionId, 'agent_busy');
          if (live.activity === 'unknown')
            return yield* admissionRefused(input.agentSessionId, 'capture_gap');
          const encoding = harnessInput(input.harness);
          if (encoding === null)
            return yield* admissionRefused(input.agentSessionId, 'harness_unavailable');
          const [first, ...rest] = encoding.prepareInput(input.prompt);
          // The runtime's clock, captured just before the first write: the lower bound of the turn.
          const sentAt = new Date(
            yield* Effect.clockWith((clock) => clock.currentTimeMillis),
          ).toISOString();
          if (first !== undefined && 'write' in first) {
            yield* deps.pty
              .writeInput({ ptyProcessId, data: first.write, ifCaptureAt: snapshot })
              .pipe(
                // The capture moved between the decision and the write: something reported, so the
                // agent may be busy. Refused once, with no retry.
                Effect.mapError((error) =>
                  error._tag === 'PtyWriteError' && error.reason === 'capture_advanced'
                    ? admissionRefused(input.agentSessionId, 'agent_busy')
                    : error,
                ),
              );
          }
          for (const step of rest) {
            if ('pauseMs' in step) yield* Effect.sleep(`${step.pauseMs} millis`);
            else yield* deps.pty.writeInput({ ptyProcessId, data: step.write });
          }
          return { sentAt, incarnation: ptyIncarnation(ptyProcessId) };
        }),
    );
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

/** The last thing the assistant said in a conversation, or null when it said nothing. */
export function lastAssistantText(history: readonly WorkflowConversationMessage[]): string | null {
  for (const message of [...history].reverse()) {
    if (message.role !== 'assistant') continue;
    const text = message.parts
      .map((part) => part.text)
      .join('\n')
      .trim();
    if (text.length > 0) return text;
  }
  return null;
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
