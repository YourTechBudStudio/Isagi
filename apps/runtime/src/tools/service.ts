import { Context, Data, Duration, Effect, Layer, Option, Ref, Semaphore } from 'effect';

import type {
  ToolId,
  ToolProvisioningFailureReason,
  ToolState,
  ToolsState,
} from '@isagi/shared/contracts';

import { DataDirectory } from '../platform/persistence/index.js';
import { ToolInstallIo } from './install-io.js';
import {
  provisionTool,
  ToolProvisioningFailure,
  type ResolvedTool,
  type ToolPrepareError,
} from './install.js';
import {
  artifactForPlatform,
  hostToolPlatformKey,
  type ToolManifest,
  type ToolPlatformKey,
} from './manifest.js';

// The owner of pinned runtime tool installations. Every runtime provisions its
// registered tools in parallel: `start` begins the attempts at boot, and only an
// in-process test that injects `startAtBoot: false` skips that (a user `retry`
// still provisions there).
//
// Two things about this lifecycle are load-bearing and easy to break:
//
//  1. **Layer construction performs no IO and never blocks on readiness.** The
//     host's runtime-ready deadline is 15 seconds and its expiry is fatal, while
//     pinned tool artifacts are hundreds of megabytes. Provisioning is therefore
//     a set of forked background attempts whose state is *queried*, never a
//     construction-time dependency.
//  2. **Every attempt always settles.** One bounded deadline per tool, no
//     automatic retry on a timer, and an interruption finalizer so an attempt
//     killed from the outside — an aborted retry request, a scope shutdown —
//     settles as a failure instead of leaving the projection transient forever.
//     A user-initiated `retry` is the only way a settled failure is re-attempted.

export class ToolUnavailable extends Data.TaggedError('ToolUnavailable')<{
  readonly toolId: string;
  readonly diagnostic: string | null;
}> {}

export class ToolProvisioningBusy extends Data.TaggedError('ToolProvisioningBusy')<{
  readonly toolId: string;
}> {}

export interface ToolDefinition<Id extends string = ToolId> {
  readonly id: Id;
  readonly displayName: string;
  readonly installDirName: string;
  readonly manifest: ToolManifest;
  /** Runs after every install and every reuse, before the tool is ready, so it must be idempotent. */
  readonly prepare?: (installRoot: string) => Effect.Effect<void, ToolPrepareError>;
}

/** Long enough for a large artifact on an ordinary connection; bounded so each attempt always settles. */
export const toolProvisioningDeadline = Duration.minutes(10);

/**
 * Provisioning's inputs, read once at layer acquisition. Production uses the defaults; tests provide
 * `Layer.succeed(ToolProvisioningSettings, {...})`, with `startAtBoot: false` for in-process runtime
 * boots and, for the deadline tests, a short deadline.
 */
export const ToolProvisioningSettings = Context.Reference<{
  readonly deadline: Duration.Duration;
  /** Whether `start` begins boot attempts. In-process runtime tests set false so nothing downloads; `retry` still works. */
  readonly startAtBoot: boolean;
}>('isagi/runtime/tools/ToolProvisioningSettings', {
  defaultValue: () => ({ deadline: toolProvisioningDeadline, startAtBoot: true }),
});

/**
 * The single internal fact each tool slot owns.
 *
 * The projected {@link ToolState} and the resolved installation are two *views*
 * of this one value rather than two `Ref`s that can disagree: only the `ready`
 * variant carries an installation, so a transient or failed phase cannot hand
 * one out, and a retry that moves back to `checking` necessarily withdraws
 * readiness in the same atomic write.
 */
type ToolProvisioningPhase =
  | {
      readonly kind: 'transient';
      readonly status: 'checking' | 'downloading' | 'verifying' | 'extracting';
    }
  | { readonly kind: 'ready'; readonly installation: ResolvedTool }
  | {
      readonly kind: 'failed';
      readonly reason: ToolProvisioningFailureReason;
      readonly diagnostic: string | null;
    };

function projectPhase(phase: ToolProvisioningPhase, version: string): ToolState {
  switch (phase.kind) {
    case 'transient':
      return { status: phase.status, version };
    case 'ready':
      return { status: 'ready', version };
    case 'failed':
      return { status: 'failed', version, reason: phase.reason, diagnostic: phase.diagnostic };
  }
}

interface ToolSlot {
  readonly start: Effect.Effect<void>;
  readonly state: Effect.Effect<ToolState>;
  readonly retry: Effect.Effect<ToolState, ToolProvisioningBusy>;
  readonly requireReady: Effect.Effect<ResolvedTool, ToolUnavailable>;
}

export interface ToolProvisioningShape<Id extends string = ToolId> {
  readonly start: Effect.Effect<void>;
  readonly state: Effect.Effect<Record<Id, ToolState>>;
  readonly retry: (toolId: Id) => Effect.Effect<ToolState, ToolProvisioningBusy>;
  readonly requireReady: (toolId: Id) => Effect.Effect<ResolvedTool, ToolUnavailable>;
}

const makeToolSlot = Effect.fnUntraced(function* <Id extends string>(input: {
  readonly definition: ToolDefinition<Id>;
  readonly toolsPath: string;
  readonly io: ToolInstallIo['Service'];
  readonly deadline: Duration.Duration;
  readonly startAtBoot: boolean;
  readonly platformKey: () => ToolPlatformKey | null;
}) {
  const { definition, toolsPath, io, deadline, startAtBoot, platformKey: readPlatformKey } = input;
  const scope = yield* Effect.scope;
  const version = definition.manifest.version;
  const phase = yield* Ref.make<ToolProvisioningPhase>({
    kind: 'transient',
    status: 'checking',
  });
  const setTransient = (status: 'checking' | 'downloading' | 'verifying' | 'extracting') =>
    Ref.set(phase, { kind: 'transient', status });
  const attempt = yield* Semaphore.make(1);
  const attemptRequested = yield* Ref.make(false);

  const settleFailed = (failure: {
    readonly reason: ToolProvisioningFailureReason;
    readonly diagnostic: string | null;
  }) =>
    // One write, so a failed attempt cannot leave a stale installation behind
    // for `requireReady` to hand out.
    Ref.set(phase, { kind: 'failed', reason: failure.reason, diagnostic: failure.diagnostic }).pipe(
      Effect.as({
        status: 'failed',
        version,
        reason: failure.reason,
        diagnostic: failure.diagnostic,
      } satisfies ToolState),
    );

  const runAttempt: Effect.Effect<ToolState> = Effect.gen(function* () {
    const platformKey = readPlatformKey();
    if (platformKey === null) {
      return yield* settleFailed({
        reason: 'unsupported_platform',
        diagnostic: `Isagi does not ship a ${definition.displayName} build for this platform.`,
      });
    }

    yield* setTransient('checking');
    const result = yield* provisionTool({
      io,
      toolsPath,
      displayName: definition.displayName,
      installDirName: definition.installDirName,
      artifact: artifactForPlatform(definition.manifest, platformKey),
      platformKey,
      version,
      ...(definition.prepare === undefined ? {} : { prepare: definition.prepare }),
      onPhase: setTransient,
    }).pipe(
      // The deadline interrupts the attempt, which aborts the in-flight request
      // and runs the staging finalizer. It is reported as a download failure
      // because that is the stage a long attempt overwhelmingly expires in.
      Effect.timeoutOrElse({
        duration: deadline,
        orElse: () =>
          Effect.fail(
            new ToolProvisioningFailure({
              reason: 'download_failed',
              diagnostic: `Provisioning ${definition.displayName} ${version} timed out after ${Duration.format(deadline)}.`,
            }),
          ),
      }),
      Effect.result,
    );

    if (result._tag === 'Failure') {
      return yield* settleFailed({
        reason: result.failure.reason,
        diagnostic: result.failure.diagnostic,
      });
    }
    yield* Ref.set(phase, { kind: 'ready', installation: result.success });
    return { status: 'ready', version } satisfies ToolState;
  }).pipe(
    // Modelled failures and the deadline settle through `Effect.result` above,
    // but external interruption bypasses it entirely: the retry route runs the
    // attempt under the HTTP request's abort signal, so a client that
    // disconnects mid-download would otherwise leave the projection stuck in a
    // transient state that no poller can ever see settle. The finalizer runs
    // before interruption continues to propagate, so scope shutdown still
    // tears the fiber down.
    Effect.onInterrupt(() =>
      settleFailed({
        reason: 'install_unusable',
        diagnostic: `Provisioning ${definition.displayName} ${version} was interrupted before it finished.`,
      }),
    ),
  );

  const slot: ToolSlot = {
    // With `startAtBoot` off the state stays at its initial `checking` until a retry.
    start: startAtBoot
      ? Ref.getAndSet(attemptRequested, true).pipe(
          Effect.flatMap((alreadyRequested) =>
            alreadyRequested
              ? Effect.void
              : Effect.forkIn(attempt.withPermits(1)(runAttempt), scope).pipe(Effect.asVoid),
          ),
        )
      : Effect.void,
    state: Effect.map(Ref.get(phase), (current) => projectPhase(current, version)),
    retry: Effect.andThen(
      // Marked before the attempt rather than after, so a boot `start` racing a
      // user retry cannot schedule a second attempt behind it.
      Ref.set(attemptRequested, true),
      attempt
        .withPermitsIfAvailable(1)(runAttempt)
        .pipe(
          Effect.flatMap(
            Option.match({
              // Non-blocking on purpose: a queued retry would stack a second
              // large download behind the first for a button a user can press
              // repeatedly.
              onNone: () => Effect.fail(new ToolProvisioningBusy({ toolId: definition.id })),
              onSome: (settled) => Effect.succeed(settled),
            }),
          ),
        ),
    ),
    requireReady: Effect.gen(function* () {
      const current = yield* Ref.get(phase);
      if (current.kind === 'ready') return current.installation;
      return yield* new ToolUnavailable({
        toolId: definition.id,
        diagnostic: current.kind === 'failed' ? current.diagnostic : null,
      });
    }),
  };

  return slot;
});

/**
 * Generic multi-tool provisioning constructor, keyed by tool id so missing
 * definitions fail at compile time rather than at runtime.
 */
export const makeToolProvisioning = Effect.fnUntraced(function* <Id extends string>(
  definitions: Readonly<Record<Id, ToolDefinition<Id>>>,
  options: { readonly platformKey?: () => ToolPlatformKey | null } = {},
) {
  const directory = yield* DataDirectory;
  const io = yield* ToolInstallIo;
  const settings = yield* ToolProvisioningSettings;
  const readPlatformKey = options.platformKey ?? hostToolPlatformKey;

  const ids = Object.keys(definitions) as Id[];
  const slots = {} as Record<Id, ToolSlot>;
  for (const id of ids) {
    slots[id] = yield* makeToolSlot({
      definition: definitions[id],
      toolsPath: directory.paths.toolsPath,
      io,
      deadline: settings.deadline,
      startAtBoot: settings.startAtBoot,
      platformKey: readPlatformKey,
    });
  }

  const shape: ToolProvisioningShape<Id> = {
    start: Effect.forEach(ids, (id) => slots[id].start, { discard: true }).pipe(
      Effect.withSpan('ToolProvisioning.start'),
    ),
    state: Effect.gen(function* () {
      const projected = {} as Record<Id, ToolState>;
      for (const id of ids) {
        projected[id] = yield* slots[id].state;
      }
      return projected;
    }).pipe(Effect.withSpan('ToolProvisioning.state')),
    retry: (toolId) => slots[toolId].retry.pipe(Effect.withSpan('ToolProvisioning.retry')),
    requireReady: (toolId) =>
      slots[toolId].requireReady.pipe(Effect.withSpan('ToolProvisioning.requireReady')),
  };

  return shape;
});

export class ToolProvisioning extends Context.Service<
  ToolProvisioning,
  ToolProvisioningShape<ToolId> & { readonly state: Effect.Effect<ToolsState> }
>()('isagi/runtime/tools/ToolProvisioning') {
  static readonly layerNoDeps = <R = never>(
    definitions: Effect.Effect<Readonly<Record<ToolId, ToolDefinition<ToolId>>>, never, R>,
  ) =>
    Layer.effect(
      ToolProvisioning,
      Effect.flatMap(definitions, (resolved) => makeToolProvisioning(resolved)),
    );

  static readonly layer = <R = never>(
    definitions: Effect.Effect<Readonly<Record<ToolId, ToolDefinition<ToolId>>>, never, R>,
  ) => ToolProvisioning.layerNoDeps(definitions).pipe(Layer.provide(ToolInstallIo.layer));
}
