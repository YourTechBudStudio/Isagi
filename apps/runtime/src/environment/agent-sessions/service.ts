import { randomUUID } from 'node:crypto';

import type { ToolFault } from '@yourtechbudstudio/fluidcast-harness';
import { Clock, Context, Effect, Layer, Result, type Scope } from 'effect';

import type {
  AgentHarness,
  AgentSessionConversationOutput,
  AgentSessionConversationQuery,
  AgentSessionInteractionMode,
  AgentSessionInteractionOrigin,
  AgentSessionStatusOutput,
  AgentSessionSummary,
  FluidcastHandoffFailure,
  HarnessInterface,
  InterruptAgentSessionOutput,
  ListAgentSessionsQuery,
  ListResumableGuiSessionsOutput,
  OpenGuiSessionOutput,
  ResumeGuiSessionOutput,
  SendAgentPromptOutput,
  SetAgentSessionInteractionModeOutput,
} from '@isagi/shared/contracts';

import {
  FluidcastSessionUnreadable,
  FluidcastSessions,
  FluidcastStartFailed,
  FluidcastUnavailable,
} from '../../controllers/fluidcast/index.js';
import { ControllerRegistry, type HostedSdkExecution } from '../../controllers/registry/index.js';
import { TerminalController } from '../../controllers/terminal/index.js';
import {
  AgentConversationResetError,
  AgentObservations,
  HarnessAdapterError,
  HarnessControlPlane,
  HarnessLaunchers,
  hasSdkDriver,
  normalizePromptForHarness,
  PromptInputError,
  ptyIncarnation,
  ResumableTargetError,
  sdkIncarnation,
  WorkerSetupError,
  type ConversationUnavailable,
  HarnessLaunchBlocked,
  type HarnessLaunchOptions,
  type LiveSdkSession,
  type Incarnation,
  type LaunchablePlan,
  type NativeRef,
  type ObservedSession,
  type PromptModifier,
  type ResumableSessionsUnavailable,
} from '../../harnesses/index.js';
import { describeOperationalCause } from '../../platform/diagnostics/index.js';
import { InternalEvents } from '../../platform/events/index.js';
import { DatabaseError } from '../../platform/persistence/index.js';
import { LaunchEnvironment, PtyService, type PtyLaunchError } from '../../pty-processes/index.js';
import { RuntimeConfig } from '../../runtime-config/index.js';
import { SessionLifecycle } from '../sessions/lifecycle.js';
import { sessionProcessIncarnation } from '../sessions/status.js';
import type {
  ActiveExecutionRef,
  AgentSessionRow,
  StopUnlessPlacedOutcome,
} from '../sessions/types.js';
import {
  isSdkExecutionInterruptedByRuntime,
  readAgentControl,
  type AgentControl,
} from './control.js';
import { readAgentSessionConversation } from './conversation.js';
import {
  agentInVoiceMode,
  AgentSessionError,
  AgentTerminalStopFailed,
  findAgentSessionOrFail,
  GuiResumeError,
  interactionChanged,
  notInTerminalMode,
  type AgentSessionErrorCode,
  type GuiResumeErrorCode,
} from './errors.js';
import {
  admitPrompt,
  AgentInputWriteError,
  defaultSendReadyTimeoutMs,
  interruptTerminal,
  mapPtyInputFailure,
  PromptAdmissionError,
} from './prompt-admission.js';
import { AgentSessionRepository } from './repository.js';
import { getAgentSessionStatus, isControllerLiveForSession, listAgentSessions } from './status.js';

export {
  agentInVoiceMode,
  AgentSessionError,
  AgentTerminalStopFailed,
  GuiResumeError,
  isSdkExecutionInterruptedByRuntime,
  notInTerminalMode,
  type AgentSessionErrorCode,
  type GuiResumeErrorCode,
};
export type { StopUnlessPlacedOutcome };

export interface AgentSessionEnsureActiveOptions extends HarnessLaunchOptions {
  readonly replaceEphemeralProcess?: boolean | undefined;
  readonly relaunchFaulted?: boolean | undefined;
  /**
   * Attach to this live incarnation only: never launch or replace a process, and refuse with
   * `process_incarnation_stale` when the session's live process is another one or none.
   */
  readonly expectedIncarnation?: Incarnation | undefined;
  /**
   * The interaction generation an attach token was issued under: refused with
   * `interaction_changed` when the agent's controller has changed since.
   */
  readonly controllerGeneration?: number | undefined;
}

export type SetInteractionModeError =
  | DatabaseError
  | AgentSessionError
  | HarnessLaunchBlocked
  | HarnessAdapterError
  | WorkerSetupError
  | PtyLaunchError
  | FluidcastUnavailable
  | FluidcastSessionUnreadable
  | FluidcastStartFailed
  | AgentTerminalStopFailed;

export type EnsureActiveExecutionError =
  | DatabaseError
  | AgentSessionError
  | PtyLaunchError
  | HarnessAdapterError
  | WorkerSetupError
  | HarnessLaunchBlocked;

export type OpenGuiSessionError =
  | DatabaseError
  | AgentSessionError
  | HarnessLaunchBlocked
  | HarnessAdapterError
  | WorkerSetupError;

export type ResetGuiSessionError = OpenGuiSessionError | AgentConversationResetError;

export type SendAgentPromptError =
  | DatabaseError
  | AgentSessionError
  | PromptInputError
  | PromptAdmissionError
  | AgentInputWriteError;

export type InterruptAgentSessionError =
  | DatabaseError
  | AgentSessionError
  | PromptAdmissionError
  | AgentInputWriteError;

export type ReadAgentConversationError =
  | DatabaseError
  | AgentSessionError
  | ConversationUnavailable;

const make = Effect.gen(function* () {
  const repository = yield* AgentSessionRepository;
  const pty = yield* PtyService;
  const terminalController = yield* TerminalController;
  const registry = yield* ControllerRegistry;
  const fluidcast = yield* FluidcastSessions;
  const eventBus = yield* InternalEvents;
  const lifecycle = yield* SessionLifecycle;
  const controlPlane = yield* HarnessControlPlane;
  const observations = yield* AgentObservations;
  const runtimeConfig = yield* RuntimeConfig;
  const launchers = yield* HarnessLaunchers;
  const launchEnvironment = yield* LaunchEnvironment;

  /**
   * Collects every recorded `NativeRef` owned by placed same-harness panes in this worktree —
   * both live and dormant — so `/resume` never attaches a second pane to a conversation already
   * claimed by another pane.
   */
  const inUseNativeRefsForWorktree = (worktreeId: number, harness: AgentHarness) =>
    Effect.gen(function* () {
      const placed = yield* repository.listPlaced({ worktreeId });
      const matching = placed.filter(({ session: row }) => row.harness === harness);
      const plans = yield* Effect.forEach(
        matching,
        ({ session: row }) => observations.resumePlan(observedSession(row)),
        { concurrency: 'unbounded' },
      );
      const refs: NativeRef[] = [];
      for (const plan of plans) {
        if (plan._tag === 'Resume') refs.push(plan.native);
      }
      return refs;
    });

  const mapResumeUnavailable = (
    harness: AgentHarness,
    error: ResumableSessionsUnavailable | ResumableTargetError,
  ): GuiResumeError => {
    if (error._tag === 'ResumableTargetError') {
      return new GuiResumeError(
        error.reason === 'in_use' ? 'gui_resume_session_in_use' : 'gui_resume_session_not_found',
        error.message,
      );
    }
    if (error.reason === 'unsupported') {
      return new GuiResumeError(
        'gui_resume_unsupported',
        `Harness ${harness} does not support resuming sessions in GUI mode.`,
      );
    }
    return new GuiResumeError('gui_resume_listing_unavailable', error.diagnostic, {
      reason: error.reason,
    });
  };

  const publishChanged = (agentSessionId: number) =>
    eventBus.publish({ type: 'agent_session_changed', agentSessionId });

  const now = Effect.map(Clock.currentTimeMillis, (millis) => new Date(millis).toISOString());

  const publishSwitched = (
    agentSessionId: number,
    incarnation: Incarnation | null,
    since: string,
  ) =>
    eventBus.publish({
      type: 'agent_session_execution_changed',
      agentSessionId,
      change: { _tag: 'switched', interval: { incarnation, since } },
    });

  /** The controller ended and nothing replaced it. */
  const publishControllerEnded = (agentSessionId: number) =>
    Effect.gen(function* () {
      yield* publishSwitched(agentSessionId, null, yield* now);
      yield* publishChanged(agentSessionId);
    });

  const persistHarnessInterface = (harness: AgentHarness, iface: HarnessInterface) =>
    runtimeConfig.updateHarnessInterface({ harness, interface: iface }).pipe(
      Effect.asVoid,
      Effect.catch((error) =>
        Effect.logWarning('Failed to persist default harness interface in config.yaml').pipe(
          Effect.annotateLogs({
            harness,
            interface: iface,
            cause: describeOperationalCause(error),
          }),
        ),
      ),
    );

  const assertMayCreateController = Effect.fnUntraced(function* (session: AgentSessionRow) {
    if ((yield* repository.findPlacement(session.id)) === null)
      return yield* new AgentSessionError(
        'session_not_placed',
        `Agent session ${session.id} is not placed in a pane.`,
      );
    const projectId = yield* repository.findProjectId(session.worktreeId);
    if (yield* registry.isHeldForDeletion({ worktreeId: session.worktreeId, projectId }))
      return yield* new AgentSessionError(
        'session_deleting',
        `Agent session ${session.id} is being deleted with its worktree.`,
      );
  });

  const requireTerminalMode = (agentSessionId: number, expectedGeneration?: number) =>
    Effect.gen(function* () {
      const session = yield* findAgentSessionOrFail(repository, agentSessionId);
      const control = yield* readAgentControl(registry, fluidcast, session);
      if (control.mode !== 'terminal') {
        return yield* notInTerminalMode(agentSessionId, control.mode);
      }
      if (expectedGeneration !== undefined && expectedGeneration !== control.generation) {
        return yield* Effect.logDebug('agent session request refused: controller changed').pipe(
          Effect.annotateLogs({
            agentSessionId,
            expectedGeneration,
            currentGeneration: control.generation,
          }),
          Effect.andThen(Effect.fail(interactionChanged(agentSessionId))),
        );
      }
      return control.generation;
    });

  const assertCurrentController = (
    session: AgentSessionRow,
    control: AgentControl,
    from: AgentSessionInteractionOrigin,
  ) => {
    const fluidcastSessionId = control.mode === 'fluidcast' ? control.fluidcastSessionId : null;
    const processIncarnation = sessionProcessIncarnation(session, control);
    return from.generation === control.generation &&
      from.fluidcastSessionId === fluidcastSessionId &&
      from.processIncarnation === processIncarnation
      ? Effect.void
      : Effect.logDebug('agent interaction request refused: controller changed').pipe(
          Effect.annotateLogs({
            agentSessionId: session.id,
            expected: from,
            current: { generation: control.generation, fluidcastSessionId, processIncarnation },
          }),
          Effect.andThen(Effect.fail(interactionChanged(session.id))),
        );
  };

  const stopTerminalForHandoff = (agentSessionId: number, ptyProcessId: number) =>
    terminalController.stopForHandoff(ptyProcessId, 1_000).pipe(
      Effect.mapError(
        (error) =>
          new AgentTerminalStopFailed({
            agentSessionId,
            ptyProcessId,
            diagnostic: describeOperationalCause(error),
          }),
      ),
    );

  const planOrFail = Effect.fnUntraced(function* (session: AgentSessionRow) {
    yield* controlPlane.assertCanCreateProcess(session.harness);
    const plan = yield* observations.resumePlan(observedSession(session));
    if (plan._tag !== 'Unknown') return plan;
    yield* Effect.logWarning(
      plan.code === 'harness_metadata_missing'
        ? 'Agent session restoration blocked: missing harness metadata'
        : 'Agent session restoration blocked: its native session could not be determined',
    ).pipe(Effect.annotateLogs({ agentSessionId: session.id, harness: session.harness }));
    return yield* unknownPlanError(session.id, plan.code);
  });

  const launchTerminalForSession = Effect.fnUntraced(function* (
    session: AgentSessionRow,
    plan: LaunchablePlan,
    options?: HarnessLaunchOptions,
  ) {
    yield* controlPlane.assertCanCreateProcess(session.harness);
    const launched = yield* terminalController.launch({
      session: observedSession(session),
      resume: plan,
      options,
    });
    yield* repository.setActivePtyProcess({
      agentSessionId: session.id,
      ptyProcessId: launched.ptyProcessId,
    });
    yield* publishSwitched(session.id, ptyIncarnation(launched.ptyProcessId), launched.since);
    return launched.ptyProcessId;
  });

  const startSdkForSession = Effect.fnUntraced(function* (
    session: AgentSessionRow,
    plan: LaunchablePlan,
    options?: HarnessLaunchOptions,
  ) {
    yield* controlPlane.assertCanCreateProcess(session.harness);
    const config = yield* runtimeConfig.get;
    const configOptions = config.harnesses.options[session.harness];
    const started = yield* registry.startSdkExecution({
      agentSessionId: session.id,
      session: observedSession(session),
      resume: plan,
      options,
      configOptions,
    });
    yield* publishSwitched(session.id, sdkIncarnation(started.executionId), started.since);
    return started;
  });

  const replaceGuiConversation = <EPlan, EAfter = never>(input: {
    readonly agentSessionId: number;
    readonly executionId: string | null;
    readonly from?: AgentSessionInteractionOrigin | undefined;
    readonly preparePlan: (
      session: AgentSessionRow,
      control: Extract<
        Effect.Success<ReturnType<typeof readAgentControl>>,
        { readonly mode: 'gui' }
      >,
    ) => Effect.Effect<LaunchablePlan, EPlan>;
    readonly afterClose?: (
      session: AgentSessionRow,
      previousExecutionId: string | null,
    ) => Effect.Effect<void, EAfter>;
  }) =>
    lifecycle.withRestoreLock(
      { kind: 'agent_session', sessionId: input.agentSessionId },
      Effect.uninterruptible(
        Effect.gen(function* () {
          const session = yield* findAgentSessionOrFail(repository, input.agentSessionId);
          yield* assertMayCreateController(session);
          const control = yield* readAgentControl(registry, fluidcast, session);
          if (input.from !== undefined) {
            yield* assertCurrentController(session, control, input.from);
          }
          if (control.mode !== 'gui') {
            return yield* new AgentSessionError(
              'gui_mode_required',
              `Agent session ${input.agentSessionId} is not in GUI mode.`,
            );
          }
          const currentExecutionId = control.hosted?.executionId ?? null;
          if (currentExecutionId !== input.executionId) {
            return yield* Effect.logDebug('gui replace refused: controller changed').pipe(
              Effect.annotateLogs({
                agentSessionId: input.agentSessionId,
                expectedExecutionId: input.executionId,
                currentExecutionId,
              }),
              Effect.andThen(Effect.fail(interactionChanged(input.agentSessionId))),
            );
          }
          const plan = yield* input.preparePlan(session, control);
          yield* controlPlane.assertCanCreateProcess(session.harness);
          if (control.hosted !== null) {
            yield* registry.closeSdkExecution(input.agentSessionId);
          }
          return yield* Effect.gen(function* () {
            if (input.afterClose !== undefined) {
              yield* input.afterClose(session, currentExecutionId);
            }
            const generation = yield* registry.bumpGeneration(input.agentSessionId);
            const started = yield* startSdkForSession(session, plan);
            yield* publishChanged(session.id);
            return {
              executionId: started.executionId,
              generation,
            } satisfies OpenGuiSessionOutput;
          }).pipe(Effect.tapError(() => publishControllerEnded(input.agentSessionId)));
        }),
      ),
    );

  const recordVoiceHandoffFailure =
    (agentSessionId: number, keepSdkAlive: boolean) =>
    <A, R>(handoff: Effect.Effect<A, HandoffError, R>) => {
      const record = (failure: FluidcastHandoffFailure) =>
        Effect.gen(function* () {
          if (!keepSdkAlive) {
            yield* registry.closeSdkExecution(agentSessionId);
          }
          const generation = yield* registry.setVoiceOverlay(agentSessionId, {
            mode: 'fluidcast_failed',
            failure,
          });
          yield* failure.code === 'terminal_stop_failed' || keepSdkAlive
            ? publishChanged(agentSessionId)
            : publishControllerEnded(agentSessionId);
          yield* Effect.logWarning('agent session fluidcast handoff failed').pipe(
            Effect.annotateLogs({ agentSessionId, generation, ...failure }),
          );
        });
      return handoff.pipe(
        Effect.tapError((error) => record(classifyHandoffError(error))),
        Effect.tapDefect((defect) =>
          record({
            code: 'fluidcast_preparation_failed',
            diagnostic: describeOperationalCause(defect),
          }),
        ),
      );
    };

  const ensureTerminalRunning = Effect.fnUntraced(function* (session: AgentSessionRow) {
    if (isLivePty(session.activePtyProcess)) return false;
    yield* launchTerminalForSession(session, yield* planOrFail(session));
    return true;
  });

  const mapSdkStartFailureForFluidcast = (
    error: HarnessAdapterError | WorkerSetupError | HarnessLaunchBlocked,
  ): FluidcastSessionUnreadable | FluidcastStartFailed | HarnessLaunchBlocked => {
    if (error instanceof HarnessLaunchBlocked) return error;
    if (error instanceof WorkerSetupError) {
      return new FluidcastSessionUnreadable({ reason: error.reason });
    }
    switch (error.code) {
      case 'artifact_write_failed':
        return new FluidcastStartFailed({ reason: 'instrumentation_failed' });
      case 'sdk_start_timeout':
      case 'unsupported_harness':
      case 'invalid_launch_options':
        return new FluidcastStartFailed({ reason: 'session_build_failed' });
    }
  };

  const switchToFluidcast = Effect.fnUntraced(function* (
    agentSessionId: number,
    from: AgentSessionInteractionOrigin,
  ): Effect.fn.Return<SetAgentSessionInteractionModeOutput, SetInteractionModeError> {
    const session = yield* findAgentSessionOrFail(repository, agentSessionId);
    const control = yield* readAgentControl(registry, fluidcast, session);
    yield* assertCurrentController(session, control, from);
    if (control.mode === 'fluidcast') {
      return {
        mode: 'fluidcast',
        generation: control.generation,
        fluidcastSessionId: control.fluidcastSessionId,
        executionId: control.hosted?.executionId ?? null,
      };
    }
    yield* assertMayCreateController(session);
    if (fluidcast.availability !== 'ready') {
      return yield* new FluidcastUnavailable({
        reason: fluidcast.availability === 'invalid' ? 'invalid_config' : 'disabled',
      });
    }
    yield* controlPlane.assertCanCreateProcess(session.harness);
    if (!hasSdkDriver(session.harness)) {
      return yield* new FluidcastUnavailable({ reason: 'harness_unsupported' });
    }

    if (session.interfaceMode === 'gui') {
      // Zero-restart `gui -> fluidcast`: keep/reuse live `LiveSdkSession`, and on voice attach
      // failure keep the hosted `LiveSdkSession` alive in `ControllerRegistry`.
      return yield* Effect.gen(function* () {
        const existing = yield* registry.getHostedSdk(session.id);
        let live: Extract<HostedSdkExecution, { readonly status: 'live' }>;
        if (existing?.status === 'live') {
          live = existing;
        } else {
          const plan = yield* observations.resumePlan(observedSession(session));
          if (plan._tag === 'Unknown') {
            return yield* Effect.logWarning('agent session voice handoff has no resume plan').pipe(
              Effect.annotateLogs({ agentSessionId: session.id, code: plan.code }),
              Effect.andThen(
                Effect.fail(new FluidcastSessionUnreadable({ reason: 'SessionUnreadable' })),
              ),
            );
          }
          live = yield* startSdkForSession(session, plan).pipe(
            Effect.mapError(mapSdkStartFailureForFluidcast),
          );
        }
        const attached = yield* fluidcast.attach({
          agentSessionId: session.id,
          harness: session.harness,
        });
        const generation = yield* registry.setVoiceOverlay(session.id, {
          mode: 'fluidcast',
          fluidcastSessionId: attached.fluidcastSessionId,
          since: attached.since,
        });
        yield* publishChanged(session.id);
        return {
          mode: 'fluidcast' as const,
          generation,
          fluidcastSessionId: attached.fluidcastSessionId,
          executionId: live.executionId,
        };
      }).pipe(recordVoiceHandoffFailure(session.id, true));
    }

    // `terminal -> fluidcast`: stop PTY, start SDK, attach voice; on failure close orphaned SDK.
    return yield* Effect.gen(function* () {
      if (session.activePtyProcessId !== null && isLivePty(session.activePtyProcess)) {
        yield* stopTerminalForHandoff(session.id, session.activePtyProcessId);
      }
      const plan = yield* observations.resumePlan(observedSession(session));
      if (plan._tag === 'Unknown') {
        return yield* Effect.logWarning('agent session voice handoff has no resume plan').pipe(
          Effect.annotateLogs({ agentSessionId: session.id, code: plan.code }),
          Effect.andThen(
            Effect.fail(new FluidcastSessionUnreadable({ reason: 'SessionUnreadable' })),
          ),
        );
      }
      const started = yield* startSdkForSession(session, plan).pipe(
        Effect.mapError(mapSdkStartFailureForFluidcast),
      );
      const attached = yield* fluidcast.attach({
        agentSessionId: session.id,
        harness: session.harness,
      });
      const generation = yield* registry.setVoiceOverlay(session.id, {
        mode: 'fluidcast',
        fluidcastSessionId: attached.fluidcastSessionId,
        since: attached.since,
      });
      yield* publishChanged(session.id);
      return {
        mode: 'fluidcast' as const,
        generation,
        fluidcastSessionId: attached.fluidcastSessionId,
        executionId: started.executionId,
      };
    }).pipe(recordVoiceHandoffFailure(session.id, false));
  });

  const switchToGui = Effect.fnUntraced(function* (
    agentSessionId: number,
    from: AgentSessionInteractionOrigin,
    persistDefault: boolean,
  ): Effect.fn.Return<SetAgentSessionInteractionModeOutput, SetInteractionModeError> {
    const session = yield* findAgentSessionOrFail(repository, agentSessionId);
    const control = yield* readAgentControl(registry, fluidcast, session);
    yield* assertCurrentController(session, control, from);
    yield* assertMayCreateController(session);
    yield* controlPlane.assertCanCreateProcess(session.harness);
    if (!hasSdkDriver(session.harness)) {
      return yield* new AgentSessionError(
        'gui_unavailable',
        `Harness ${session.harness} does not support GUI mode.`,
      );
    }

    if (control.mode === 'gui') {
      const live =
        control.hosted?.status === 'live'
          ? control.hosted
          : yield* startSdkForSession(session, yield* planOrFail(session));
      if (control.hosted?.status !== 'live') yield* publishChanged(agentSessionId);
      if (persistDefault) yield* persistHarnessInterface(session.harness, 'gui');
      return {
        mode: 'gui',
        generation: control.generation,
        fluidcastSessionId: null,
        executionId: live.executionId,
      };
    }

    if (control.mode === 'fluidcast') {
      // Zero-restart `fluidcast -> gui` (whether started from `gui` or `terminal`).
      yield* fluidcast.detach(control.fluidcastSessionId);
      if (session.interfaceMode !== 'gui') {
        yield* repository.setInterfaceMode({ agentSessionId, interfaceMode: 'gui' });
      }
      const generation = yield* registry.clearVoiceOverlay(agentSessionId);
      const hosted = yield* registry.getHostedSdk(agentSessionId);
      const live =
        hosted?.status === 'live'
          ? hosted
          : yield* startSdkForSession(session, yield* planOrFail(session));
      if (persistDefault) yield* persistHarnessInterface(session.harness, 'gui');
      yield* publishChanged(agentSessionId);
      return {
        mode: 'gui',
        generation,
        fluidcastSessionId: null,
        executionId: live.executionId,
      };
    }

    if (control.mode === 'fluidcast_failed') {
      const existing = yield* registry.getHostedSdk(agentSessionId);
      if (existing?.status === 'live') {
        if (session.interfaceMode !== 'gui') {
          yield* repository.setInterfaceMode({ agentSessionId, interfaceMode: 'gui' });
        }
        const generation = yield* registry.clearVoiceOverlay(agentSessionId);
        if (persistDefault) yield* persistHarnessInterface(session.harness, 'gui');
        yield* publishChanged(agentSessionId);
        return {
          mode: 'gui',
          generation,
          fluidcastSessionId: null,
          executionId: existing.executionId,
        };
      }
      if (session.activePtyProcessId !== null && isLivePty(session.activePtyProcess)) {
        yield* stopTerminalForHandoff(session.id, session.activePtyProcessId);
      }
      const plan = yield* planOrFail(session);
      const started = yield* startSdkForSession(session, plan).pipe(
        Effect.tapError(() => publishControllerEnded(agentSessionId)),
      );
      if (session.interfaceMode !== 'gui') {
        yield* repository.setInterfaceMode({ agentSessionId, interfaceMode: 'gui' });
      }
      const generation = yield* registry.clearVoiceOverlay(agentSessionId);
      if (persistDefault) yield* persistHarnessInterface(session.harness, 'gui');
      yield* publishChanged(agentSessionId);
      return {
        mode: 'gui',
        generation,
        fluidcastSessionId: null,
        executionId: started.executionId,
      };
    }

    // `terminal -> gui`: stop PTY, compute fresh ResumePlan, start SDK.
    // On SDK start failure after PTY stop, keep `interface_mode = 'terminal'` (do not persist
    // `interface_mode` or `persistDefault`) and publish execution-ended so the stopped terminal
    // reflects its honest resumable state.
    if (session.activePtyProcessId !== null && isLivePty(session.activePtyProcess)) {
      yield* stopTerminalForHandoff(session.id, session.activePtyProcessId);
    }
    const plan = yield* planOrFail(session).pipe(
      Effect.tapError(() => publishControllerEnded(agentSessionId)),
    );
    const started = yield* startSdkForSession(session, plan).pipe(
      Effect.tapError(() => publishControllerEnded(agentSessionId)),
    );
    yield* repository.setInterfaceMode({ agentSessionId, interfaceMode: 'gui' });
    const generation = yield* registry.bumpGeneration(agentSessionId);
    if (persistDefault) yield* persistHarnessInterface(session.harness, 'gui');
    yield* publishChanged(agentSessionId);
    return {
      mode: 'gui',
      generation,
      fluidcastSessionId: null,
      executionId: started.executionId,
    };
  });

  const switchToTerminal = Effect.fnUntraced(function* (
    agentSessionId: number,
    from: AgentSessionInteractionOrigin,
    persistDefault: boolean,
  ): Effect.fn.Return<SetAgentSessionInteractionModeOutput, SetInteractionModeError> {
    const session = yield* findAgentSessionOrFail(repository, agentSessionId);
    const control = yield* readAgentControl(registry, fluidcast, session);
    yield* assertCurrentController(session, control, from);
    yield* assertMayCreateController(session);

    if (control.mode === 'terminal') {
      if (yield* ensureTerminalRunning(session)) yield* publishChanged(agentSessionId);
      if (persistDefault) yield* persistHarnessInterface(session.harness, 'terminal');
      return {
        mode: 'terminal',
        generation: control.generation,
        fluidcastSessionId: null,
        executionId: null,
      };
    }

    if (control.mode === 'fluidcast_failed') {
      yield* registry.closeSdkExecution(agentSessionId);
      if (session.interfaceMode !== 'terminal') {
        yield* repository.setInterfaceMode({ agentSessionId, interfaceMode: 'terminal' });
      }
      const generation = yield* registry.clearVoiceOverlay(agentSessionId);
      yield* ensureTerminalRunning(session).pipe(Effect.ensuring(publishChanged(agentSessionId)));
      if (persistDefault) yield* persistHarnessInterface(session.harness, 'terminal');
      return {
        mode: 'terminal',
        generation,
        fluidcastSessionId: null,
        executionId: null,
      };
    }

    if (control.mode === 'fluidcast') {
      // Detach voice first, then close SDK execution so `sdk-events.jsonl` flushes cleanly.
      yield* fluidcast.detach(control.fluidcastSessionId);
      yield* registry.closeSdkExecution(agentSessionId);
      if (session.interfaceMode !== 'terminal') {
        yield* repository.setInterfaceMode({ agentSessionId, interfaceMode: 'terminal' });
      }
      const generation = yield* registry.clearVoiceOverlay(agentSessionId);
      yield* Effect.gen(function* () {
        const latest = yield* findAgentSessionOrFail(repository, agentSessionId);
        yield* launchTerminalForSession(latest, yield* planOrFail(latest));
      }).pipe(Effect.tapError(() => publishControllerEnded(agentSessionId)));
      if (persistDefault) yield* persistHarnessInterface(session.harness, 'terminal');
      yield* publishChanged(agentSessionId);
      return {
        mode: 'terminal',
        generation,
        fluidcastSessionId: null,
        executionId: null,
      };
    }

    // `gui -> terminal`: close SDK execution (flushes `sdk-events.jsonl`), persist `'terminal'`, launch PTY.
    yield* registry.closeSdkExecution(agentSessionId);
    yield* repository.setInterfaceMode({ agentSessionId, interfaceMode: 'terminal' });
    const generation = yield* registry.bumpGeneration(agentSessionId);
    yield* Effect.gen(function* () {
      const latest = yield* findAgentSessionOrFail(repository, agentSessionId);
      yield* launchTerminalForSession(latest, yield* planOrFail(latest));
    }).pipe(Effect.tapError(() => publishControllerEnded(agentSessionId)));
    if (persistDefault) yield* persistHarnessInterface(session.harness, 'terminal');
    yield* publishChanged(agentSessionId);
    return {
      mode: 'terminal',
      generation,
      fluidcastSessionId: null,
      executionId: null,
    };
  });

  /** Ends the agent's current controller, detaching Fluidcast before closing `LiveSdkSession`. */
  const releaseController = (agentSessionId: number) =>
    Effect.uninterruptible(
      lifecycle.withRestoreLock(
        { kind: 'agent_session', sessionId: agentSessionId },
        Effect.gen(function* () {
          let ended = false;
          const overlay = yield* registry.getVoiceOverlay(agentSessionId);
          if (overlay?.mode === 'fluidcast') {
            yield* fluidcast.detach(overlay.fluidcastSessionId);
            yield* registry.clearVoiceOverlay(agentSessionId);
            ended = true;
          } else if (overlay?.mode === 'fluidcast_failed') {
            yield* registry.clearVoiceOverlay(agentSessionId);
            ended = true;
          }
          const hosted = yield* registry.getHostedSdk(agentSessionId);
          if (hosted !== null) {
            yield* registry.closeSdkExecution(agentSessionId);
            ended = true;
          }
          const row = yield* repository.find(agentSessionId);
          if (row !== null && row.activePtyProcessId !== null && isLivePty(row.activePtyProcess)) {
            ended =
              (yield* terminalController.stopBestEffort(agentSessionId, row.activePtyProcessId)) ||
              ended;
          }
          if (ended) yield* publishControllerEnded(agentSessionId);
        }),
      ),
    ).pipe(
      Effect.catch((error) =>
        Effect.logWarning('agent session controller not released').pipe(
          Effect.annotateLogs({ agentSessionId, reason: error._tag }),
        ),
      ),
    );

  const withRunningTerminal: AgentSessionService['Service']['withRunningTerminal'] = (
    agentSessionId,
    generation,
    use,
  ) =>
    lifecycle
      .withRestoreLock(
        { kind: 'agent_session', sessionId: agentSessionId },
        Effect.gen(function* () {
          yield* requireTerminalMode(agentSessionId, generation);
          const session = yield* findAgentSessionOrFail(repository, agentSessionId);
          return yield* use(yield* runningPtyProcessId(session));
        }),
      )
      .pipe(Effect.withSpan('AgentSessionService.withRunningTerminal'));

  const ensureActivePtyProcessUnlocked = Effect.fnUntraced(function* (
    agentSessionId: number,
    options?: AgentSessionEnsureActiveOptions,
  ) {
    yield* requireTerminalMode(agentSessionId, options?.controllerGeneration);
    const session = yield* findAgentSessionOrFail(repository, agentSessionId);
    if (options?.expectedIncarnation !== undefined) {
      return yield* expectLiveIncarnation(session, options.expectedIncarnation);
    }
    const process = session.activePtyProcess;
    const replaceEphemeralProcess = options?.replaceEphemeralProcess === true;
    const canReuseActiveProcess =
      session.activePtyProcessId &&
      !replaceEphemeralProcess &&
      (process?.status === 'running' || process?.status === 'starting');
    if (canReuseActiveProcess) {
      return session.activePtyProcessId;
    }
    return yield* launchTerminalForSession(session, yield* planOrFail(session), options);
  });

  return AgentSessionService.of({
    setInteractionMode: Effect.fn('AgentSessionService.setInteractionMode')(function* (input) {
      return yield* lifecycle.withRestoreLock(
        { kind: 'agent_session', sessionId: input.agentSessionId },
        Effect.uninterruptible<
          SetAgentSessionInteractionModeOutput,
          SetInteractionModeError,
          never
        >(
          input.mode === 'fluidcast'
            ? switchToFluidcast(input.agentSessionId, input.from)
            : input.mode === 'gui'
              ? switchToGui(input.agentSessionId, input.from, input.persistDefault === true)
              : switchToTerminal(input.agentSessionId, input.from, input.persistDefault === true),
        ),
      );
    }),
    openGuiSession: Effect.fn('AgentSessionService.openGuiSession')(function* (input) {
      return yield* lifecycle.withRestoreLock(
        { kind: 'agent_session', sessionId: input.agentSessionId },
        Effect.gen(function* () {
          const session = yield* findAgentSessionOrFail(repository, input.agentSessionId);
          yield* assertMayCreateController(session);
          const control = yield* readAgentControl(registry, fluidcast, session);
          if (control.mode !== 'gui') {
            return yield* new AgentSessionError(
              'gui_mode_required',
              `Agent session ${input.agentSessionId} is not in GUI mode.`,
            );
          }
          if (control.hosted?.status === 'live') {
            return {
              executionId: control.hosted.executionId,
              generation: control.generation,
            } satisfies OpenGuiSessionOutput;
          }
          if (control.hosted?.status === 'faulted' && input.relaunchFaulted !== true) {
            return yield* new AgentSessionError(
              'gui_session_faulted',
              `Agent session ${input.agentSessionId} GUI session faulted.`,
              { fault: control.hosted.fault },
            );
          }
          const started = yield* startSdkForSession(session, yield* planOrFail(session));
          yield* publishChanged(session.id);
          return {
            executionId: started.executionId,
            generation: control.generation,
          } satisfies OpenGuiSessionOutput;
        }),
      );
    }),
    listResumableGuiSessions: Effect.fn('AgentSessionService.listResumableGuiSessions')(
      function* (input) {
        const session = yield* findAgentSessionOrFail(repository, input.agentSessionId);
        const control = yield* readAgentControl(registry, fluidcast, session);
        if (control.mode !== 'gui') {
          return yield* new AgentSessionError(
            'gui_mode_required',
            `Agent session ${input.agentSessionId} is not in GUI mode.`,
          );
        }
        const inUse = yield* inUseNativeRefsForWorktree(session.worktreeId, session.harness);
        const sessions = yield* launchers
          .listResumableSessions({
            harness: session.harness,
            cwd: session.cwd,
            environment: launchEnvironment.userEnvironment,
            inUse,
          })
          .pipe(Effect.mapError((error) => mapResumeUnavailable(session.harness, error)));
        return { sessions } satisfies ListResumableGuiSessionsOutput;
      },
    ),
    resumeGuiSession: Effect.fn('AgentSessionService.resumeGuiSession')(function* (input) {
      return yield* replaceGuiConversation({
        agentSessionId: input.agentSessionId,
        executionId: input.executionId,
        from: input.from,
        preparePlan: (session, control) =>
          Effect.gen(function* () {
            const inUse = yield* inUseNativeRefsForWorktree(session.worktreeId, session.harness);
            const plan = yield* launchers
              .prepareResume({
                harness: session.harness,
                cwd: session.cwd,
                environment: launchEnvironment.userEnvironment,
                token: input.token,
                inUse,
              })
              .pipe(Effect.mapError((error) => mapResumeUnavailable(session.harness, error)));

            // Re-check busy/background state right before tearing down the current execution.
            // (GUI send/respond/interrupt do not take the restore lock, so this narrows the window
            // to the immediate pre-switch boundary without silently skipping on snapshot errors.)
            if (control.hosted?.status === 'live') {
              const snap = yield* control.hosted.session.snapshot.pipe(
                Effect.tapError((cause) =>
                  Effect.logWarning('GUI resume busy-check snapshot failed').pipe(
                    Effect.annotateLogs({
                      agentSessionId: session.id,
                      cause: describeOperationalCause(cause),
                    }),
                  ),
                ),
                Effect.mapError(
                  () =>
                    new GuiResumeError(
                      'gui_action_failed',
                      `Agent session ${input.agentSessionId} could not be inspected before switching.`,
                    ),
                ),
              );
              const hasRunningSpawn = snap.spawns.some((spawn) => spawn.status === 'running');
              if (
                snap.busy ||
                snap.activeInteraction !== null ||
                snap.backgroundTasks > 0 ||
                hasRunningSpawn ||
                snap.swarm?.working === true
              ) {
                return yield* new GuiResumeError(
                  'gui_session_busy',
                  `Agent session ${input.agentSessionId} is currently busy and cannot switch sessions mid-turn.`,
                );
              }
            }
            return plan;
          }),
      });
    }),
    resetGuiSession: Effect.fn('AgentSessionService.resetGuiSession')(function* (input: {
      readonly agentSessionId: number;
      readonly executionId: string | null;
    }) {
      return yield* replaceGuiConversation({
        agentSessionId: input.agentSessionId,
        executionId: input.executionId,
        preparePlan: () => Effect.succeed({ _tag: 'Fresh' } satisfies LaunchablePlan),
        afterClose: (session, previousExecutionId) =>
          observations.recordConversationReset({
            agentSessionId: session.id,
            sdkExecutionId: previousExecutionId,
          }),
      });
    }),
    releaseControllers: (agentSessionIds) =>
      Effect.forEach(agentSessionIds, releaseController, {
        concurrency: 'unbounded',
        discard: true,
      }).pipe(Effect.withSpan('AgentSessionService.releaseControllers')),
    holdWorktreesForDeletion: (worktreeIds) =>
      registry.holdForDeletion(worktreeIds.map((worktreeId) => ({ worktreeId }))),
    holdProjectForDeletion: (projectId) => registry.holdForDeletion([{ projectId }]),
    startFresh: Effect.fn('AgentSessionService.startFresh')(function* (input) {
      yield* controlPlane.assertCanCreateProcess(input.harness);
      const config = yield* runtimeConfig.get;
      const interfaceMode: HarnessInterface = hasSdkDriver(input.harness)
        ? config.harnesses.interfaces[input.harness]
        : 'terminal';
      const agentSessionId = yield* repository.create({
        worktreeId: input.worktreeId,
        harness: input.harness,
        cwd: input.cwd,
        interfaceMode,
      });
      yield* publishChanged(agentSessionId);
      return { agentSessionId };
    }),
    get: Effect.fn('AgentSessionService.get')(function* (agentSessionId) {
      return yield* findAgentSessionOrFail(repository, agentSessionId);
    }),
    ensureActivePtyProcess: Effect.fn('AgentSessionService.ensureActivePtyProcess')(
      function* (agentSessionId, options) {
        return yield* lifecycle.withRestoreLock(
          { kind: 'agent_session', sessionId: agentSessionId },
          ensureActivePtyProcessUnlocked(agentSessionId, options),
        );
      },
    ),
    ensureActiveExecution: Effect.fn('AgentSessionService.ensureActiveExecution')(
      function* (agentSessionId, options) {
        return yield* lifecycle.withRestoreLock(
          { kind: 'agent_session', sessionId: agentSessionId },
          Effect.gen(function* () {
            const session = yield* findAgentSessionOrFail(repository, agentSessionId);
            const control = yield* readAgentControl(registry, fluidcast, session);
            if (control.mode === 'fluidcast' || control.mode === 'fluidcast_failed') {
              return yield* notInTerminalMode(agentSessionId, control.mode);
            }
            if (
              options?.controllerGeneration !== undefined &&
              options.controllerGeneration !== control.generation
            ) {
              return yield* interactionChanged(agentSessionId);
            }
            if (session.interfaceMode === 'gui') {
              if (control.mode === 'gui' && control.hosted?.status === 'live') {
                return {
                  kind: 'sdk',
                  executionId: control.hosted.executionId,
                  incarnation: `sdk:${control.hosted.executionId}` as const,
                } satisfies ActiveExecutionRef;
              }
              if (
                control.mode === 'gui' &&
                control.hosted?.status === 'faulted' &&
                options?.relaunchFaulted !== true
              ) {
                return yield* new AgentSessionError(
                  'gui_session_faulted',
                  `Agent session ${agentSessionId} GUI session faulted.`,
                  { fault: control.hosted.fault },
                );
              }
              const started = yield* startSdkForSession(
                session,
                yield* planOrFail(session),
                options,
              );
              yield* publishChanged(session.id);
              return {
                kind: 'sdk',
                executionId: started.executionId,
                incarnation: `sdk:${started.executionId}` as const,
              } satisfies ActiveExecutionRef;
            }
            const ptyProcessId = yield* ensureActivePtyProcessUnlocked(agentSessionId, options);
            return {
              kind: 'pty',
              ptyProcessId,
              incarnation: `pty:${ptyProcessId}` as const,
            } satisfies ActiveExecutionRef;
          }),
        );
      },
    ),
    stopUnlessPlaced: Effect.fn('AgentSessionService.stopUnlessPlaced')(function* (input) {
      return yield* lifecycle.withRestoreLock(
        { kind: 'agent_session', sessionId: input.agentSessionId },
        Effect.gen(function* () {
          const placement = yield* repository.findPlacement(input.agentSessionId);
          if (placement) return { kind: 'placed', ...placement } as const;
          if (input.execution.kind === 'sdk') {
            const hosted = yield* registry.getHostedSdk(input.agentSessionId);
            if (hosted?.executionId === input.execution.executionId) {
              yield* registry.closeSdkExecution(input.agentSessionId);
              yield* publishControllerEnded(input.agentSessionId);
            }
            return { kind: 'stopped' } as const;
          }
          const stopped = yield* pty
            .terminate({ ptyProcessId: input.execution.ptyProcessId, gracefulTimeoutMs: 1_000 })
            .pipe(Effect.result);
          return Result.isSuccess(stopped)
            ? ({ kind: 'stopped' } as const)
            : ({ kind: 'stop_failed', cause: stopped.failure } as const);
        }),
      );
    }),
    requireTerminalMode,
    requireGuiSession: Effect.fn('AgentSessionService.requireGuiSession')(function* (
      agentSessionId: number,
    ) {
      const session = yield* findAgentSessionOrFail(repository, agentSessionId);
      const control = yield* readAgentControl(registry, fluidcast, session);
      if (control.mode !== 'gui') {
        return yield* new AgentSessionError(
          'gui_mode_required',
          `Agent session ${agentSessionId} is not in GUI mode (current controller: ${control.mode}).`,
        );
      }
      if (control.hosted === null) {
        return yield* new AgentSessionError(
          'gui_session_not_live',
          `Agent session ${agentSessionId} does not have a live GUI session.`,
        );
      }
      if (control.hosted.status === 'faulted') {
        return yield* new AgentSessionError(
          'gui_session_faulted',
          `Agent session ${agentSessionId} GUI session faulted.`,
          { fault: control.hosted.fault },
        );
      }
      return control.hosted.session;
    }),
    withRunningTerminal,
    isControllerLive: Effect.fn('AgentSessionService.isControllerLive')(function* (agentSessionId) {
      const session = yield* findAgentSessionOrFail(repository, agentSessionId);
      const control = yield* readAgentControl(registry, fluidcast, session);
      return isControllerLiveForSession(session, control);
    }),
    getStatus: Effect.fn('AgentSessionService.getStatus')(function* (input) {
      return yield* getAgentSessionStatus({ repository, registry, fluidcast, observations }, input);
    }),
    list: Effect.fn('AgentSessionService.list')(function* (query) {
      return yield* listAgentSessions({ repository, registry, fluidcast, observations }, query);
    }),
    sendPrompt: Effect.fn('AgentSessionService.sendPrompt')(function* (input) {
      const session = yield* findAgentSessionOrFail(repository, input.agentSessionId);
      const normalized = normalizePromptForHarness(session.harness, {
        prompt: input.prompt,
        modifiers: input.modifiers,
      });
      if (Result.isFailure(normalized)) return yield* Effect.fail(normalized.failure);
      const control = yield* readAgentControl(registry, fluidcast, session);
      if (control.mode === 'fluidcast' || control.mode === 'fluidcast_failed') {
        return yield* agentInVoiceMode(input.agentSessionId, control.mode);
      }
      if (control.mode === 'gui') {
        if (control.hosted === null) {
          return yield* new AgentSessionError(
            'active_process_missing',
            `Agent session ${input.agentSessionId} has no live GUI session.`,
          );
        }
        if (control.hosted.status !== 'live') {
          return yield* new AgentSessionError(
            'active_process_not_running',
            `Agent session ${input.agentSessionId} GUI session is not live.`,
          );
        }
        const liveSession = control.hosted.session;
        const snapshot = yield* liveSession.snapshot.pipe(
          Effect.mapError(
            (fault: ToolFault) =>
              new AgentInputWriteError({
                agentSessionId: input.agentSessionId,
                ptyProcessId: null,
                diagnostic: fault.reason,
              }),
          ),
        );
        if (snapshot.activeInteraction !== null) {
          return yield* new PromptAdmissionError({
            agentSessionId: input.agentSessionId,
            code: 'agent_busy',
            reason: 'blocked',
            message: `Cannot send a prompt into agent session ${input.agentSessionId}: the agent is waiting on a prompt (blocked).`,
          });
        }
        if (snapshot.busy) {
          return yield* new PromptAdmissionError({
            agentSessionId: input.agentSessionId,
            code: 'agent_busy',
            reason: 'working',
            message: `Cannot send a prompt into agent session ${input.agentSessionId}: the agent is working (working).`,
          });
        }
        const isLoneCompactCommand =
          normalized.success.modifiers.length === 1 &&
          normalized.success.modifiers[0]?.kind === 'command' &&
          normalized.success.modifiers[0]?.name === 'compact';
        if (isLoneCompactCommand) {
          const instructions = normalized.success.text;
          const receipt = yield* liveSession
            .compact({
              id: randomUUID(),
              ...(instructions !== undefined && instructions.length > 0 ? { instructions } : {}),
              asPromptTurn: true,
            })
            .pipe(
              Effect.catchTags({
                CompactRefused: (error) =>
                  Effect.fail(
                    new PromptInputError({
                      reason: 'invalid_modifier',
                      message: error.diagnostic,
                    }),
                  ),
                ToolFault: (fault: ToolFault) =>
                  Effect.fail(
                    new AgentInputWriteError({
                      agentSessionId: input.agentSessionId,
                      ptyProcessId: null,
                      diagnostic: fault.reason,
                    }),
                  ),
              }),
            );
          return { agentSessionId: input.agentSessionId, sentAt: receipt.acceptedAt };
        }
        const receipt = yield* liveSession
          .send({
            id: randomUUID(),
            prompt: normalized.success.text ?? '',
            modifiers: normalized.success.modifiers.map((modifier) => ({ name: modifier.name })),
            delivery: 'send',
          })
          .pipe(
            Effect.mapError(
              (fault: ToolFault) =>
                new AgentInputWriteError({
                  agentSessionId: input.agentSessionId,
                  ptyProcessId: null,
                  diagnostic: fault.reason,
                }),
            ),
          );
        return { agentSessionId: input.agentSessionId, sentAt: receipt.acceptedAt };
      }
      const nowMs = yield* Clock.currentTimeMillis;
      const admitted = yield* admitPrompt(
        { agents: { withRunningTerminal }, observations, pty },
        {
          agentSessionId: input.agentSessionId,
          generation: control.generation,
          harness: session.harness,
          cwd: session.cwd,
          prompt: normalized.success,
          deadline: nowMs + (input.readyTimeoutMs ?? defaultSendReadyTimeoutMs),
        },
      ).pipe(
        Effect.catchTags({
          AgentSessionError: (error) =>
            error.code === 'not_in_terminal_mode'
              ? Effect.fail(interactionChanged(input.agentSessionId))
              : Effect.fail(error),
          PtyServiceError: (error) => mapPtyInputFailure(input.agentSessionId, error),
          PtyWriteError: (error) => mapPtyInputFailure(input.agentSessionId, error),
          PtyResizeError: (error) => mapPtyInputFailure(input.agentSessionId, error),
        }),
      );
      return { agentSessionId: input.agentSessionId, sentAt: admitted.sentAt };
    }),
    readConversation: Effect.fn('AgentSessionService.readConversation')(function* (input) {
      return yield* readAgentSessionConversation({ repository, observations }, input);
    }),
    interrupt: Effect.fn('AgentSessionService.interrupt')(function* (agentSessionId) {
      const session = yield* findAgentSessionOrFail(repository, agentSessionId);
      const control = yield* readAgentControl(registry, fluidcast, session);
      if (control.mode === 'fluidcast' || control.mode === 'fluidcast_failed') {
        return yield* agentInVoiceMode(agentSessionId, control.mode);
      }
      if (control.mode === 'gui') {
        if (control.hosted === null) {
          return yield* new AgentSessionError(
            'active_process_missing',
            `Agent session ${agentSessionId} has no live GUI session.`,
          );
        }
        if (control.hosted.status !== 'live') {
          return yield* new AgentSessionError(
            'active_process_not_running',
            `Agent session ${agentSessionId} GUI session is not live.`,
          );
        }
        yield* control.hosted.session.interrupt.pipe(
          Effect.mapError(
            (fault: ToolFault) =>
              new AgentInputWriteError({
                agentSessionId,
                ptyProcessId: null,
                diagnostic: fault.reason,
              }),
          ),
        );
        return { agentSessionId, interrupted: true as const };
      }
      yield* interruptTerminal<AgentSessionError>(
        { agents: { withRunningTerminal }, pty },
        { agentSessionId, generation: control.generation, harness: session.harness },
      ).pipe(
        Effect.catchTags({
          AgentSessionError: (error) =>
            error.code === 'not_in_terminal_mode'
              ? Effect.fail(interactionChanged(agentSessionId))
              : Effect.fail(error),
          PtyServiceError: (error) => mapPtyInputFailure(agentSessionId, error),
          PtyWriteError: (error) => mapPtyInputFailure(agentSessionId, error),
          PtyResizeError: (error) => mapPtyInputFailure(agentSessionId, error),
        }),
      );
      return { agentSessionId, interrupted: true as const };
    }),
  });
});

export class AgentSessionService extends Context.Service<
  AgentSessionService,
  {
    readonly startFresh: (input: {
      readonly worktreeId: number;
      readonly harness: AgentHarness;
      readonly cwd: string;
    }) => Effect.Effect<{ readonly agentSessionId: number }, DatabaseError | HarnessLaunchBlocked>;
    readonly get: (
      agentSessionId: number,
    ) => Effect.Effect<AgentSessionRow, DatabaseError | AgentSessionError>;
    readonly ensureActivePtyProcess: (
      agentSessionId: number,
      options?: AgentSessionEnsureActiveOptions,
    ) => Effect.Effect<
      number,
      | DatabaseError
      | AgentSessionError
      | PtyLaunchError
      | HarnessAdapterError
      | HarnessLaunchBlocked
    >;
    readonly ensureActiveExecution: (
      agentSessionId: number,
      options?: AgentSessionEnsureActiveOptions,
    ) => Effect.Effect<ActiveExecutionRef, EnsureActiveExecutionError>;
    readonly openGuiSession: (input: {
      readonly agentSessionId: number;
      readonly relaunchFaulted?: boolean | undefined;
    }) => Effect.Effect<OpenGuiSessionOutput, OpenGuiSessionError>;
    readonly listResumableGuiSessions: (input: {
      readonly agentSessionId: number;
    }) => Effect.Effect<
      ListResumableGuiSessionsOutput,
      DatabaseError | AgentSessionError | GuiResumeError
    >;
    readonly resumeGuiSession: (input: {
      readonly agentSessionId: number;
      readonly token: string;
      readonly from: AgentSessionInteractionOrigin;
      readonly executionId: string | null;
    }) => Effect.Effect<ResumeGuiSessionOutput, OpenGuiSessionError | GuiResumeError>;
    readonly resetGuiSession: (input: {
      readonly agentSessionId: number;
      readonly executionId: string | null;
    }) => Effect.Effect<OpenGuiSessionOutput, ResetGuiSessionError>;
    readonly requireTerminalMode: (
      agentSessionId: number,
      expectedGeneration?: number,
    ) => Effect.Effect<number, DatabaseError | AgentSessionError>;
    readonly requireGuiSession: (
      agentSessionId: number,
    ) => Effect.Effect<LiveSdkSession, DatabaseError | AgentSessionError>;
    readonly withRunningTerminal: <A, E, R>(
      agentSessionId: number,
      generation: number,
      use: (ptyProcessId: number) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | DatabaseError | AgentSessionError, R>;
    readonly isControllerLive: (
      agentSessionId: number,
    ) => Effect.Effect<boolean, DatabaseError | AgentSessionError>;
    readonly getStatus: (input: {
      readonly agentSessionId: number;
      readonly since?: string | undefined;
    }) => Effect.Effect<AgentSessionStatusOutput, DatabaseError | AgentSessionError>;
    readonly list: (
      query: ListAgentSessionsQuery,
    ) => Effect.Effect<readonly AgentSessionSummary[], DatabaseError>;
    readonly sendPrompt: (input: {
      readonly agentSessionId: number;
      readonly prompt?: string | undefined;
      readonly modifiers?: readonly PromptModifier[] | undefined;
      readonly readyTimeoutMs?: number | undefined;
    }) => Effect.Effect<SendAgentPromptOutput, SendAgentPromptError>;
    readonly readConversation: (input: {
      readonly agentSessionId: number;
      readonly query: AgentSessionConversationQuery;
    }) => Effect.Effect<AgentSessionConversationOutput, ReadAgentConversationError>;
    readonly interrupt: (
      agentSessionId: number,
    ) => Effect.Effect<InterruptAgentSessionOutput, InterruptAgentSessionError>;
    readonly stopUnlessPlaced: (input: {
      readonly agentSessionId: number;
      readonly execution: ActiveExecutionRef;
    }) => Effect.Effect<StopUnlessPlacedOutcome, DatabaseError>;
    readonly setInteractionMode: (input: {
      readonly agentSessionId: number;
      readonly mode: AgentSessionInteractionMode;
      readonly from: AgentSessionInteractionOrigin;
      readonly persistDefault?: boolean | undefined;
    }) => Effect.Effect<SetAgentSessionInteractionModeOutput, SetInteractionModeError>;
    readonly releaseControllers: (agentSessionIds: ReadonlyArray<number>) => Effect.Effect<void>;
    readonly holdWorktreesForDeletion: (
      worktreeIds: ReadonlyArray<number>,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly holdProjectForDeletion: (projectId: number) => Effect.Effect<void, never, Scope.Scope>;
  }
>()('isagi/runtime/environment/AgentSessionService') {
  static readonly layerNoDeps = Layer.effect(AgentSessionService, make);
  static readonly layer = AgentSessionService.layerNoDeps.pipe(
    Layer.provide([
      AgentObservations.layer,
      AgentSessionRepository.layer,
      ControllerRegistry.layer,
      FluidcastSessions.layer,
      HarnessControlPlane.layer,
      HarnessLaunchers.layer,
      InternalEvents.layer,
      LaunchEnvironment.layer,
      PtyService.layer,
      SessionLifecycle.layer,
      TerminalController.layer,
    ]),
  );
}

function expectLiveIncarnation(session: AgentSessionRow, expected: Incarnation) {
  return session.activePtyProcessId !== null &&
    isLivePty(session.activePtyProcess) &&
    ptyIncarnation(session.activePtyProcessId) === expected
    ? Effect.succeed(session.activePtyProcessId)
    : Effect.fail(
        new AgentSessionError(
          'process_incarnation_stale',
          `Agent session ${session.id} is no longer running ${expected}.`,
        ),
      );
}

type HandoffError =
  | AgentTerminalStopFailed
  | FluidcastUnavailable
  | FluidcastSessionUnreadable
  | FluidcastStartFailed
  | HarnessLaunchBlocked
  | DatabaseError
  | AgentSessionError;

function classifyHandoffError(error: HandoffError): FluidcastHandoffFailure {
  switch (error._tag) {
    case 'AgentTerminalStopFailed':
      return { code: 'terminal_stop_failed', diagnostic: error.diagnostic };
    case 'FluidcastSessionUnreadable':
      return { code: 'fluidcast_session_unreadable', reason: error.reason };
    case 'FluidcastStartFailed':
      return { code: 'fluidcast_start_failed', reason: error.reason };
    case 'FluidcastUnavailable':
    case 'HarnessLaunchBlocked':
    case 'DatabaseError':
    case 'AgentSessionError':
      return { code: 'fluidcast_preparation_failed', diagnostic: describeOperationalCause(error) };
  }
}

function runningPtyProcessId(session: AgentSessionRow) {
  if (!session.activePtyProcessId || !session.activePtyProcess)
    return Effect.fail(
      new AgentSessionError(
        'active_process_missing',
        `Agent session ${session.id} has no active PTY process.`,
      ),
    );
  if (session.activePtyProcess.status !== 'running')
    return Effect.fail(
      new AgentSessionError(
        'active_process_not_running',
        `Agent session ${session.id} active process is not running.`,
      ),
    );
  return Effect.succeed(session.activePtyProcessId);
}

function isLivePty(process: AgentSessionRow['activePtyProcess']) {
  return process?.status === 'starting' || process?.status === 'running';
}

function observedSession(session: AgentSessionRow): ObservedSession {
  return { id: session.id, harness: session.harness, cwd: session.cwd };
}

function unknownPlanError(
  agentSessionId: number,
  code: 'harness_metadata_missing' | 'harness_metadata_invalid',
) {
  return code === 'harness_metadata_missing'
    ? new AgentSessionError(
        code,
        `Agent session ${agentSessionId} cannot be restored because harness metadata is missing.`,
      )
    : new AgentSessionError(
        code,
        `Agent session ${agentSessionId} cannot be restored because harness metadata is invalid.`,
      );
}
