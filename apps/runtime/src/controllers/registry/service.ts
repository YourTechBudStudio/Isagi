import { randomUUID } from 'node:crypto';

import {
  type Brand,
  Clock,
  Context,
  Deferred,
  type Duration,
  Effect,
  Exit,
  Layer,
  Scope,
} from 'effect';

import type { FluidcastHandoffFailure } from '@isagi/shared/contracts';

import { ProcessTokens } from '../../access/index.js';
import {
  HarnessAdapterError,
  HarnessLaunchers,
  type HarnessLaunchOptions,
  type LaunchablePlan,
  type LiveSdkSession,
  type ObservedSession,
  type WorkerSetupError,
} from '../../harnesses/index.js';
import { InternalEvents } from '../../platform/events/index.js';
import { LaunchEnvironment } from '../../pty-processes/index.js';

/**
 * One live Fluidcast session, minted by the runtime when it starts. Per-instance routes are keyed by
 * it, so a request meant for a stopped session can never reach its replacement.
 */
export type FluidcastSessionId = string & Brand.Brand<'FluidcastSessionId'>;

/** What a delete holds against new controllers: one worktree, or a whole project. */
export type DeletionScope = { readonly worktreeId: number } | { readonly projectId: number };

const scopeKey = (scope: DeletionScope) =>
  'worktreeId' in scope ? `worktree:${scope.worktreeId}` : `project:${scope.projectId}`;

export type VoiceOverlay =
  | {
      readonly mode: 'fluidcast';
      readonly fluidcastSessionId: FluidcastSessionId;
      readonly since: string;
    }
  | { readonly mode: 'fluidcast_failed'; readonly failure: FluidcastHandoffFailure };

export type HostedSdkExecution =
  | {
      readonly status: 'live';
      readonly executionId: string;
      readonly since: string;
      readonly session: LiveSdkSession;
    }
  | {
      readonly status: 'faulted';
      readonly executionId: string;
      readonly since: string;
      readonly fault: { readonly code: string; readonly detail: string };
    };

export interface StartSdkExecutionInput {
  readonly agentSessionId: number;
  readonly session: ObservedSession;
  readonly resume: LaunchablePlan;
  readonly options?: HarnessLaunchOptions | undefined;
  readonly configOptions?: Readonly<Record<string, string>> | undefined;
}

export interface HostedSdkExecutionSummary {
  readonly agentSessionId: number;
  readonly executionId: string;
  readonly since: string;
  readonly live: boolean;
}

/** How long starting an SDK session may take before counting as hung. */
export const sdkExecutionStartTimeout: Duration.Input = '60 seconds';

interface LiveHostedEntry {
  readonly status: 'live';
  readonly executionId: string;
  readonly since: string;
  readonly session: LiveSdkSession;
  readonly scope: Scope.Closeable;
  stoppingByRuntime: boolean;
}

interface FaultedHostedEntry {
  readonly status: 'faulted';
  readonly executionId: string;
  readonly since: string;
  readonly fault: { readonly code: string; readonly detail: string };
  readonly scope: Scope.Closeable;
  readonly closing: Deferred.Deferred<void>;
}

type HostedEntry = LiveHostedEntry | FaultedHostedEntry;

const toPublicHosted = (entry: HostedEntry): HostedSdkExecution =>
  entry.status === 'live'
    ? {
        status: 'live',
        executionId: entry.executionId,
        since: entry.since,
        session: entry.session,
      }
    : {
        status: 'faulted',
        executionId: entry.executionId,
        since: entry.since,
        fault: entry.fault,
      };

export const makeControllerRegistry = (
  options: { readonly startTimeout: Duration.Input } = { startTimeout: sdkExecutionStartTimeout },
) =>
  Effect.gen(function* () {
    const launchers = yield* HarnessLaunchers;
    const launchEnvironment = yield* LaunchEnvironment;
    const tokens = yield* ProcessTokens;
    const events = yield* InternalEvents;
    const layerScope = yield* Effect.scope;

    // Pure in-memory state; zero SQLite writes and zero duplication with `agent_sessions.interface_mode`.
    const overlays = new Map<number, VoiceOverlay>();
    const generations = new Map<number, number>();
    const hosted = new Map<number, HostedEntry>();
    const holds = new Map<string, Set<symbol>>();

    const generationOf = (agentSessionId: number) => generations.get(agentSessionId) ?? 0;
    const advance = (agentSessionId: number) => {
      const next = generationOf(agentSessionId) + 1;
      generations.set(agentSessionId, next);
      return next;
    };

    const releaseHold = (key: string, token: symbol) => {
      const set = holds.get(key);
      if (set === undefined) return;
      set.delete(token);
      if (set.size === 0) holds.delete(key);
    };

    const watchHealth = (agentSessionId: number, entry: LiveHostedEntry) =>
      Effect.gen(function* () {
        const fault = yield* entry.session.fault;
        if (entry.stoppingByRuntime || hosted.get(agentSessionId) !== entry) return;
        entry.stoppingByRuntime = true;
        const detail =
          typeof fault.message === 'string' && fault.message.length > 0
            ? fault.message
            : fault.reason;
        const closing = yield* Deferred.make<void>();
        hosted.set(agentSessionId, {
          status: 'faulted',
          executionId: entry.executionId,
          since: entry.since,
          fault: { code: fault.reason, detail },
          scope: entry.scope,
          closing,
        });
        yield* Effect.logWarning('Hosted SDK session faulted').pipe(
          Effect.annotateLogs({
            agentSessionId,
            executionId: entry.executionId,
            reason: fault.reason,
          }),
        );
        yield* tokens.release({ _tag: 'sdk', executionId: entry.executionId });
        yield* events.publish({
          type: 'agent_session_execution_changed',
          agentSessionId,
          change: { _tag: 'health' },
        });
        yield* events.publish({
          type: 'agent_session_changed',
          agentSessionId,
        });
        // Close the faulted execution's scope outside this watcher fiber (which lives in `entry.scope`)
        // so the child process group and session fibers are torn down immediately without leaking;
        // `closing` lets a subsequent `closeSdkExecution` / relaunch wait until teardown finishes.
        yield* Effect.forkIn(
          Scope.close(entry.scope, Exit.void).pipe(
            Effect.ensuring(Deferred.succeed(closing, undefined)),
          ),
          layerScope,
        );
      });

    const closeSdkExecution = Effect.fn('ControllerRegistry.closeSdkExecution')(function* (
      agentSessionId: number,
    ) {
      const entry = hosted.get(agentSessionId);
      if (entry === undefined) return;
      hosted.delete(agentSessionId);
      if (entry.status === 'live') {
        entry.stoppingByRuntime = true;
        yield* Scope.close(entry.scope, Exit.void);
      } else {
        yield* Deferred.await(entry.closing);
      }
      yield* Effect.logInfo('Hosted SDK execution closed').pipe(
        Effect.annotateLogs({ agentSessionId, executionId: entry.executionId }),
      );
    }, Effect.uninterruptible);

    const startSdkExecution = Effect.fn('ControllerRegistry.startSdkExecution')(function* (
      input: StartSdkExecutionInput,
    ) {
      yield* closeSdkExecution(input.agentSessionId);
      const executionId = randomUUID();
      const since = new Date(yield* Clock.currentTimeMillis).toISOString();
      const holder = { _tag: 'sdk', executionId } as const;

      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const scope = yield* Scope.fork(layerScope);
          const entryRef: { current: LiveHostedEntry | null } = { current: null };

          const session = yield* restore(
            Effect.interruptible(
              Effect.gen(function* () {
                const environment = yield* Effect.acquireRelease(
                  launchEnvironment.forProcess(holder),
                  () => tokens.release(holder),
                );
                const explicitOptions =
                  input.options?.opencode?.agent !== undefined
                    ? { agent: input.options.opencode.agent }
                    : undefined;
                const liveSession = yield* launchers.sdkSession({
                  session: input.session,
                  executionId,
                  resume: input.resume,
                  environment,
                  initialSettings: {
                    ...(input.options?.model !== undefined ? { model: input.options.model } : {}),
                    ...(input.options?.effort !== undefined
                      ? { effort: input.options.effort }
                      : {}),
                    ...(explicitOptions !== undefined ? { explicitOptions } : {}),
                    ...(input.configOptions !== undefined
                      ? { configOptions: input.configOptions }
                      : {}),
                  },
                });
                // Registered AFTER `sdkSession` so Effect LIFO finalizer order flips
                // `stoppingByRuntime = true` synchronously BEFORE child teardown begins.
                yield* Effect.addFinalizer(() =>
                  Effect.sync(() => {
                    if (entryRef.current !== null) entryRef.current.stoppingByRuntime = true;
                  }),
                );
                return liveSession;
              }).pipe(Scope.provide(scope)),
            ).pipe(
              Effect.timeoutOrElse({
                duration: options.startTimeout,
                orElse: () =>
                  Effect.logWarning('Hosted SDK session start timed out').pipe(
                    Effect.annotateLogs({
                      agentSessionId: input.agentSessionId,
                      executionId,
                      harness: input.session.harness,
                    }),
                    Effect.andThen(
                      Effect.fail(
                        new HarnessAdapterError(
                          'sdk_start_timeout',
                          `Timed out starting SDK session for ${input.session.harness}.`,
                        ),
                      ),
                    ),
                  ),
              }),
            ),
          ).pipe(
            Effect.onExit((exit) =>
              Exit.isSuccess(exit) ? Effect.void : Scope.close(scope, exit),
            ),
          );

          const entry: LiveHostedEntry = {
            status: 'live',
            executionId,
            since,
            session,
            scope,
            stoppingByRuntime: false,
          };
          entryRef.current = entry;
          hosted.set(input.agentSessionId, entry);
          yield* Effect.forkIn(watchHealth(input.agentSessionId, entry), scope);
          yield* Effect.logInfo('Hosted SDK execution started').pipe(
            Effect.annotateLogs({
              agentSessionId: input.agentSessionId,
              executionId,
              harness: input.session.harness,
            }),
          );
          return toPublicHosted(entry) as Extract<HostedSdkExecution, { readonly status: 'live' }>;
        }),
      );
    });

    return ControllerRegistry.of({
      getGeneration: (agentSessionId) => Effect.sync(() => generationOf(agentSessionId)),
      getVoiceOverlay: (agentSessionId) => Effect.sync(() => overlays.get(agentSessionId) ?? null),
      setVoiceOverlay: (agentSessionId, overlay) =>
        Effect.sync(() => {
          overlays.set(agentSessionId, overlay);
          return advance(agentSessionId);
        }),
      clearVoiceOverlay: (agentSessionId) =>
        Effect.sync(() =>
          overlays.delete(agentSessionId) ? advance(agentSessionId) : generationOf(agentSessionId),
        ),
      bumpGeneration: (agentSessionId) => Effect.sync(() => advance(agentSessionId)),
      getHostedSdk: (agentSessionId) =>
        Effect.sync(() => {
          const entry = hosted.get(agentSessionId);
          return entry === undefined ? null : toPublicHosted(entry);
        }),
      listHostedSdkExecutions: Effect.sync(() =>
        [...hosted].map(([agentSessionId, entry]): HostedSdkExecutionSummary => ({
          agentSessionId,
          executionId: entry.executionId,
          since: entry.since,
          live: entry.status === 'live',
        })),
      ),
      startSdkExecution,
      closeSdkExecution,
      isHeldForDeletion: (owner) =>
        Effect.sync(
          () =>
            holds.has(scopeKey({ worktreeId: owner.worktreeId })) ||
            (owner.projectId !== null && holds.has(scopeKey({ projectId: owner.projectId }))),
        ),
      holdForDeletion: (scopes) =>
        Effect.acquireRelease(
          Effect.sync(() =>
            scopes.map((scope) => {
              const key = scopeKey(scope);
              const token = Symbol('deletion-hold');
              const set = holds.get(key) ?? new Set<symbol>();
              set.add(token);
              holds.set(key, set);
              return [key, token] as const;
            }),
          ),
          (taken) =>
            Effect.sync(() => {
              for (const [key, token] of taken) releaseHold(key, token);
            }),
        ).pipe(Effect.asVoid),
    });
  });

/**
 * Pure in-memory runtime registry for agent controller overlays, monotonic generations, deletion
 * holds, and hosted `LiveSdkSession` scopes + SDK `ProcessTokens`.
 *
 * Zero SQLite mutations and zero state duplication with `agent_sessions.interface_mode`:
 * - Effective controller = `voiceOverlay?.mode ?? row.interfaceMode`
 * - Wire GUI `executionState` = `hosted?.status ?? 'inactive'`
 */
export class ControllerRegistry extends Context.Service<
  ControllerRegistry,
  {
    readonly getGeneration: (agentSessionId: number) => Effect.Effect<number>;
    readonly getVoiceOverlay: (agentSessionId: number) => Effect.Effect<VoiceOverlay | null>;
    readonly setVoiceOverlay: (
      agentSessionId: number,
      overlay: VoiceOverlay,
    ) => Effect.Effect<number>;
    readonly clearVoiceOverlay: (agentSessionId: number) => Effect.Effect<number>;
    readonly bumpGeneration: (agentSessionId: number) => Effect.Effect<number>;
    readonly getHostedSdk: (agentSessionId: number) => Effect.Effect<HostedSdkExecution | null>;
    readonly listHostedSdkExecutions: Effect.Effect<readonly HostedSdkExecutionSummary[]>;
    readonly startSdkExecution: (
      input: StartSdkExecutionInput,
    ) => Effect.Effect<
      Extract<HostedSdkExecution, { readonly status: 'live' }>,
      HarnessAdapterError | WorkerSetupError
    >;
    readonly closeSdkExecution: (agentSessionId: number) => Effect.Effect<void>;
    readonly isHeldForDeletion: (owner: {
      readonly worktreeId: number;
      readonly projectId: number | null;
    }) => Effect.Effect<boolean>;
    readonly holdForDeletion: (
      scopes: ReadonlyArray<DeletionScope>,
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()('isagi/runtime/controllers/ControllerRegistry') {
  static readonly layerNoDeps = Layer.effect(ControllerRegistry, makeControllerRegistry());
  static readonly layer = ControllerRegistry.layerNoDeps.pipe(
    Layer.provide([
      HarnessLaunchers.layer,
      LaunchEnvironment.layer,
      ProcessTokens.layer,
      InternalEvents.layer,
    ]),
  );
}
