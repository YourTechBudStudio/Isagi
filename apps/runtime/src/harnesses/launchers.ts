/**
 * `HarnessLaunchers` (program design §10): the one way other modules start a harness. It hands each launch to the
 * harness's own driver and never exposes the `Harness` value. It must not depend on `AgentObservations`: Fluidcast
 * depends on this service, and observation reaches Fluidcast through its targets port, so that dependency would be a
 * layer cycle. SDK capture losses therefore travel as internal events.
 */
import type { Worker } from '@yourtechbudstudio/fluidcast-tool-agent';
import { Clock, Context, Effect, Layer, type Scope } from 'effect';

import type { AgentHarness } from '@isagi/shared/contracts';

import { describeOperationalCause } from '../platform/diagnostics/index.js';
import { InternalEvents } from '../platform/events/index.js';
import { DataDirectory } from '../platform/persistence/index.js';
import type { LaunchPtyProcessInput } from '../pty-processes/index.js';
import { prepareHarnessIntegrationArtifacts } from './artifacts.js';
import type {
  HeadlessLaunchContext,
  LaunchablePlan,
  ObservedSession,
  SdkWorkerFactories,
} from './contract.js';
import { harnessEnvForProcess } from './env.js';
import { AgentSessionArtifacts } from './ledger.js';
import { recordSdkEvents } from './observation/sdk-recorder.js';
import { implementation } from './roster.js';
import { makeLiveWorker, type WorkerSetupError } from './sdk/index.js';
import { HarnessAdapterError, type HarnessLaunchOptions } from './types.js';

const unavailable = (harness: AgentHarness) =>
  new HarnessAdapterError(
    'unsupported_harness',
    `The ${harness} harness is not available in this version of Isagi.`,
  );

const make = Effect.gen(function* () {
  const directory = yield* DataDirectory;
  const artifacts = yield* AgentSessionArtifacts;
  const events = yield* InternalEvents;
  const dataRoot = directory.paths.root;
  yield* prepareHarnessIntegrationArtifacts(dataRoot);

  const now = Effect.map(Clock.currentTimeMillis, (millis) => new Date(millis).toISOString());

  return HarnessLaunchers.of({
    terminal: Effect.fn('HarnessLaunchers.terminal')(function* (input) {
      const harness = implementation(input.session.harness);
      if (harness === null) return yield* unavailable(input.session.harness);
      return yield* harness.drivers.terminal.launch(input.session, {
        ...input.options,
        resume: input.resume,
        folder: artifacts.paths({ agentSessionId: input.session.id }),
        dataRoot,
        envForProcess: ({ ptyProcessId }) =>
          harnessEnvForProcess({ agentSessionId: input.session.id, ptyProcessId, artifacts }).pipe(
            Effect.withSpan('HarnessLaunchers.envForProcess'),
          ),
      });
    }),
    headless: Effect.fn('HarnessLaunchers.headless')(function* (input) {
      const harness = implementation(input.harness);
      if (harness === null) return yield* unavailable(input.harness);
      return yield* harness.headless.launch(input);
    }),
    sdkWorker: Effect.fn('HarnessLaunchers.sdkWorker')(function* (input) {
      const sdk = implementation(input.session.harness)?.drivers.sdk;
      if (sdk === undefined) return yield* unavailable(input.session.harness);
      const source = yield* sdk.worker(input.session, {
        resume: input.resume,
        environment: input.environment,
        workers: input.workers,
      });
      // The recorder appends into the session folder, so it must exist; a failure here only degrades recording,
      // which the recorder then reports as losses. Voice never refuses to start over it.
      const folder = yield* artifacts
        .prepareProcessArtifacts({ agentSessionId: input.session.id })
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning('Agent session SDK record folder could not be prepared').pipe(
              Effect.annotateLogs({
                agentSessionId: input.session.id,
                sdkExecutionId: input.executionId,
                code: error.code,
                cause: describeOperationalCause(error.cause),
              }),
              Effect.as(artifacts.paths({ agentSessionId: input.session.id })),
            ),
          ),
        );
      return yield* makeLiveWorker({
        ...source,
        connect: recordSdkEvents(source.connect, {
          agentSessionId: input.session.id,
          sdkExecutionId: input.executionId,
          recordPath: folder.sdkEventsPath,
          now,
          publish: events.publish,
        }),
      });
    }),
  });
});

export class HarnessLaunchers extends Context.Service<
  HarnessLaunchers,
  {
    /** A terminal launch envelope for `resume`, which the caller decided with `AgentObservations.resumePlan`. */
    readonly terminal: (input: {
      readonly session: ObservedSession;
      readonly resume: LaunchablePlan;
      readonly options?: HarnessLaunchOptions | undefined;
    }) => Effect.Effect<LaunchPtyProcessInput, HarnessAdapterError>;
    readonly headless: (
      input: HeadlessLaunchContext & { readonly harness: AgentHarness },
    ) => Effect.Effect<LaunchPtyProcessInput, HarnessAdapterError>;
    /**
     * The harness's live Fluidcast `Worker`, built in the caller's scope with its raw connection
     * events recorded to `sdk-events.jsonl`.
     */
    readonly sdkWorker: (input: {
      readonly session: ObservedSession;
      readonly executionId: string;
      readonly resume: LaunchablePlan;
      /** The process-token environment; no `ISAGI_*` hook variables. */
      readonly environment: NodeJS.ProcessEnv;
      /** Optional test-seam overrides; production omits this so each driver uses its own worker. */
      readonly workers?: SdkWorkerFactories | undefined;
    }) => Effect.Effect<Worker, HarnessAdapterError | WorkerSetupError, Scope.Scope>;
  }
>()('isagi/runtime/harnesses/HarnessLaunchers') {
  static readonly layerNoDeps = Layer.effect(HarnessLaunchers, make);
  static readonly layer = HarnessLaunchers.layerNoDeps.pipe(
    Layer.provide([AgentSessionArtifacts.layer, InternalEvents.layer]),
  );
}
