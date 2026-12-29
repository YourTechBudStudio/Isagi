import type { Session } from '@yourtechbudstudio/fluidcast-harness';
import type {
  Command,
  CommandRejected,
  ToolCommandRejected,
} from '@yourtechbudstudio/fluidcast-harness/protocol';
import type { WorkerHandle } from '@yourtechbudstudio/fluidcast-tool-agent';
import {
  Cause,
  Clock,
  Context,
  Deferred,
  type Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Scope,
  Stream,
} from 'effect';

import type { AgentHarness } from '@isagi/shared/contracts';

import { ModelProviders } from '../../model-providers/index.js';
import { InternalEvents } from '../../platform/events/index.js';
import {
  RuntimeConfig,
  type FluidcastConfig,
  type FluidcastConfigState,
} from '../../runtime-config/index.js';
import { ControllerRegistry } from '../registry/index.js';
import { FluidcastSessionNotFound, FluidcastStartFailed, FluidcastUnavailable } from './errors.js';
import { mintFluidcastSessionId, type FluidcastSessionId } from './ids.js';
import {
  buildFluidcastModels,
  type FluidcastModelFailure,
  type FluidcastModels,
} from './models.js';
import {
  buildFluidcastSession,
  type BuiltFluidcastSession,
  type FluidcastSessionInput,
} from './session-factory.js';

export type FluidcastAvailability = 'disabled' | 'ready' | 'invalid';

export interface LiveFluidcastSession {
  readonly fluidcastSessionId: FluidcastSessionId;
  readonly agentSessionId: number;
  readonly session: Session['Service'];
  readonly worker: WorkerHandle;
  readonly command: (
    command: Command,
  ) => Effect.Effect<void, CommandRejected | ToolCommandRejected | FluidcastSessionNotFound>;
  /** Completes when the voice session is detached/stopped; per-instance streams end on it. */
  readonly ended: Effect.Effect<void>;
  readonly speechFormat: 'opus' | 'mp3' | 'wav';
}

export interface FluidcastExecution {
  readonly since: string;
  readonly worker:
    | { readonly state: 'live'; readonly status: 'idle' | 'working' | 'failed' }
    | { readonly state: 'ended'; readonly reason: string };
}

export interface FluidcastAttachInput {
  readonly agentSessionId: number;
  readonly harness: AgentHarness;
}

export type FluidcastSessionBuilder = (
  input: FluidcastSessionInput,
  dependencies: { readonly config: FluidcastConfig; readonly models: FluidcastModels },
) => Effect.Effect<BuiltFluidcastSession, FluidcastStartFailed, Scope.Scope>;

interface Entry {
  readonly live: LiveFluidcastSession;
  readonly scope: Scope.Closeable;
  readonly ended: Deferred.Deferred<void>;
  execution: FluidcastExecution;
}

/** How long attaching a Fluidcast voice session onto a hosted `LiveSdkSession` may take. */
export const fluidcastBuildTimeout: Duration.Input = '60 seconds';

type FluidcastState =
  | Exclude<FluidcastConfigState, { readonly status: 'ready' }>
  | {
      readonly status: 'ready';
      readonly config: FluidcastConfig;
      readonly models: FluidcastModels;
    };

/** A `ready` section stays ready only when every model it names can be built. */
const prepare = (state: FluidcastConfigState) =>
  Effect.gen(function* () {
    if (state.status !== 'ready') {
      if (state.status === 'invalid') {
        yield* Effect.logWarning(
          state.formerFormat === true
            ? 'fluidcast config invalid: its format changed; connections now live in modelProviders, and model settings and the voice in options'
            : 'fluidcast config invalid',
        ).pipe(Effect.annotateLogs({ issuePaths: state.issuePaths.join(', ') }));
      }
      return state;
    }
    const { config } = state;
    return yield* buildFluidcastModels(config).pipe(
      Effect.map((models): FluidcastState => ({ status: 'ready', config, models })),
      Effect.catch((failures) =>
        Effect.as(Effect.forEach(failures, logModelFailure, { discard: true }), {
          status: 'invalid',
          issuePaths: failures.flatMap(modelIssuePaths),
        } satisfies FluidcastState),
      ),
    );
  });

/** Where in `config.yaml` to fix a role's model: in its provider's entry, or in the `fluidcast` section. */
const modelIssuePaths = ({ role, error }: FluidcastModelFailure): ReadonlyArray<string> =>
  error._tag === 'ModelProviderUnavailable'
    ? error.issuePaths
    : error.issuePaths.map((path) => `fluidcast.${role}.${path}`);

const logModelFailure = (failure: FluidcastModelFailure) => {
  const { role, error } = failure;
  return Effect.logWarning('fluidcast model unavailable').pipe(
    Effect.annotateLogs({
      role,
      provider: error.provider,
      reason: error.reason,
      issuePaths: modelIssuePaths(failure).join(', '),
      ...(error._tag === 'ModelProviderUnavailable' && error.variable !== null
        ? { variable: error.variable }
        : {}),
    }),
  );
};

export const makeFluidcastSessions = (
  build: FluidcastSessionBuilder,
  options: { readonly buildTimeout: Duration.Input } = { buildTimeout: fluidcastBuildTimeout },
) =>
  Effect.gen(function* () {
    const state: FluidcastState = yield* prepare((yield* (yield* RuntimeConfig).get).fluidcast);
    const events = yield* InternalEvents;
    // Explicit dependency on `ControllerRegistry` guarantees Effect v4 closes all Fluidcast voice
    // scopes BEFORE `ControllerRegistry` closes hosted `LiveSdkSession` scopes on shutdown.
    const registry = yield* ControllerRegistry;
    const layerScope = yield* Effect.scope;
    const entries = new Map<FluidcastSessionId, Entry>();

    yield* Effect.addFinalizer(() =>
      Effect.forEach(entries.values(), (entry) => Deferred.succeed(entry.ended, undefined), {
        discard: true,
      }),
    );

    const watchStatus = (entry: Entry) =>
      Stream.runForEach(entry.live.worker.status, (summary) =>
        Effect.gen(function* () {
          const worker = entry.execution.worker;
          if (worker.state !== 'live' || worker.status === summary.status) return;
          entry.execution = {
            since: entry.execution.since,
            worker: { state: 'live', status: summary.status },
          };
          yield* events.publish({
            type: 'agent_session_changed',
            agentSessionId: entry.live.agentSessionId,
          });
        }),
      );

    const watchHealth = (entry: Entry) =>
      Effect.gen(function* () {
        const fault = yield* entry.live.worker.fault;
        entry.execution = {
          since: entry.execution.since,
          worker: { state: 'ended', reason: fault.reason },
        };
      });

    const attach = Effect.fn('FluidcastSessions.attach')(function* (input: FluidcastAttachInput) {
      if (state.status !== 'ready') {
        return yield* new FluidcastUnavailable({
          reason: state.status === 'invalid' ? 'invalid_config' : 'disabled',
        });
      }
      const hosted = yield* registry.getHostedSdk(input.agentSessionId);
      if (hosted?.status !== 'live') {
        return yield* new FluidcastStartFailed({ reason: 'session_build_failed' });
      }
      const fluidcastSessionId = mintFluidcastSessionId();
      const since = new Date(yield* Clock.currentTimeMillis).toISOString();
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const scope = yield* Scope.fork(layerScope);
          const built = yield* restore(
            Effect.interruptible(
              build(
                {
                  agentSessionId: input.agentSessionId,
                  fluidcastSessionId,
                  harness: input.harness,
                  session: hosted.session,
                },
                state,
              ).pipe(Scope.provide(scope)),
            ).pipe(
              Effect.timeoutOrElse({
                duration: options.buildTimeout,
                orElse: () =>
                  Effect.logWarning('fluidcast session build timed out').pipe(
                    Effect.annotateLogs({
                      agentSessionId: input.agentSessionId,
                      fluidcastSessionId,
                      harness: input.harness,
                    }),
                    Effect.andThen(
                      Effect.fail(new FluidcastStartFailed({ reason: 'session_build_failed' })),
                    ),
                  ),
              }),
            ),
          ).pipe(
            Effect.onExit((exit) =>
              Exit.isSuccess(exit) ? Effect.void : Scope.close(scope, exit),
            ),
            Effect.tapError((error) =>
              Effect.logWarning('fluidcast session attach failed').pipe(
                Effect.annotateLogs({
                  agentSessionId: input.agentSessionId,
                  fluidcastSessionId,
                  error: error._tag,
                  reason: error.reason,
                }),
              ),
            ),
          );
          const ended = yield* Deferred.make<void>();
          const entry: Entry = {
            live: {
              fluidcastSessionId,
              agentSessionId: input.agentSessionId,
              session: built.session,
              worker: built.worker,
              command: (command) =>
                Effect.flatMap(Effect.forkIn(built.session.command(command), scope), (fiber) =>
                  Effect.flatMap(
                    Fiber.await(fiber),
                    (
                      exit,
                    ): Effect.Effect<
                      void,
                      CommandRejected | ToolCommandRejected | FluidcastSessionNotFound
                    > =>
                      Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
                        ? Effect.fail(new FluidcastSessionNotFound({ fluidcastSessionId }))
                        : exit,
                  ),
                ),
              ended: Deferred.await(ended),
              speechFormat: state.models.speech.format,
            },
            scope,
            ended,
            execution: { since, worker: { state: 'live', status: 'idle' } },
          };
          entries.set(fluidcastSessionId, entry);
          yield* Effect.forkIn(watchStatus(entry), scope);
          yield* Effect.forkIn(watchHealth(entry), scope);
          yield* Effect.logInfo('fluidcast voice session attached').pipe(
            Effect.annotateLogs({ agentSessionId: input.agentSessionId, fluidcastSessionId }),
          );
          return { fluidcastSessionId, since };
        }),
      );
    });

    const detach = Effect.fn('FluidcastSessions.detach')(function* (
      fluidcastSessionId: FluidcastSessionId,
    ) {
      const entry = entries.get(fluidcastSessionId);
      if (entry === undefined) return;
      entries.delete(fluidcastSessionId);
      yield* Deferred.succeed(entry.ended, undefined);
      // Closes only the voice overlay scope; the hosted `LiveSdkSession` remains alive in `ControllerRegistry`.
      yield* Scope.close(entry.scope, Exit.void);
      yield* Effect.logInfo('fluidcast voice session detached').pipe(
        Effect.annotateLogs({ agentSessionId: entry.live.agentSessionId, fluidcastSessionId }),
      );
    }, Effect.uninterruptible);

    return FluidcastSessions.of({
      availability: state.status,
      attach,
      detach,
      current: (fluidcastSessionId) => {
        const entry = entries.get(fluidcastSessionId as FluidcastSessionId);
        return entry === undefined
          ? Effect.fail(new FluidcastSessionNotFound({ fluidcastSessionId }))
          : Effect.succeed(entry.live);
      },
      execution: (fluidcastSessionId) => entries.get(fluidcastSessionId)?.execution,
    });
  });

/**
 * Pure Fluidcast voice controller service: attaches and detaches ephemeral voice `Scope`s onto
 * `ControllerRegistry`'s hosted `LiveSdkSession`s. Owns no SDK processes and no `ProcessTokens`.
 */
export class FluidcastSessions extends Context.Service<
  FluidcastSessions,
  {
    readonly availability: FluidcastAvailability;
    readonly attach: (
      input: FluidcastAttachInput,
    ) => Effect.Effect<
      { readonly fluidcastSessionId: FluidcastSessionId; readonly since: string },
      FluidcastUnavailable | FluidcastStartFailed
    >;
    /** Detaches the voice session; detaching an unknown session is a no-op. */
    readonly detach: (fluidcastSessionId: FluidcastSessionId) => Effect.Effect<void>;
    readonly current: (
      fluidcastSessionId: string,
    ) => Effect.Effect<LiveFluidcastSession, FluidcastSessionNotFound>;
    readonly execution: (fluidcastSessionId: FluidcastSessionId) => FluidcastExecution | undefined;
  }
>()('isagi/runtime/controllers/FluidcastSessions') {
  static readonly layerNoDeps = Layer.effect(
    FluidcastSessions,
    makeFluidcastSessions((input, dependencies) => buildFluidcastSession(input, dependencies)),
  );
  static readonly layer = FluidcastSessions.layerNoDeps.pipe(
    Layer.provide([ControllerRegistry.layer, ModelProviders.layer, InternalEvents.layer]),
  );
}
