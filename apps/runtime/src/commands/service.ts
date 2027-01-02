import { Context, Duration, Effect, Fiber, FiberSet, Layer, Result, Stream } from 'effect';

import {
  commandLogsDefaultTail,
  type CommandActionOutput,
  type CommandLogMetadataOutput,
  type CommandLogsOutput,
  type CommandStatus,
  type CommandSummary,
  type DeleteCommandOutput,
  type WorktreeCommandsOutput,
} from '@isagi/shared/contracts';

import { describeOperationalCause } from '../platform/diagnostics/index.js';
import {
  InternalEvents,
  nextRuntimeEventEnvelope,
  RuntimeEvents,
} from '../platform/events/index.js';
import { EntityLock } from '../platform/locks/index.js';
import { LoopbackPortProbe } from '../platform/net/index.js';
import type { DatabaseError } from '../platform/persistence/index.js';
import { normalizeWorktreeCommandConfig, ProjectRepository } from '../projects/index.js';
import { PtyService } from '../pty-processes/index.js';
import { loadEffectiveWorktreeCommandCatalog } from './catalog.js';
import {
  cleanupCommandIncarnations,
  reconcileCommandsAtBoot,
  type CommandConvergenceDependencies,
} from './convergence.js';
import { CommandError, type CommandServiceError } from './errors.js';
import { makeCommandLauncher } from './launch.js';
import { makeCommandLifecycle } from './lifecycle.js';
import {
  terminalCommandOutcomeForPtyRow,
  terminalPtyFactsForRow,
  type CommandRunDiagnosticInput,
  type CommandStopCause,
  type CommandStopResult,
  type TerminalRunStatus,
} from './outcomes.js';
import {
  CommandRepository,
  type CommandFinalizeResult,
  type CommandStateRow,
} from './repository.js';
import { CommandSettings } from './settings.js';
import { buildCommandSummary } from './summary.js';
import {
  commandActionOutput,
  loadCommandTarget,
  resolveReadableCommand,
  resolveStoppableCommand,
} from './targets.js';

const commandLogsMaxBytes = 256 * 1024;

export function sliceCommandLogLines(
  excerpt: string | null,
  byteTruncated: boolean,
  requestedTail: number,
): { readonly lines: readonly string[]; readonly truncated: boolean } {
  if (excerpt === null || excerpt.length === 0) return { lines: [], truncated: false };
  const normalized = excerpt.replace(/\r\n/g, '\n');
  const withoutTrailing = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized;
  let allLines = withoutTrailing.split('\n');
  // When the 256 KiB byte cap cut into the middle of a file, drop the potentially partial leading line
  // unless the entire window is one single unbroken line (preserve that line rather than returning []).
  if (byteTruncated && allLines.length > 1) {
    allLines = allLines.slice(1);
  }
  const lineTruncated = allLines.length > requestedTail;
  const lines = lineTruncated ? allLines.slice(-requestedTail) : allLines;
  return { lines, truncated: byteTruncated || lineTruncated };
}

type PtyCommandEvent =
  | {
      readonly type: 'pty_process_exited';
      readonly ptyProcessId: number;
      readonly exitCode: number | null;
      readonly signal: string | null;
    }
  | {
      readonly type: 'pty_process_failed';
      readonly ptyProcessId: number;
      readonly statusReason: string | null;
    }
  | {
      readonly type: 'pty_process_killed';
      readonly ptyProcessId: number;
      readonly statusReason: string | null;
    };

const make = Effect.gen(function* () {
  const projectRepository = yield* ProjectRepository;
  const commandRepository = yield* CommandRepository;
  const pty = yield* PtyService;
  const portProbe = yield* LoopbackPortProbe;
  const publicEvents = yield* RuntimeEvents;
  const internalEvents = yield* InternalEvents;
  const settings = yield* CommandSettings;
  const entityLock = yield* EntityLock;

  const commandKey = (input: { readonly worktreeId: number; readonly commandName: string }) =>
    `${input.worktreeId}:${input.commandName}`;
  // Tracks active stops so a concurrent `--force` stop/restart can immediately cut short an
  // in-flight graceful wait while the first stop keeps ownership of its outcome and stop cause.
  const inFlightStops = new Set<string>();
  const inFlightStopPtyIds = new Map<string, number>();
  const pendingForceEscalations = new Set<string>();

  const escalateInFlightStop = Effect.fnUntraced(function* (input: {
    readonly worktreeId: number;
    readonly commandName: string;
  }) {
    const key = commandKey(input);
    const activePtyId = inFlightStopPtyIds.get(key);
    if (activePtyId !== undefined) {
      yield* pty.escalateTermination({ ptyProcessId: activePtyId });
      return;
    }
    if (inFlightStops.has(key)) {
      pendingForceEscalations.add(key);
    }
  });

  // One mutex per (worktree, command) so concurrent run/stop/restart/lifecycle actions on the same command serialize,
  // while different commands stay parallel. The shared `EntityLock` owns the semaphores (interruption-safe: an aborted
  // request releases its permit on the way out); commands take no lock-held witness yet.
  const withCommandLock = <A, E, R>(
    input: { readonly worktreeId: number; readonly commandName: string },
    effect: Effect.Effect<A, E, R>,
  ) =>
    entityLock.withLock(
      { kind: 'command', worktreeId: input.worktreeId, commandName: input.commandName },
      () => effect,
    );

  const publishCommandChanged = (worktreeId: number, commandName: string, status: CommandStatus) =>
    publicEvents.publish({
      ...nextRuntimeEventEnvelope(),
      type: 'command_changed',
      payload: { worktreeId, commandName, status },
    });

  // The single writer of a command's terminal outcome from a live PTY
  // incarnation: one transaction completes the run and transitions the state,
  // and the event is published after the commit and only when the state
  // actually moved. Both the synchronous stop paths and the async PTY-exit
  // reconciler funnel through here, so a late echo from a superseded process
  // finds a terminal run and a pointer that no longer names it, changes
  // nothing, and — crucially — announces nothing over the newer status.
  //
  // `runStatus` and `stateStatus` are separate because the entity and its run
  // history are separate vocabularies: they are equal for every caller today,
  // and Phase 07's deactivation stop writes run `stopped` with state
  // `suspended` through this same seam.
  //
  // Callers hold the command lock for the (worktreeId, commandName) being
  // finalized.
  const finalizeCommandRunByPty = Effect.fnUntraced(function* (input: {
    readonly worktreeId: number;
    readonly commandName: string;
    readonly ptyProcessId: number;
    readonly runStatus: TerminalRunStatus;
    readonly stateStatus: CommandStatus;
    readonly runDiagnostic?: CommandRunDiagnosticInput | null | undefined;
    readonly publishChange?: boolean | undefined;
  }) {
    const result = yield* commandRepository.finalizeRunAndStateByPty({
      worktreeId: input.worktreeId,
      commandName: input.commandName,
      ptyProcessId: input.ptyProcessId,
      runStatus: input.runStatus,
      stateStatus: input.stateStatus,
      diagnosticReason: input.runDiagnostic?.reason ?? null,
      diagnosticDetail: input.runDiagnostic?.detail ?? null,
    });
    if (result.stateTransitioned && (input.publishChange ?? true)) {
      yield* publishCommandChanged(input.worktreeId, input.commandName, input.stateStatus);
    }
    return result;
  });

  // The run-keyed sibling of the finalizer above, for the two flows whose
  // state has no pointer to guard on: a launch converging its own
  // launch-in-progress marker, and pointerless recovery converging a state
  // whose incarnation already ended. Same publish rule — only a real
  // transition is announced.
  const finalizeCommandRunByRun = Effect.fnUntraced(function* (input: {
    readonly runId: number;
    readonly worktreeId: number;
    readonly commandName: string;
    readonly runStatus: TerminalRunStatus;
    readonly stateStatus: CommandStatus;
    readonly runDiagnostic?: CommandRunDiagnosticInput | null | undefined;
  }): Effect.fn.Return<CommandFinalizeResult, DatabaseError> {
    const result = yield* commandRepository.finalizeRunAndStateByRun({
      runId: input.runId,
      worktreeId: input.worktreeId,
      commandName: input.commandName,
      runStatus: input.runStatus,
      stateStatus: input.stateStatus,
      diagnosticReason: input.runDiagnostic?.reason ?? null,
      diagnosticDetail: input.runDiagnostic?.detail ?? null,
    });
    if (result.stateTransitioned) {
      yield* publishCommandChanged(input.worktreeId, input.commandName, input.stateStatus);
    }
    return result;
  });

  // The launch flow lives in `launch.ts`; the layer keeps ownership of
  // the lock, the event bus, and every path that ends a live incarnation.
  const { runCommand } = makeCommandLauncher({
    projectRepository,
    commandRepository,
    pty,
    portProbe,
    publishCommandChanged,
    finalizeCommandRunByRun,
  });

  // Records that a stop attempt could not establish process control, without
  // claiming the command ended. Re-adoption is the right seam even though the
  // command usually already owns the incarnation: the same call repairs a
  // missing pointer, reopens a run a live process disproves, and writes the
  // diagnostic — atomically, so a partially repaired ownership can never be
  // observed. The publish carries the *unchanged* `running` status because the
  // web's log-metadata invalidation rides `command_changed`; without it a
  // background diagnostic write would stay invisible.
  const recordProcessControlFailure = Effect.fnUntraced(function* (input: {
    readonly worktreeId: number;
    readonly commandName: string;
    readonly ptyProcessId: number;
    readonly detail: string;
  }) {
    // The repair is authoritative, not best-effort: if it cannot be written
    // there is no diagnostic to find, and swallowing the fault would tell
    // the caller "the stop failed, look at the diagnostic" while nothing was
    // stored. Its `DatabaseError` propagates, and nothing is published,
    // because there is no new metadata to invalidate.
    const readopted = yield* commandRepository.readoptCommandIncarnation({
      worktreeId: input.worktreeId,
      commandName: input.commandName,
      ptyProcessId: input.ptyProcessId,
      diagnostic: { reason: 'process_control_failed', detail: input.detail },
    });
    yield* publishCommandChanged(input.worktreeId, input.commandName, readopted.state.status);
  });

  // A `running` state with no pointer owns a process nothing can currently
  // reach. It is resolved — for every stop origin, explicit Stop and Restart
  // included — through the one place that still knows which incarnation the
  // command meant: its latest run's link.
  //
  // It never fabricates an outcome. `readopted` repairs the pointer and hands
  // the caller back to its ordinary terminate flow, so a dead re-adoptee still
  // reports `already_absent` rather than being stamped `stopped` or
  // `suspended`; `converged` records the incarnation's own terminal fact; and
  // only a genuine dead end — no run, no link, or no such row — becomes
  // `failed`, which is a manufactured status and is reported as such.
  const resolvePointerlessRunningState = Effect.fnUntraced(function* (
    state: CommandStateRow,
    cause: CommandStopCause,
  ) {
    const run = yield* commandRepository.findLatestRun(state);
    const unassociated = Effect.fnUntraced(function* (runId: number | null) {
      const detail = 'No process could be associated with this command; it was marked failed.';
      if (runId === null) {
        yield* commandRepository.transitionState({
          worktreeId: state.worktreeId,
          commandName: state.commandName,
          status: 'failed',
          activePtyProcessId: null,
        });
        yield* publishCommandChanged(state.worktreeId, state.commandName, 'failed');
      } else {
        yield* finalizeCommandRunByRun({
          runId,
          worktreeId: state.worktreeId,
          commandName: state.commandName,
          runStatus: 'failed',
          stateStatus: 'failed',
          runDiagnostic: { reason: 'process_control_failed', detail },
        });
      }
      return { resolution: 'unassociated' } as const;
    });

    if (!run) return yield* unassociated(null);
    if (run.ptyProcessId === null) return yield* unassociated(run.id);

    // A read failure is not evidence of absence: propagate it rather than
    // manufacture a dead end for a process that may well be alive.
    const row = yield* pty.findProcess(run.ptyProcessId);
    if (!row) return yield* unassociated(run.id);

    // Observed after the fact, never during a launch — a persisted `failed`
    // row found here is a failure, not a failed launch.
    const terminal = terminalPtyFactsForRow(row);
    if (terminal) {
      const outcome = terminalCommandOutcomeForPtyRow(terminal, 'event');
      // A runtime interruption leaves resume intent, but only a deactivation
      // may keep it: any other stop is the user ending the command.
      const stateStatus =
        outcome.stateStatus === 'suspended' && cause !== 'deactivation'
          ? outcome.runStatus
          : outcome.stateStatus;
      yield* finalizeCommandRunByRun({
        runId: run.id,
        worktreeId: state.worktreeId,
        commandName: state.commandName,
        runStatus: outcome.runStatus,
        stateStatus,
        runDiagnostic: outcome.diagnostic,
      });
      return { resolution: 'converged', status: stateStatus } as const;
    }

    // Nonterminal: re-adopt the incarnation the run itself names. This is
    // the atomic primitive rather than a bare pointer write because
    // ownership has two halves — repairing only the pointer would leave a
    // terminal run under a live process, and the caller's stop would then
    // land its state status over a run that can no longer be completed.
    //
    // No diagnostic: nothing has failed, this is ordinary repair. Nothing
    // published either — the status did not change, and no diagnostic was
    // written for the client to refetch.
    yield* commandRepository.readoptCommandIncarnation({
      worktreeId: state.worktreeId,
      commandName: state.commandName,
      ptyProcessId: run.ptyProcessId,
    });
    return { resolution: 'readopted', ptyProcessId: run.ptyProcessId } as const;
  });

  // Resolves termination behavior in one place with explicit precedence:
  // force (immediate SIGKILL) -> explicit gracePeriodMs override -> command's
  // configured gracePeriod -> runtime default (`CommandSettings.stopGracefulTimeout`).
  const resolveStopTermination = (options: {
    readonly force?: boolean | undefined;
    readonly gracePeriodMs?: number | undefined;
    readonly configuredGracePeriodMs?: number | null | undefined;
  }) => ({
    gracefulTimeoutMs:
      options.gracePeriodMs ??
      options.configuredGracePeriodMs ??
      Duration.toMillis(settings.stopGracefulTimeout),
    ...(options.force ? { force: true } : {}),
  });

  // The one implementation of the stop matrix. Every stop origin — the API,
  // Restart, the deactivation pass, preDelete, and the delete/prune sweeps —
  // reaches this function with an explicit cause, because the cause is the
  // only thing that distinguishes "the user stopped this" from "Isagi stopped
  // this while leaving the worktree, and intends to bring it back".
  //
  // Suspension is minted at exactly one point below: an affirmative
  // `terminated_live` under cause `deactivation`.
  //
  // The caller holds the command lock.
  const stopResolvedCommand = Effect.fnUntraced(function* (
    input: { readonly worktreeId: number; readonly commandName: string },
    state: CommandStateRow | null,
    options: {
      readonly cause: CommandStopCause;
      readonly suppressChangedEvent?: boolean | undefined;
      readonly gracePeriodMs?: number | undefined;
      readonly configuredGracePeriodMs?: number | null | undefined;
      readonly force?: boolean | undefined;
    },
  ): Effect.fn.Return<CommandStopResult, CommandServiceError> {
    if (!state) return { status: 'idle', resolution: 'unchanged' } as const;

    if (state.status === 'suspended') {
      // A repeated deactivation must preserve the intent it created; only a
      // person clears it. No run and no PTY are touched — a suspended
      // command has no live incarnation by construction.
      if (options.cause === 'deactivation') {
        return { status: 'suspended', resolution: 'unchanged' } as const;
      }
      yield* commandRepository.transitionState({
        worktreeId: input.worktreeId,
        commandName: input.commandName,
        status: 'stopped',
        activePtyProcessId: null,
      });
      if (!options.suppressChangedEvent) {
        yield* publishCommandChanged(input.worktreeId, input.commandName, 'stopped');
      }
      return { status: 'stopped', resolution: 'stopped' } as const;
    }

    if (state.status !== 'running') {
      return { status: state.status, resolution: 'unchanged' } as const;
    }

    let ptyProcessId = state.activePtyProcessId;
    if (ptyProcessId === null) {
      const resolved = yield* resolvePointerlessRunningState(state, options.cause);
      if (resolved.resolution === 'converged') {
        return { status: resolved.status, resolution: 'converged' } as const;
      }
      if (resolved.resolution === 'unassociated') {
        return { status: 'failed', resolution: 'unassociated' } as const;
      }
      ptyProcessId = resolved.ptyProcessId;
    }

    const key = commandKey(input);
    const force = Boolean(options.force || pendingForceEscalations.delete(key));
    const termination = resolveStopTermination({ ...options, force });
    inFlightStopPtyIds.set(key, ptyProcessId);
    const terminate = yield* pty
      .terminate({
        ptyProcessId,
        ...termination,
      })
      .pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (inFlightStopPtyIds.get(key) === ptyProcessId) {
              inFlightStopPtyIds.delete(key);
            }
          }),
        ),
        Effect.result,
      );
    if (Result.isFailure(terminate)) {
      // No terminal evidence at all: the command stays truthfully
      // `running`, carrying a diagnostic that says so, and the failure
      // still reaches the caller — explicit Stop reports it, worktree
      // teardown fails closed, and the deactivation pass logs and continues.
      yield* recordProcessControlFailure({
        worktreeId: input.worktreeId,
        commandName: input.commandName,
        ptyProcessId,
        detail: processControlFailureDetail(
          options.cause,
          describeOperationalCause(terminate.failure),
        ),
      }).pipe(
        // The repair failing is the error the caller will see, so the
        // termination failure would otherwise be lost here. It is the only
        // path where that happens.
        Effect.tapError(() =>
          Effect.logWarning('Command stop could not record its process-control failure').pipe(
            Effect.annotateLogs({
              worktreeId: input.worktreeId,
              commandName: input.commandName,
              terminationFailure: describeOperationalCause(terminate.failure),
            }),
          ),
        ),
      );
      return yield* new CommandError({
        code: 'command_action_failed',
        message: `Could not stop command ${input.commandName}.`,
        worktreeId: input.worktreeId,
        commandName: input.commandName,
        cause: terminate.failure,
      });
    }

    // Nothing was there to stop, so this call caused nothing and binds no
    // cause: an independent exit is not a suspension, and a `stopped` that
    // never happened would be a lie. The incarnation's real terminal fact —
    // a captured exit, or the poller's verdict — owns the outcome and
    // reconciles the command when it durably lands.
    if (terminate.success === 'already_absent') {
      return { status: state.status, resolution: 'unchanged' } as const;
    }

    const stateStatus = options.cause === 'deactivation' ? 'suspended' : 'stopped';
    const result = yield* finalizeCommandRunByPty({
      worktreeId: input.worktreeId,
      commandName: input.commandName,
      ptyProcessId,
      runStatus: 'stopped',
      stateStatus,
      publishChange: !options.suppressChangedEvent,
    });
    // The guard rejected the transition (the pointer moved on under a lock
    // we hold — out-of-model), so this attempt changed no entity status and
    // must not be counted as one.
    if (!result.stateTransitioned) {
      return {
        status: result.state?.status ?? state.status,
        resolution: 'unchanged',
      } as const;
    }
    return {
      status: stateStatus,
      resolution: stateStatus === 'suspended' ? 'suspended' : 'stopped',
    } as const;
  });

  const trackInFlightStop = <A, E, R>(
    input: { readonly worktreeId: number; readonly commandName: string },
    effect: Effect.Effect<A, E, R>,
  ) => {
    const key = commandKey(input);
    return Effect.sync(() => {
      inFlightStops.add(key);
    }).pipe(
      Effect.andThen(effect),
      Effect.ensuring(
        Effect.sync(() => {
          inFlightStops.delete(key);
          pendingForceEscalations.delete(key);
        }),
      ),
    );
  };

  // Stop a command the user named: the target is resolved first so an unknown
  // name still fails as `command_not_found`, and the result is shaped as an
  // action output.
  const stopCommand = Effect.fnUntraced(function* (
    input: { readonly worktreeId: number; readonly commandName: string },
    options: {
      readonly cause: CommandStopCause;
      readonly suppressChangedEvent?: boolean | undefined;
      readonly gracePeriodMs?: number | undefined;
      readonly force?: boolean | undefined;
    },
  ) {
    return yield* trackInFlightStop(
      input,
      Effect.gen(function* () {
        const target = yield* resolveStoppableCommand(projectRepository, commandRepository, input);
        const state = yield* commandRepository.findState(input);
        const result = yield* stopResolvedCommand(input, state, {
          ...options,
          configuredGracePeriodMs: target.gracePeriodMs,
        });
        return commandActionOutput(target, result.status, state?.resolvedPorts ?? null);
      }),
    );
  });

  // Stop a command by its durable state alone — no config lookup, no action
  // output. This is the primitive the worktree passes use: the command may
  // have been removed from config, or its config may no longer parse, and the
  // runtime still has to be able to stop the process it owns.
  const stopManagedCommand = Effect.fnUntraced(function* (
    input: { readonly worktreeId: number; readonly commandName: string },
    options: {
      readonly cause: CommandStopCause;
      readonly configuredGracePeriodMs?: number | null | undefined;
    },
  ) {
    return yield* trackInFlightStop(
      input,
      Effect.gen(function* () {
        const state = yield* commandRepository.findState(input);
        return yield* stopResolvedCommand(input, state, options);
      }),
    );
  });

  // Boot convergence and the deletion audit share one process-accounting
  // module; the layer keeps ownership of the lock, the bus, and the finalizer
  // it hands them.
  const convergenceDependencies: CommandConvergenceDependencies = {
    commandRepository,
    pty,
    publishCommandChanged,
    finalizeCommandRunByRun,
    withLock: withCommandLock,
  };

  // The worktree-level passes — postCreate, deactivation, activation,
  // preDelete, and the teardown sweep — live in `lifecycle.ts`. They
  // receive the capabilities they need rather than resolving anything of their
  // own, so this layer stays the one place that names the command lock and owns the bus.
  const lifecycle = makeCommandLifecycle({
    projectRepository,
    commandRepository,
    runCommand,
    stopCommand,
    stopManagedCommand,
    cleanupIncarnations: (input) => cleanupCommandIncarnations(convergenceDependencies, input),
    withLock: withCommandLock,
  });

  const reconcilePtyProcessEvent = Effect.fnUntraced(function* (event: PtyCommandEvent) {
    const outcome = terminalCommandOutcomeForPtyRow(
      event.type === 'pty_process_exited'
        ? { status: 'exited', exitCode: event.exitCode }
        : {
            status: event.type === 'pty_process_killed' ? 'killed' : 'failed',
            statusReason: event.statusReason,
          },
      'event',
    );
    // Find the owning command without the lock to derive the lock key, then
    // finalize under the lock so we serialize against in-flight run/stop. A
    // superseded (already-pruned) run resolves to null and we skip.
    const run = yield* commandRepository.findRunByPtyProcess(event.ptyProcessId);
    if (!run) return;
    yield* withCommandLock(
      { worktreeId: run.worktreeId, commandName: run.commandName },
      finalizeCommandRunByPty({
        worktreeId: run.worktreeId,
        commandName: run.commandName,
        ptyProcessId: event.ptyProcessId,
        runStatus: outcome.runStatus,
        stateStatus: outcome.stateStatus,
        runDiagnostic: outcome.diagnostic,
      }),
    );
  });

  // Startup process accounting. Runs here — after the PTY layer's own startup
  // reconciliation, before the event subscriber and startup activation exist —
  // because every conclusion it draws about a command depends on first
  // establishing what happened to that command's processes. It is a
  // construction-time internal with no production caller outside this block.
  yield* reconcileCommandsAtBoot(convergenceDependencies).pipe(
    Effect.catch((error) =>
      Effect.logWarning('Command boot convergence failed').pipe(
        Effect.annotateLogs({ cause: describeOperationalCause(error) }),
      ),
    ),
  );

  const processEvents = yield* internalEvents.subscribe([
    'pty_process_exited',
    'pty_process_failed',
    'pty_process_killed',
    'worktree_activation_change',
  ]);
  const logEventError = (error: CommandServiceError) =>
    Effect.logWarning('Command process event reconciliation failed').pipe(
      Effect.annotateLogs({ cause: describeOperationalCause(error) }),
    );
  // PTY-exit reconciliations and restarts outlive the event/request that started them; both sets
  // are owned by this layer's scope so runtime shutdown interrupts and joins them cleanly.
  const reconciliations = yield* FiberSet.make<void, never>();
  const restarts = yield* FiberSet.make<CommandActionOutput, CommandServiceError>();
  yield* processEvents.pipe(
    Stream.runForEach((event) => {
      // Activation changes stay inline so consecutive worktree switches keep
      // their deactivate-then-activate ordering.
      if (event.type === 'worktree_activation_change') {
        return lifecycle
          .applyActivationLifecycle({
            previousWorktreeId: event.previousWorktreeId,
            nextWorktreeId: event.nextWorktreeId,
            cause: event.cause,
          })
          .pipe(Effect.catch(logEventError));
      }
      // Fork so a PTY-exit event for a command whose lock is currently
      // held (e.g. by an in-flight restart's graceful terminate) cannot
      // stall reconciliation of other commands' events behind it in the
      // queue. The per-command lock still serializes same-command work.
      return FiberSet.run(
        reconciliations,
        reconcilePtyProcessEvent(event).pipe(Effect.catch(logEventError)),
      ).pipe(Effect.asVoid);
    }),
    Effect.forkScoped,
  );

  // Registered LAST so it runs FIRST when CommandService's scope closes (LIFO), before Effect
  // waits on in-flight deactivation, reconciliation, or restart fibers. Escalating active graceful
  // waits lets every stop finish its SIGKILL + survivor sweep immediately so PtyService's shutdown
  // sweep still runs inside the desktop's 3s stopGrace budget.
  yield* Effect.addFinalizer(() => pty.escalateAllTerminations);

  const readLogMetadata = Effect.fn('CommandService.readLogMetadata')(function* (input: {
    readonly worktreeId: number;
    readonly commandName: string;
  }) {
    yield* resolveReadableCommand(projectRepository, commandRepository, input);
    const state = yield* commandRepository.findState(input);
    const run = yield* commandRepository.findLatestRun(input);
    return {
      worktreeId: input.worktreeId,
      commandName: input.commandName,
      status: state?.status ?? 'idle',
      latestRun: run
        ? {
            id: run.id,
            startedAt: run.startedAt,
            completedAt: run.completedAt,
            status: run.status,
            ptyProcessId: run.ptyProcessId,
            hasPtyProcess: run.ptyProcessId !== null,
            diagnostic: run.diagnosticReason
              ? {
                  reason: run.diagnosticReason,
                  detail: run.diagnosticDetail,
                }
              : null,
          }
        : null,
    } satisfies CommandLogMetadataOutput;
  });

  return CommandService.of({
    listForWorktree: Effect.fn('CommandService.listForWorktree')(function* (worktreeId) {
      const target = yield* loadCommandTarget(projectRepository, worktreeId);
      const catalog = yield* loadEffectiveWorktreeCommandCatalog(commandRepository, {
        worktreeId: target.worktree.id,
        worktreeRootPath: target.worktree.path,
      });

      const states = yield* commandRepository.listStatesForWorktree(worktreeId);
      const stateByName = new Map(states.map((state) => [state.commandName, state]));
      const summarize = (name: string) => {
        const state = stateByName.get(name);
        return buildCommandSummary({
          name,
          status: state?.status ?? 'idle',
          resolvedPorts: state?.resolvedPorts ?? null,
        });
      };

      const temporarySummaries = [
        ...catalog.temporaryCommands.map((command) => summarize(command.name)),
        ...[...catalog.invalidTemporaryCommands.keys()].map((name) => {
          const state = stateByName.get(name);
          const running = state?.status === 'running';
          return buildCommandSummary({
            name,
            status: running ? 'running' : 'failed',
            resolvedPorts: running ? (state.resolvedPorts ?? null) : null,
          });
        }),
      ];

      if (catalog.status === 'config_error') {
        return {
          status: 'config_error',
          worktreeId,
          diagnostic: catalog.diagnostic,
          temporaryCommands: temporarySummaries,
          managedCommands: commandStatesNeedingAttention(
            states.filter(
              (state) =>
                !catalog.temporaryNames.has(state.commandName) &&
                !catalog.invalidTemporaryCommands.has(state.commandName),
            ),
          ),
        } satisfies WorktreeCommandsOutput;
      }

      return {
        status: 'configured',
        worktreeId,
        commands: catalog.configuredCommands.map((command) => summarize(command.name)),
        temporaryCommands: temporarySummaries,
        removedCommands: commandStatesNeedingAttention(
          states.filter(
            (state) =>
              !catalog.byName.has(state.commandName) &&
              !catalog.invalidTemporaryCommands.has(state.commandName),
          ),
        ),
      } satisfies WorktreeCommandsOutput;
    }),
    readLogMetadata,
    readLogs: Effect.fn('CommandService.readLogs')(function* (input) {
      const metadata = yield* readLogMetadata({
        worktreeId: input.worktreeId,
        commandName: input.commandName,
      });
      const requestedTail = input.tail ?? commandLogsDefaultTail;
      if (metadata.latestRun === null || metadata.latestRun.ptyProcessId === null) {
        return {
          ...metadata,
          lines: [],
          truncated: false,
        } satisfies CommandLogsOutput;
      }
      const tail = yield* pty
        .readLogTail({
          ptyProcessId: metadata.latestRun.ptyProcessId,
          maxBytes: commandLogsMaxBytes,
        })
        .pipe(
          Effect.catchTag('PtyServiceError', (error) =>
            error.code === 'session_not_found'
              ? Effect.succeed({ excerpt: null, truncated: false, totalBytes: null })
              : Effect.fail(
                  new CommandError({
                    code: 'command_action_failed',
                    message: error.message,
                    worktreeId: input.worktreeId,
                    commandName: input.commandName,
                    cause: error,
                  }),
                ),
          ),
        );
      const sliced = sliceCommandLogLines(tail.excerpt, tail.truncated, requestedTail);
      return {
        ...metadata,
        lines: sliced.lines,
        truncated: sliced.truncated,
      } satisfies CommandLogsOutput;
    }),
    run: Effect.fn('CommandService.run')(function* (input) {
      return yield* withCommandLock(input, runCommand(input));
    }),
    spawn: Effect.fn('CommandService.spawn')(function* (input) {
      if (input.commandName.trim() !== input.commandName || input.commandName.length === 0) {
        return yield* Effect.fail(
          new CommandError({
            code: 'command_config_invalid',
            message: 'config.name must not be empty or have leading or trailing whitespace.',
            worktreeId: input.worktreeId,
            commandName: input.commandName,
          }),
        );
      }
      if (
        'name' in input.config &&
        input.config.name !== undefined &&
        input.config.name !== input.commandName
      ) {
        return yield* Effect.fail(
          new CommandError({
            code: 'command_config_invalid',
            message: `config.name "${String(input.config.name)}" does not match commandName "${input.commandName}".`,
            worktreeId: input.worktreeId,
            commandName: input.commandName,
          }),
        );
      }
      return yield* withCommandLock(
        { worktreeId: input.worktreeId, commandName: input.commandName },
        Effect.gen(function* () {
          const target = yield* loadCommandTarget(projectRepository, input.worktreeId);
          const catalog = yield* loadEffectiveWorktreeCommandCatalog(commandRepository, {
            worktreeId: target.worktree.id,
            worktreeRootPath: target.worktree.path,
          });

          if (catalog.configuredNames.has(input.commandName)) {
            return yield* Effect.fail(
              new CommandError({
                code: 'command_already_exists',
                message: `Command "${input.commandName}" already exists in .isagi/config.yaml. Choose a different name (for example, append a short hex suffix), or use run/restart on the existing command.`,
                worktreeId: input.worktreeId,
                commandName: input.commandName,
              }),
            );
          }

          const existingTemporary = yield* commandRepository.findTemporaryCommand({
            worktreeId: input.worktreeId,
            commandName: input.commandName,
          });
          if (existingTemporary) {
            const invalidReason = catalog.invalidTemporaryCommands.get(input.commandName);
            return yield* Effect.fail(
              new CommandError({
                code: 'command_already_exists',
                message:
                  invalidReason !== undefined
                    ? `Temporary command "${input.commandName}" already exists in this worktree with an invalid stored definition (${invalidReason}). Choose a different name (for example, append a short hex suffix).`
                    : `Temporary command "${input.commandName}" already exists in this worktree. Choose a different name (for example, append a short hex suffix), or use run/restart on the existing command.`,
                worktreeId: input.worktreeId,
                commandName: input.commandName,
              }),
            );
          }

          const existingState = yield* commandRepository.findState({
            worktreeId: input.worktreeId,
            commandName: input.commandName,
          });
          if (
            existingState &&
            (existingState.status === 'running' || existingState.status === 'suspended')
          ) {
            return yield* Effect.fail(
              new CommandError({
                code: 'command_already_exists',
                message: `Command "${input.commandName}" is still ${existingState.status} from a removed config entry. Stop it first, or choose a different name (for example, append a short hex suffix).`,
                worktreeId: input.worktreeId,
                commandName: input.commandName,
              }),
            );
          }

          const candidateConfig: Readonly<Record<string, unknown>> = {
            ...input.config,
            name: input.commandName,
          };
          const normalized = normalizeWorktreeCommandConfig(candidateConfig, {
            worktreeRootPath: target.worktree.path,
            field: 'config',
          });
          if (!normalized.ok) {
            return yield* Effect.fail(
              new CommandError({
                code: 'command_config_invalid',
                message: normalized.message,
                worktreeId: input.worktreeId,
                commandName: input.commandName,
              }),
            );
          }

          yield* commandRepository.createTemporaryCommand({
            worktreeId: input.worktreeId,
            commandName: normalized.command.name,
            configJson: JSON.stringify(candidateConfig),
          });

          return yield* runCommand({
            worktreeId: input.worktreeId,
            commandName: normalized.command.name,
          });
        }),
      );
    }),
    stop: Effect.fn('CommandService.stop')(function* (input) {
      if (input.force) {
        yield* escalateInFlightStop(input);
      }
      return yield* withCommandLock(
        input,
        stopCommand(input, {
          cause: 'user',
          gracePeriodMs: input.gracePeriodMs,
          force: input.force,
        }),
      );
    }),
    restart: Effect.fn('CommandService.restart')(function* (input) {
      if (input.force) {
        yield* escalateInFlightStop(input);
      }
      // Run inside the service-owned `restarts` FiberSet so a client disconnect during a long
      // graceful stop cannot cut the restart in half and leave the command stopped.
      const fiber = yield* FiberSet.run(
        restarts,
        withCommandLock(
          input,
          stopCommand(input, {
            cause: 'user',
            suppressChangedEvent: true,
            gracePeriodMs: input.gracePeriodMs,
            force: input.force,
          }).pipe(Effect.andThen(runCommand(input))),
        ),
      );
      return yield* Fiber.join(fiber);
    }),
    delete: Effect.fn('CommandService.delete')(function* (input) {
      return yield* withCommandLock(
        input,
        Effect.gen(function* () {
          const target = yield* loadCommandTarget(projectRepository, input.worktreeId);
          const catalog = yield* loadEffectiveWorktreeCommandCatalog(commandRepository, {
            worktreeId: target.worktree.id,
            worktreeRootPath: target.worktree.path,
          });
          // State and runs are keyed by name alone, so while the config is unreadable a temporary
          // command may be shadowing a configured one and deleting it could erase that one's state.
          if (catalog.status === 'config_error') {
            return yield* new CommandError({
              code: 'command_config_invalid',
              message: catalog.diagnostic.message,
              worktreeId: input.worktreeId,
              commandName: input.commandName,
            });
          }
          // Only what the runtime itself defines can be deleted. A temporary command shadowed by
          // `.isagi/config.yaml` is excluded: its state now belongs to the configured command.
          if (
            !catalog.temporaryNames.has(input.commandName) &&
            !catalog.invalidTemporaryCommands.has(input.commandName)
          ) {
            return yield* new CommandError({
              code: 'command_not_found',
              message: `Temporary command ${input.commandName} was not found.`,
              worktreeId: input.worktreeId,
              commandName: input.commandName,
            });
          }
          const state = yield* commandRepository.findState(input);
          if (state?.status === 'running') {
            return yield* new CommandError({
              code: 'command_running',
              message: `Command ${input.commandName} is still running. Stop it before deleting it.`,
              worktreeId: input.worktreeId,
              commandName: input.commandName,
            });
          }
          yield* commandRepository.deleteTemporaryCommand(input);
          yield* publicEvents.publish({
            ...nextRuntimeEventEnvelope(),
            type: 'command_deleted',
            payload: { worktreeId: input.worktreeId, commandName: input.commandName },
          });
          return { worktreeId: input.worktreeId, commandName: input.commandName };
        }),
      );
    }),
    runPostCreateLifecycle: Effect.fn('CommandService.runPostCreateLifecycle')(function* (input) {
      yield* lifecycle.runPostCreateLifecycle(input.worktreeId);
    }),
    cleanupBeforeWorktreeDelete: Effect.fn('CommandService.cleanupBeforeWorktreeDelete')(
      function* (input) {
        yield* lifecycle.stopPreDeleteCommands(input.worktreeId);
        yield* lifecycle.stopAllManagedCommands(input.worktreeId);
        // Stops act on what the runtime believes; the audit acts on what the
        // database still points at. Only the second can conclude that no
        // observable process survives the cascade.
        yield* lifecycle.auditWorktreeCommandIncarnations(input.worktreeId);
      },
    ),
    cleanupBeforeWorktreePrune: Effect.fn('CommandService.cleanupBeforeWorktreePrune')(
      function* (input) {
        yield* lifecycle.stopAllManagedCommands(input.worktreeId);
        yield* lifecycle.auditWorktreeCommandIncarnations(input.worktreeId);
      },
    ),
  });
});

export class CommandService extends Context.Service<
  CommandService,
  {
    readonly listForWorktree: (
      worktreeId: number,
    ) => Effect.Effect<WorktreeCommandsOutput, CommandServiceError>;
    readonly readLogMetadata: (input: {
      readonly worktreeId: number;
      readonly commandName: string;
    }) => Effect.Effect<CommandLogMetadataOutput, CommandServiceError>;
    readonly readLogs: (input: {
      readonly worktreeId: number;
      readonly commandName: string;
      readonly tail?: number | undefined;
    }) => Effect.Effect<CommandLogsOutput, CommandServiceError>;
    readonly run: (input: {
      readonly worktreeId: number;
      readonly commandName: string;
    }) => Effect.Effect<CommandActionOutput, CommandServiceError>;
    readonly spawn: (input: {
      readonly worktreeId: number;
      readonly commandName: string;
      readonly config: Readonly<Record<string, unknown>>;
    }) => Effect.Effect<CommandActionOutput, CommandServiceError>;
    readonly stop: (input: {
      readonly worktreeId: number;
      readonly commandName: string;
      readonly gracePeriodMs?: number | undefined;
      readonly force?: boolean | undefined;
    }) => Effect.Effect<CommandActionOutput, CommandServiceError>;
    readonly restart: (input: {
      readonly worktreeId: number;
      readonly commandName: string;
      readonly gracePeriodMs?: number | undefined;
      readonly force?: boolean | undefined;
    }) => Effect.Effect<CommandActionOutput, CommandServiceError>;
    readonly delete: (input: {
      readonly worktreeId: number;
      readonly commandName: string;
    }) => Effect.Effect<DeleteCommandOutput, CommandServiceError>;
    readonly runPostCreateLifecycle: (input: {
      readonly worktreeId: number;
    }) => Effect.Effect<void, never>;
    readonly cleanupBeforeWorktreeDelete: (input: {
      readonly worktreeId: number;
    }) => Effect.Effect<void, CommandServiceError>;
    readonly cleanupBeforeWorktreePrune: (input: {
      readonly worktreeId: number;
    }) => Effect.Effect<void, CommandServiceError>;
  }
>()('isagi/runtime/commands/CommandService') {
  static readonly layerNoDeps = Layer.effect(CommandService, make);
  static readonly layer = CommandService.layerNoDeps.pipe(
    Layer.provide([
      CommandRepository.layer,
      EntityLock.layer,
      InternalEvents.layer,
      LoopbackPortProbe.layer,
      ProjectRepository.layer,
      PtyService.layer,
      RuntimeEvents.layer,
    ]),
  );
}

// Which durable states keep a command visible in the removed/managed
// projections. `suspended` belongs here: it is an intent the user can act on —
// resume it, or clear it with Stop — and hiding it would make a command that is
// waiting to come back look like one that is gone.
function commandStatesNeedingAttention(states: readonly CommandStateRow[]): CommandSummary[] {
  return states
    .filter(
      (state) =>
        state.status === 'running' || state.status === 'failed' || state.status === 'suspended',
    )
    .map((state) =>
      buildCommandSummary({
        name: state.commandName,
        status: state.status,
        resolvedPorts: state.resolvedPorts,
      }),
    );
}

// Runtime-authored diagnostic detail, chosen by why the stop happened: a user
// who pressed Stop already knows what they asked for, while a command stopped by
// a worktree switch has to say so or the diagnostic reads as an unexplained
// failure. `CommandStopCause` decides only this and the suspension question —
// the deletion audit writes its own cleanup-specific wording at its own call
// site rather than widening the cause.
function processControlFailureDetail(cause: CommandStopCause, message: string) {
  return cause === 'deactivation'
    ? `Could not stop the process while leaving the worktree: ${message}`
    : `Could not stop the process: ${message}`;
}
