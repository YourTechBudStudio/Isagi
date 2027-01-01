import { mkdirSync } from 'node:fs';

import {
  Cause,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  FiberMap,
  Layer,
  Queue,
  Result,
  Scope,
  Stream,
} from 'effect';

import type { PtyStreamOutputMessageSet } from '@isagi/shared/contracts';

import { InternalEvents } from '../platform/events/index.js';
import { runPeriodically } from '../platform/fibers/index.js';
import { DataDirectory, DatabaseError } from '../platform/persistence/index.js';
import { RuntimeConfig } from '../runtime-config/index.js';
import { PtyBackendCatalog } from './backend.js';
import { PtyForegroundState } from './foreground-state.js';
import { LaunchEnvironment } from './launch-environment.js';
import { PtyRepository } from './repository.js';
import {
  requireActiveAttachment,
  type ActiveAttachment,
  type PtyAttachmentMode,
} from './service/attachments.js';
import { decodeBackendRef } from './service/backend-ref.js';
import {
  cleanupPtyProcess,
  type PtyCleanupDependencies,
  type PtyProcessCleanupError,
  type PtyProcessCleanupOutcome,
} from './service/cleanup.js';
import { transitionProcessAndPublish } from './service/events.js';
import { collectPtyGarbage } from './service/gc.js';
import { allocateLaunch, type PtyLaunchDependencies } from './service/launch.js';
import {
  isExitPending,
  isRowReserved,
  skipReservedRow,
  type DurablePtyTerminationReason,
  type PtyPendingExits,
  type PtyReservations,
} from './service/lifecycle.js';
import {
  readPtyLogTail,
  replayBytesForProcess,
  replayProcessLog,
  reportOrphanPtyLogs,
  type PtyLogTail,
} from './service/logs.js';
import type { ProgramStatusCapture, ProgramStatusSnapshot } from './service/program-status.js';
import { makePersistenceRetry } from './service/retry.js';
import type { TerminalQueryFilter } from './service/terminal-queries.js';
import {
  terminatePtyProcess,
  terminatePtyProcesses,
  type PtyTerminateOutcome,
} from './service/termination.js';
import { PtyProcessSettings } from './settings.js';
import type { PtyProcessRecord, PtyProcessRow, PtyTeardownError } from './types.js';
import {
  PtyKillError,
  PtyResizeError,
  PtyServiceError,
  PtyTerminationInProgressError,
  PtyWriteError,
  type LaunchPtyProcessInput,
  type PtyOutputMessage,
  type PtyProcessAllocation,
  type PtyProcessLaunchMetadata,
} from './types.js';

/**
 * The SIGTERM grace each live node-pty incarnation gets when the runtime shuts down. The whole sweep shares it, and it
 * stays well inside the desktop's stop budget (`stopGrace`, 3 s before it SIGKILLs the runtime) so the runtime, not
 * that SIGKILL, ends its own PTYs and records them as `runtime_shutdown`.
 */
export const SHUTDOWN_GRACEFUL_TIMEOUT_MS = 1_000;

const defaultCols = 100;
const defaultRows = 30;

// Allocation is the only fallible public stage of a launch: `start` has an
// empty expected-error channel and the composed `launch` inherits allocation's.
export type PtyLaunchError = DatabaseError;
export type PtyAttachError = DatabaseError | PtyServiceError;
export type PtyInputError = DatabaseError | PtyServiceError | PtyWriteError | PtyResizeError;
export type PtyKillProcessError =
  | DatabaseError
  | PtyServiceError
  | PtyKillError
  | PtyTerminationInProgressError;
export type PtyCleanupProcessError = PtyProcessCleanupError;

/**
 * A websocket's hold on a process. It lasts as long as the scope `attach` ran in; `detach` ends it earlier (a
 * displaced attachment, a termination), and is idempotent.
 */
export interface PtyAttachment {
  readonly session: PtyProcessRecord;
  readonly attachmentId: symbol | null;
  readonly replayBytes: number | null;
  readonly live: boolean;
  readonly detach: Effect.Effect<void, never>;
}

export interface PtyAttachmentPlan {
  readonly session: PtyProcessRecord;
  readonly replayBytes: number | null;
  readonly live: boolean;
}

const make = Effect.gen(function* () {
  const repository = yield* PtyRepository;
  const catalog = yield* PtyBackendCatalog;
  const foreground = yield* PtyForegroundState;
  const directory = yield* DataDirectory;
  const eventBus = yield* InternalEvents;
  const launchEnvironment = yield* LaunchEnvironment;
  const settings = yield* PtyProcessSettings;
  const config = yield* RuntimeConfig;
  const activeAttachments = new Map<number, ActiveAttachment>();
  // Each live process's terminal-query filter: launch registers it, the process's supervisor removes it when the
  // incarnation ends, and attach switches its state-query forwarding (see `service/terminal-queries.ts`).
  const terminalQueryFilters = new Map<number, TerminalQueryFilter>();
  // Each live process's OSC 7501 capture, when its launch asked for one; registered and removed with its filter.
  const programStatusCaptures = new Map<number, ProgramStatusCapture>();
  const pendingAttachments = new Set<number>();
  const pinnedPtyProcessIds = new Set<number>();
  // Two windows, one bundle: a termination attempt and a pending launch can
  // legitimately hold the same row at once during cancellation cleanup.
  const reservations: PtyReservations = { terminations: new Map(), launches: new Map() };

  // Acquisition order is the reverse of release order:
  //   retry (drained last, while the repository is still open) -> supervisors -> shutdown sweep -> periodic loops
  //   (stopped first).
  const retry = yield* makePersistenceRetry;
  const pendingExits: PtyPendingExits = {
    supervisors: yield* FiberMap.make<number, void, never>(),
    deferredWrites: new Set(),
  };

  mkdirSync(directory.paths.sessionsPath, { recursive: true });
  yield* reportOrphanPtyLogs(repository, directory.paths.sessionsPath);
  yield* reconcilePersistedProcesses(repository, catalog, eventBus, reservations, pendingExits, {
    startup: true,
  });
  const collectGarbage = collectPtyGarbage(repository, catalog, directory.paths.sessionsPath, {
    pinnedPtyProcessIds,
    pendingLaunches: reservations.launches,
    pendingExits,
  });
  yield* collectGarbage;

  // The cleanup flow needs the same process-truth capabilities termination
  // does; bundling them keeps the call site from re-listing six fields.
  const cleanupDependencies: PtyCleanupDependencies = {
    repository,
    catalog,
    eventBus,
    activeAttachments,
    terminations: reservations.terminations,
    pendingExits,
    retry,
  };

  const launchDependencies: PtyLaunchDependencies = {
    repository,
    catalog,
    eventBus,
    foreground,
    retry,
    pendingExits,
    reservations,
    activeAttachments,
    sessionsPath: directory.paths.sessionsPath,
    launchEnvironment,
    config,
    terminalQueryFilters,
    programStatusCaptures,
  };

  let shuttingDown = false;

  const terminateWithReason = (
    ptyProcessId: number,
    reason: DurablePtyTerminationReason,
    options?: {
      readonly gracefulTimeoutMs?: number | undefined;
      readonly force?: boolean | undefined;
    },
  ) =>
    terminatePtyProcess({
      repository,
      catalog,
      eventBus,
      activeAttachments,
      terminations: reservations.terminations,
      retry,
      ptyProcessId,
      reason,
      gracefulTimeoutMs: options?.gracefulTimeoutMs,
      // Once shutdown escalation has fired, any new non-shutdown stop skips its grace immediately
      // so a termination reserved in the shutdown window cannot block teardown.
      force: options?.force || (reason !== 'runtime_shutdown' && shuttingDown),
    });

  // Runs while the supervisors still consume exits, before they are interrupted: detach every websocket, then end
  // every live incarnation as a `runtime_shutdown`. Every incarnation is terminated at once under one shared
  // grace, so the sweep takes one grace however many PTYs are live and finishes inside the desktop's stop budget.
  // Best effort per row: an already-dead incarnation is an `already_absent` that commits nothing false, and a genuine
  // control failure is logged and leaves the row running for the next startup reconciliation to classify honestly.
  // Deferred writes the sweep hands to `retry` are drained after it.
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      const sessions = yield* repository
        .listProcesses({ statuses: ['starting', 'running'] })
        .pipe(Effect.orElseSucceed(() => []));
      for (const active of [...activeAttachments.values()]) yield* active.release;
      activeAttachments.clear();
      yield* terminatePtyProcesses(
        (input) =>
          terminateWithReason(input.ptyProcessId, 'runtime_shutdown', {
            gracefulTimeoutMs: input.gracefulTimeoutMs,
          }),
        {
          failurePolicy: 'best_effort',
          gracefulTimeoutMs: SHUTDOWN_GRACEFUL_TIMEOUT_MS,
          operation: 'runtime_shutdown',
          ptyProcessIds: sessions.map((session) => session.id),
        },
      ).pipe(Effect.ignore);
    }),
  );

  yield* runPeriodically(
    'PTY status polling',
    settings.statusPollInterval,
    reconcilePersistedProcesses(repository, catalog, eventBus, reservations, pendingExits, {
      startup: false,
    }),
  );
  yield* runPeriodically('PTY GC', settings.garbageCollectionInterval, collectGarbage);

  const terminate: PtyService['Service']['terminate'] = Effect.fn('PtyService.terminate')(
    function* (input) {
      return yield* terminateWithReason(input.ptyProcessId, 'user_requested', {
        gracefulTimeoutMs: input.gracefulTimeoutMs,
        force: input.force,
      });
    },
  );

  return PtyService.of({
    launch: Effect.fn('PtyService.launch')(function* (input) {
      yield* Effect.logInfo('PTY process launch starting').pipe(
        Effect.annotateLogs({ command: input.command, cwd: input.cwd }),
      );
      // The scoped releaser covers the never-started case — including an
      // interruption landing between acquisition and `start` — and is a
      // no-op once `start` has begun.
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const allocation = yield* Effect.acquireRelease(
            allocateLaunch(launchDependencies, input),
            (acquired) => acquired.abandon,
          );
          return yield* allocation.start;
        }),
      );
    }),
    allocateLaunch: Effect.fn('PtyService.allocateLaunch')(function* (input) {
      return yield* allocateLaunch(launchDependencies, input);
    }),
    getAttachmentPlan: Effect.fn('PtyService.getAttachmentPlan')(function* (input) {
      return yield* getAttachmentPlan(repository, input.ptyProcessId);
    }),
    attach: Effect.fn('PtyService.attach')(function* (input) {
      return yield* attachToProcess(
        repository,
        catalog,
        eventBus,
        activeAttachments,
        pendingAttachments,
        terminalQueryFilters,
        reservations,
        pendingExits,
        input,
      );
    }),
    replay: Effect.fn('PtyService.replay')(function* (input) {
      return yield* replayProcess(input);
    }),
    write: Effect.fn('PtyService.write')(function* (input) {
      const active = yield* requireActiveAttachment(
        activeAttachments,
        input.ptyProcessId,
        input.attachmentId,
      );
      yield* active.attachment.write(input.data);
    }),
    writeInput: Effect.fn('PtyService.writeInput')(function* (input) {
      const plan = yield* getAttachmentPlan(repository, input.ptyProcessId);
      if (!plan.live) {
        return yield* new PtyServiceError({
          code: 'session_not_running',
          message: `PTY process ${input.ptyProcessId} is not running.`,
          ptyProcessId: input.ptyProcessId,
        });
      }
      const ref = yield* decodeBackendRef(plan.session);
      const backend = yield* catalog.forBackend(plan.session.backend);
      yield* backend.writeInput({ ref, data: input.data, ifCaptureAt: input.ifCaptureAt });
    }),
    programStatusSnapshot: (input) =>
      Effect.sync(() => programStatusCaptures.get(input.ptyProcessId)?.snapshot() ?? null),
    resize: Effect.fn('PtyService.resize')(function* (input) {
      const active = yield* requireActiveAttachment(
        activeAttachments,
        input.ptyProcessId,
        input.attachmentId,
      );
      yield* active.attachment.resize({ cols: input.cols, rows: input.rows });
    }),
    kill: Effect.fn('PtyService.kill')(function* (input) {
      return yield* terminateWithReason(input.ptyProcessId, 'user_requested');
    }),
    terminate,
    escalateTermination: Effect.fn('PtyService.escalateTermination')(function* (input) {
      const termination = reservations.terminations.get(input.ptyProcessId);
      if (!termination) return false;
      yield* Deferred.succeed(termination.escalate, undefined);
      return true;
    }),
    escalateAllTerminations: Effect.fn('PtyService.escalateAllTerminations')(function* () {
      shuttingDown = true;
      for (const termination of reservations.terminations.values()) {
        yield* Deferred.succeed(termination.escalate, undefined);
      }
    })(),
    terminateMany: Effect.fn('PtyService.terminateMany')(function* (input) {
      return yield* terminatePtyProcesses(terminate, input);
    }),
    findProcess: Effect.fn('PtyService.findProcess')(function* (ptyProcessId) {
      return yield* repository.findProcess(ptyProcessId);
    }),
    cleanupProcess: Effect.fn('PtyService.cleanupProcess')(function* (input) {
      return yield* cleanupPtyProcess(cleanupDependencies, input);
    }),
    pin: Effect.fn('PtyService.pin')((input) =>
      Effect.sync(() => {
        pinnedPtyProcessIds.add(input.ptyProcessId);
      }),
    ),
    unpin: Effect.fn('PtyService.unpin')((input) =>
      Effect.sync(() => {
        pinnedPtyProcessIds.delete(input.ptyProcessId);
      }),
    ),
    isPinned: Effect.fn('PtyService.isPinned')((input) =>
      Effect.sync(() => pinnedPtyProcessIds.has(input.ptyProcessId)),
    ),
    readLogTail: Effect.fn('PtyService.readLogTail')(function* (input) {
      // A caller-side bug, not an operational failure: the only caller
      // passes a fixed constant. Clamping would hide it, and a tagged
      // member would widen this channel for a case that cannot occur.
      if (!Number.isSafeInteger(input.maxBytes) || input.maxBytes < 0) {
        return yield* Effect.die(new RangeError('maxBytes must be a non-negative safe integer'));
      }
      const session = yield* repository.findProcess(input.ptyProcessId);
      // A process that never existed is not a process that retained nothing.
      if (!session) {
        return yield* new PtyServiceError({
          code: 'session_not_found',
          message: `PTY process ${input.ptyProcessId} was not found.`,
          ptyProcessId: input.ptyProcessId,
        });
      }
      return yield* readPtyLogTail({
        logPath: session.logPath,
        logMode: session.logMode,
        maxBytes: input.maxBytes,
      });
    }),
  });
});

interface PtyServiceShape {
  readonly launch: (
    input: LaunchPtyProcessInput,
  ) => Effect.Effect<PtyProcessLaunchMetadata, PtyLaunchError>;
  // Durable PTY metadata before any process exists, so a caller can persist
  // ownership pre-spawn. Acquire it with
  // `Effect.acquireRelease(allocateLaunch(input), a => a.abandon)`; `launch` is
  // exactly this followed by `start`.
  readonly allocateLaunch: (
    input: LaunchPtyProcessInput,
  ) => Effect.Effect<PtyProcessAllocation, PtyLaunchError>;
  readonly getAttachmentPlan: (input: {
    readonly ptyProcessId: number;
  }) => Effect.Effect<PtyAttachmentPlan, PtyAttachError>;
  /**
   * Attaches to a live process for as long as the caller's scope stays open: its output and exit go to `send`, in
   * order, until that scope closes or the attachment's `detach` runs. A process that is not live yields a non-live
   * attachment.
   */
  readonly attach: (input: {
    readonly ptyProcessId: number;
    readonly mode: PtyAttachmentMode;
    readonly supersede?: boolean | undefined;
    readonly displace?:
      | ((attachment: PtyAttachment) => Effect.Effect<void, never> | undefined)
      | undefined;
    readonly send: (message: PtyStreamOutputMessageSet) => void;
  }) => Effect.Effect<PtyAttachment, PtyAttachError, Scope.Scope>;
  readonly replay: (input: {
    readonly session: PtyProcessRecord;
    readonly bytes: number | null;
    readonly send: (message: PtyStreamOutputMessageSet) => void;
  }) => Effect.Effect<void, PtyAttachError>;
  readonly write: (input: {
    readonly ptyProcessId: number;
    readonly attachmentId: symbol | null;
    readonly data: string;
  }) => Effect.Effect<void, PtyInputError>;
  /**
   * Writes to a running process without an attachment. With `ifCaptureAt`, writes only while the process's
   * program-status capture is still at that snapshot; otherwise fails with `PtyWriteError` `capture_advanced`.
   */
  readonly writeInput: (input: {
    readonly ptyProcessId: number;
    readonly data: string;
    readonly ifCaptureAt?: ProgramStatusSnapshot | undefined;
  }) => Effect.Effect<void, PtyInputError>;
  /** The live process's program-status capture position, or null when it has none or is no longer live. */
  readonly programStatusSnapshot: (input: {
    readonly ptyProcessId: number;
  }) => Effect.Effect<ProgramStatusSnapshot | null>;
  readonly resize: (input: {
    readonly ptyProcessId: number;
    readonly attachmentId: symbol | null;
    readonly cols: number;
    readonly rows: number;
  }) => Effect.Effect<void, PtyInputError>;
  // Resolves to what the attempt actually did, so a caller that owns a stop
  // cause can bind it only to an affirmative kill.
  readonly kill: (input: {
    readonly ptyProcessId: number;
  }) => Effect.Effect<PtyTerminateOutcome, PtyKillProcessError>;
  readonly terminate: (input: {
    readonly ptyProcessId: number;
    readonly gracefulTimeoutMs: number;
    readonly force?: boolean | undefined;
  }) => Effect.Effect<PtyTerminateOutcome, PtyKillProcessError>;
  /**
   * Cuts short an in-flight graceful termination for `ptyProcessId`, if one is currently reserved,
   * so the original attempt immediately escalates to SIGKILL while keeping ownership of its outcome.
   */
  readonly escalateTermination: (input: {
    readonly ptyProcessId: number;
  }) => Effect.Effect<boolean>;
  /** Cuts short every in-flight graceful termination so runtime shutdown finishes inside its stop budget. */
  readonly escalateAllTerminations: Effect.Effect<void>;
  /**
   * Terminates several processes concurrently for an owner tearing down its durable entities.
   * Each failure is logged; `required` then fails with `PtyTeardownError` naming every process it
   * could not stop, `best_effort` succeeds.
   */
  readonly terminateMany: (input: {
    readonly failurePolicy: 'best_effort' | 'required';
    readonly gracefulTimeoutMs: number;
    readonly operation: string;
    readonly ptyProcessIds: readonly number[];
  }) => Effect.Effect<void, PtyTeardownError>;
  /** One process row, or `null` when it does not exist. */
  readonly findProcess: (
    ptyProcessId: number,
  ) => Effect.Effect<PtyProcessRow | null, DatabaseError>;

  // Verify-or-terminate one incarnation for a caller that owns durable cleanup:
  // boot convergence and the worktree-deletion audit. Unlike `terminate` it
  // tolerates an already-finished row, and unlike the poller it never guesses —
  // anything it could not establish fails.
  readonly cleanupProcess: (input: {
    readonly ptyProcessId: number;
    readonly reason: DurablePtyTerminationReason;
    readonly gracefulTimeoutMs?: number | undefined;
    readonly ensureBackendAbsence?: boolean | undefined;
  }) => Effect.Effect<PtyProcessCleanupOutcome, PtyCleanupProcessError>;
  readonly pin: (input: { readonly ptyProcessId: number }) => Effect.Effect<void>;
  readonly unpin: (input: { readonly ptyProcessId: number }) => Effect.Effect<void>;
  readonly isPinned: (input: { readonly ptyProcessId: number }) => Effect.Effect<boolean>;
  /**
   * The last `maxBytes` of one incarnation's retained log, read on demand.
   *
   * Bounded by the caller because the bound is a product decision, not this
   * layer's. A row that retains nothing answers `{ excerpt: null }` rather than
   * failing — "nothing was retained" and "we could not read it" are different
   * facts, and only the second is worth a retry.
   */
  readonly readLogTail: (input: {
    readonly ptyProcessId: number;
    readonly maxBytes: number;
  }) => Effect.Effect<PtyLogTail, DatabaseError | PtyServiceError>;
}

export class PtyService extends Context.Service<PtyService, PtyServiceShape>()(
  'isagi/runtime/pty-processes/PtyService',
) {
  static readonly layerNoDeps = Layer.effect(PtyService, make);
  static readonly layer = PtyService.layerNoDeps.pipe(
    Layer.provide([
      LaunchEnvironment.layer,
      InternalEvents.layer,
      PtyBackendCatalog.layer,
      PtyForegroundState.layer,
      PtyRepository.layer,
    ]),
  );
}

function attachToProcess(
  repository: PtyRepository['Service'],
  catalog: PtyBackendCatalog['Service'],
  eventBus: InternalEvents['Service'],
  activeAttachments: Map<number, ActiveAttachment>,
  pendingAttachments: Set<number>,
  terminalQueryFilters: ReadonlyMap<number, TerminalQueryFilter>,
  reservations: PtyReservations,
  pendingExits: PtyPendingExits,
  input: {
    readonly ptyProcessId: number;
    readonly mode: PtyAttachmentMode;
    readonly supersede?: boolean | undefined;
    readonly displace?:
      | ((attachment: PtyAttachment) => Effect.Effect<void, never> | undefined)
      | undefined;
    readonly send: (message: PtyStreamOutputMessageSet) => void;
  },
) {
  return Effect.gen(function* () {
    const plan = yield* getAttachmentPlan(repository, input.ptyProcessId);
    if (!plan.live)
      return {
        session: plan.session,
        attachmentId: null,
        replayBytes: plan.replayBytes,
        live: false,
        detach: Effect.void,
      } satisfies PtyAttachment;
    const session = plan.session;
    const ref = yield* decodeBackendRef(session);
    const backend = yield* catalog.forBackend(session.backend);
    if (activeAttachments.has(session.id) || pendingAttachments.has(session.id)) {
      const active = activeAttachments.get(session.id);
      if (input.supersede && active && !pendingAttachments.has(session.id)) {
        if (!active.displace) {
          return yield* alreadyAttached(session.id);
        }
        yield* active.displace;
      } else {
        return yield* alreadyAttached(session.id);
      }
    }
    if (activeAttachments.has(session.id) || pendingAttachments.has(session.id)) {
      return yield* alreadyAttached(session.id);
    }
    pendingAttachments.add(session.id);
    return yield* Effect.gen(function* () {
      // The attachment's own scope, a child of the caller's: the caller's scope closing releases it, and `detach`
      // (displacement, termination, shutdown) releases it earlier.
      const attachScope = yield* Scope.fork(yield* Effect.scope);
      const release = Scope.close(attachScope, Exit.void);
      const output = yield* Queue.unbounded<PtyOutputMessage, Cause.Done>();
      const attachResult = yield* backend
        .attach({
          ref,
          cols: defaultCols,
          rows: defaultRows,
          output,
        })
        .pipe(Scope.provide(attachScope), Effect.result);
      if (Result.isFailure(attachResult)) {
        yield* release;
        yield* handleAttachFailure(repository, eventBus, reservations, pendingExits, session);
        return yield* new PtyServiceError({
          code: 'backend_attach_failed',
          message: `Could not attach to PTY process ${session.id}.`,
          ptyProcessId: session.id,
          cause: attachResult.failure,
        });
      }
      // Output reaches `send` in the order the backend produced it, starting with anything that arrived while the
      // attachment was being set up. The forwarder stops when the attachment scope closes.
      const forwarder = yield* Stream.fromQueue(output).pipe(
        Stream.runForEach((message) => Effect.sync(() => input.send(message))),
        Effect.forkIn(attachScope),
      );
      const attachmentId = Symbol(`pty-attachment-${session.id}`);
      const ptyAttachment = {
        session,
        attachmentId: input.mode === 'interactive' ? attachmentId : null,
        replayBytes: attachResult.success.replayBytes,
        live: true,
        detach: release,
      } satisfies PtyAttachment;
      activeAttachments.set(session.id, {
        ptyProcessId: session.id,
        attachmentId,
        attachment: attachResult.success,
        mode: input.mode,
        drain: Queue.end(output).pipe(Effect.andThen(Fiber.await(forwarder)), Effect.asVoid),
        release,
        displace: input.displace?.(ptyAttachment),
      });
      // Only an interactive attachment can answer the program's state queries (cursor position); while none exists the
      // runtime answers them itself. Switched with the `activeAttachments` entry, and switched back only by the
      // finalizer of the attachment that is still current, so a displaced attachment's late finalizer can't turn
      // forwarding off under its replacement.
      terminalQueryFilters.get(session.id)?.setStateQueryForwarding(input.mode === 'interactive');
      // Registered last, so it runs first when the attachment scope closes: the entry stops routing writes before the
      // backend detaches.
      yield* Scope.addFinalizer(
        attachScope,
        Effect.suspend(() => {
          if (activeAttachments.get(session.id)?.attachmentId !== attachmentId) return Effect.void;
          activeAttachments.delete(session.id);
          terminalQueryFilters.get(session.id)?.setStateQueryForwarding(false);
          return Effect.logInfo('PTY websocket detach').pipe(
            Effect.annotateLogs({ ptyProcessId: session.id }),
          );
        }),
      );
      return ptyAttachment;
    }).pipe(Effect.ensuring(Effect.sync(() => pendingAttachments.delete(session.id))));
  });
}

function alreadyAttached(ptyProcessId: number) {
  return Effect.fail(
    new PtyServiceError({
      code: 'session_already_attached',
      message: `PTY process ${ptyProcessId} already has an active websocket attachment.`,
      ptyProcessId,
    }),
  );
}

// Only a file-logged incarnation retained output. Every other row (the allocation placeholder, or a historical row
// that logged nothing) replays empty, whatever its status.
function replayProcess(input: {
  readonly session: PtyProcessRecord;
  readonly bytes: number | null;
  readonly send: (message: PtyStreamOutputMessageSet) => void;
}) {
  return Effect.gen(function* () {
    if (input.session.logMode === 'backend_file') {
      yield* replayProcessLog({
        logPath: input.session.logPath,
        bytes: input.bytes,
        send: input.send,
      });
      return;
    }
    input.send({ type: 'replay_start', bytes: 0 });
    input.send({ type: 'replay_end' });
  });
}

function getAttachmentPlan(repository: PtyRepository['Service'], ptyProcessId: number) {
  return Effect.gen(function* () {
    const session = yield* repository.findProcess(ptyProcessId);
    if (!session)
      return yield* Effect.fail(
        new PtyServiceError({
          code: 'session_not_found',
          message: `PTY process ${ptyProcessId} was not found.`,
          ptyProcessId,
        }),
      );
    return {
      session,
      replayBytes: replayBytesForProcess(session),
      live: session.status === 'running',
    } satisfies PtyAttachmentPlan;
  });
}

// Exported as a test seam. The reservation skip below is otherwise only
// reachable on the ten-second poll timer, and a race that important should be
// proven by injecting a pass, not by racing a clock.
export function reconcilePersistedProcesses(
  repository: PtyRepository['Service'],
  catalog: PtyBackendCatalog['Service'],
  eventBus: InternalEvents['Service'],
  reservations: PtyReservations,
  pendingExits: PtyPendingExits,
  options: { readonly startup: boolean },
) {
  return Effect.gen(function* () {
    // A reservation older than one poll interval is reported, once.
    const warnAfterMs = Duration.toMillis((yield* PtyProcessSettings).statusPollInterval);
    const sessions = yield* repository.listProcesses({ statuses: ['starting', 'running'] });
    for (const session of sessions) {
      // A committed termination attempt or an in-flight launch owns this row's
      // outcome. Inspecting now could assign `backend_process_missing` to a
      // process one demonstrably killed or is still starting, and immutability
      // would make that misattribution permanent.
      if (yield* skipReservedRow(reservations, session.id, warnAfterMs)) continue;
      // A live process does not outlive the runtime that launched it, so at
      // startup every unreserved live row is a process this runtime lost,
      // whatever transport it records. ADR 0012 treats it as interrupted.
      if (options.startup) {
        yield* transitionIfChanged(repository, eventBus, session, {
          status: 'failed',
          statusReason: 'runtime_ephemeral_lost',
        });
        continue;
      }
      const ref = yield* decodeBackendRef(session).pipe(Effect.orElseSucceed(() => null));
      if (!ref) {
        yield* transitionIfChanged(repository, eventBus, session, {
          status: 'failed',
          statusReason: 'backend_process_missing',
        });
        continue;
      }
      const backend = yield* catalog.forBackend(session.backend);
      const inspection = yield* backend.inspect(ref);
      switch (inspection.status) {
        case 'alive':
          yield* transitionIfChanged(repository, eventBus, session, {
            status: 'running',
            statusReason: null,
          });
          break;
        case 'missing':
          // An exit the backend reported but the row does not record yet; its real code wins.
          if (isExitPending(pendingExits, session.id)) break;
          yield* transitionIfChanged(repository, eventBus, session, {
            status: 'failed',
            statusReason: 'runtime_ephemeral_lost',
          });
          break;
      }
    }
  });
}

function handleAttachFailure(
  repository: PtyRepository['Service'],
  eventBus: InternalEvents['Service'],
  reservations: PtyReservations,
  pendingExits: PtyPendingExits,
  session: PtyProcessRecord,
) {
  return Effect.gen(function* () {
    // Silently defer to the reserving attempt or launch. Unlike the poller this
    // has no fixed cadence to bound a warning against, so logging here would
    // make diagnostics depend on how often a user tries to attach.
    if (isRowReserved(reservations, session.id)) return;
    // Equally defer to an exit the backend reported but the row does not record yet: a node-pty attach fails with
    // "not live" in exactly that window, and the supervisor (or the retry it handed a failed write to) is about to
    // write the real exit code.
    if (isExitPending(pendingExits, session.id)) return;
    yield* transitionIfChanged(repository, eventBus, session, {
      status: 'failed',
      statusReason: 'runtime_ephemeral_lost',
    });
  });
}

function transitionIfChanged(
  repository: PtyRepository['Service'],
  eventBus: InternalEvents['Service'],
  session: PtyProcessRecord,
  next: {
    readonly status: PtyProcessRecord['status'];
    readonly statusReason: PtyProcessRecord['statusReason'];
  },
) {
  if (session.status === next.status && session.statusReason === next.statusReason)
    return Effect.void;
  return transitionProcessAndPublish(repository, eventBus, session, {
    ptyProcessId: session.id,
    status: next.status,
    statusReason: next.statusReason,
    exitCode: next.status === 'running' ? null : session.exitCode,
    signal: next.status === 'running' ? null : session.signal,
  });
}
