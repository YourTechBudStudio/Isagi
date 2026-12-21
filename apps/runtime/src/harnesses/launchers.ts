/**
 * `HarnessLaunchers`: the one way other modules start a harness or read harness quotas/capabilities.
 * It hands each launch to the harness's own driver and never exposes the `Harness` value. It must
 * not depend on `AgentObservations`: controllers depend on this service, and observation reaches
 * live executions through its targets port, so that dependency would be a layer cycle. SDK capture
 * losses therefore travel as internal events.
 */
import { ToolFault } from '@yourtechbudstudio/fluidcast-harness';
import { Clock, Context, Effect, Layer, type Scope } from 'effect';

import type {
  AgentHarness,
  HarnessQuotaSnapshot,
  ResumableGuiSessionWire,
} from '@isagi/shared/contracts';
import { globalConfigPath } from '@isagi/shared/global-config';

import { describeOperationalCause } from '../platform/diagnostics/index.js';
import { InternalEvents } from '../platform/events/index.js';
import { DataDirectory } from '../platform/persistence/index.js';
import type { LaunchPtyProcessInput } from '../pty-processes/index.js';
import { prepareHarnessIntegrationArtifacts } from './artifacts.js';
import {
  QuotaUnavailable,
  type HeadlessLaunchContext,
  type LaunchablePlan,
  type NativeRef,
  type ObservedSession,
  type ResumableSessionsUnavailable,
} from './contract.js';
import {
  launchSettings,
  readChosenSettings,
  type LaunchSettingsInput,
} from './drivers/sdk/chosen-settings.js';
import {
  makeLiveSdkSession,
  type LiveSdkSession,
  type WorkerSetupError,
} from './drivers/sdk/index.js';
import { harnessEnvForProcess } from './env.js';
import { LastUsedHarnessSettings } from './last-used-settings.js';
import { AgentSessionArtifacts } from './ledger.js';
import { nativeValue } from './native-ref.js';
import {
  createSdkEventRecorder,
  recordSdkConversationReset,
  recordSdkSessionReplaced,
} from './observation/sdk-recorder.js';
import {
  listResumableSessionsWithDriver,
  prepareResumeWithDriver,
  ResumableTargetError,
} from './resume.js';
import { implementation } from './roster.js';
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
  const lastUsed = yield* LastUsedHarnessSettings;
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
    sdkSession: Effect.fn('HarnessLaunchers.sdkSession')(function* (input) {
      const sdk = implementation(input.session.harness)?.drivers.sdk;
      if (sdk === undefined) return yield* unavailable(input.session.harness);
      const paths = artifacts.paths({ agentSessionId: input.session.id });
      const chosenSettings = readChosenSettings(paths.chosenSettingsPath);
      const initialSettings = launchSettings(input.initialSettings ?? {}, chosenSettings);
      const lastUsedSettings =
        input.resume._tag === 'Fresh' ? yield* lastUsed.read(input.session.harness) : undefined;
      const source = yield* sdk.openSession(input.session, {
        resume: input.resume,
        environment: input.environment,
        rewindStatePath: paths.rewindStatePath,
        initialSettings,
        lastUsedSettings,
        onQuotaObserved: (ev) =>
          events.publish({
            type: 'harness_quota_observed',
            harness: ev.harness,
            rejected: ev.rejected,
            resetsAt: ev.resetsAt,
          }),
      });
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
              Effect.as(paths),
            ),
          ),
        );
      const recorder = createSdkEventRecorder({
        agentSessionId: input.session.id,
        sdkExecutionId: input.executionId,
        recordPath: folder.sdkEventsPath,
        now,
        publish: events.publish,
      });
      yield* Effect.addFinalizer(() => recorder.flushPendingGap);
      const liveSession = yield* makeLiveSdkSession({
        executionId: input.executionId,
        harness: input.session.harness,
        source,
        supportsResume: sdk.listResumableSessions !== undefined,
        initialSettings,
        configPath: globalConfigPath(dataRoot),
        approvedPlanPath: folder.approvedPlanPath,
        openedArtifactsPath: folder.openedArtifactsPath,
        chosenSettingsPath: folder.chosenSettingsPath,
        chosenSettings,
        transcriptMarksPath: folder.transcriptMarksPath,
        onChosenSetting: (field, value) => lastUsed.record(input.session.harness, field, value),
        onChosenOption: (key, id) => lastUsed.recordOption(input.session.harness, key, id),
        onEvent: recorder.record,
        onConversationReset: () =>
          recordSdkConversationReset({
            agentSessionId: input.session.id,
            sdkExecutionId: input.executionId,
            recordPath: folder.sdkEventsPath,
            now,
            publish: events.publish,
          }).pipe(Effect.mapError(() => new ToolFault({ reason: 'RewindResetRecordFailed' }))),
        onSessionReplaced: (sessionId) =>
          recordSdkSessionReplaced({
            agentSessionId: input.session.id,
            sdkExecutionId: input.executionId,
            recordPath: folder.sdkEventsPath,
            now,
            publish: events.publish,
            sessionId,
          }).pipe(Effect.mapError(() => new ToolFault({ reason: 'RewindSessionRecordFailed' }))),
      });
      if (input.resume._tag === 'Resume' && input.resume.origin === 'user_switch') {
        yield* recorder.recordResumedSession(nativeValue(input.resume.native));
      }
      return liveSession;
    }),
    listResumableSessions: Effect.fn('HarnessLaunchers.listResumableSessions')(function* (input) {
      return yield* listResumableSessionsWithDriver(
        implementation(input.harness)?.drivers.sdk,
        input,
      );
    }),
    prepareResume: Effect.fn('HarnessLaunchers.prepareResume')(function* (input) {
      return yield* prepareResumeWithDriver(implementation(input.harness)?.drivers.sdk, input);
    }),
    readHarnessQuota: Effect.fn('HarnessLaunchers.readHarnessQuota')(function* (
      harness: AgentHarness,
      environment: NodeJS.ProcessEnv,
    ) {
      const reader = implementation(harness)?.readQuota;
      if (reader === undefined) {
        return yield* new QuotaUnavailable({
          harness,
          reason: 'unsupported',
          diagnostic: `Quota probing is not supported for ${harness}.`,
        });
      }
      return yield* reader(environment);
    }),
  });
});

export class HarnessLaunchers extends Context.Service<
  HarnessLaunchers,
  {
    readonly terminal: (input: {
      readonly session: ObservedSession;
      readonly resume: LaunchablePlan;
      readonly options?: HarnessLaunchOptions | undefined;
    }) => Effect.Effect<LaunchPtyProcessInput, HarnessAdapterError>;
    readonly headless: (
      input: HeadlessLaunchContext & { readonly harness: AgentHarness },
    ) => Effect.Effect<LaunchPtyProcessInput, HarnessAdapterError>;
    readonly sdkSession: (input: {
      readonly session: ObservedSession;
      readonly executionId: string;
      readonly resume: LaunchablePlan;
      /** The process-token environment only; no `ISAGI_*` hook variables. */
      readonly environment: NodeJS.ProcessEnv;
      /**
       * `model`, `effort`, and `explicitOptions` are explicit launch options and win over what the
       * person chose for the session (`gui-settings.json`); `configOptions` are harness defaults
       * from `config.yaml`, which chosen options override.
       */
      readonly initialSettings?: LaunchSettingsInput | undefined;
    }) => Effect.Effect<LiveSdkSession, HarnessAdapterError | WorkerSetupError, Scope.Scope>;
    readonly readHarnessQuota: (
      harness: AgentHarness,
      environment: NodeJS.ProcessEnv,
    ) => Effect.Effect<HarnessQuotaSnapshot, QuotaUnavailable>;
    readonly listResumableSessions: (input: {
      readonly harness: AgentHarness;
      readonly cwd: string;
      readonly environment: NodeJS.ProcessEnv;
      readonly inUse: readonly NativeRef[];
    }) => Effect.Effect<readonly ResumableGuiSessionWire[], ResumableSessionsUnavailable>;
    readonly prepareResume: (input: {
      readonly harness: AgentHarness;
      readonly cwd: string;
      readonly environment: NodeJS.ProcessEnv;
      readonly token: string;
      readonly inUse: readonly NativeRef[];
    }) => Effect.Effect<LaunchablePlan, ResumableSessionsUnavailable | ResumableTargetError>;
  }
>()('isagi/runtime/harnesses/HarnessLaunchers') {
  static readonly layerNoDeps = Layer.effect(HarnessLaunchers, make);
  static readonly layer = HarnessLaunchers.layerNoDeps.pipe(
    Layer.provide([
      AgentSessionArtifacts.layer,
      InternalEvents.layer,
      LastUsedHarnessSettings.layer,
    ]),
  );
}
