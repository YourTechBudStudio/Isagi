/**
 * `HarnessLaunchers`: the one way other modules start a harness or read harness quotas/capabilities.
 * It hands each launch to the harness's own driver and never exposes the `Harness` value. It must
 * not depend on `AgentObservations`: controllers depend on this service, and observation reaches
 * live executions through its targets port, so that dependency would be a layer cycle. SDK capture
 * losses therefore travel as internal events.
 */
import type { Skill } from '@yourtechbudstudio/fluidcast-tool-agent/schema';
import { Clock, Context, Effect, Layer, type Scope } from 'effect';

import type { AgentHarness, ApprovalModeId, HarnessQuotaSnapshot } from '@isagi/shared/contracts';

import { describeOperationalCause } from '../platform/diagnostics/index.js';
import { InternalEvents } from '../platform/events/index.js';
import { DataDirectory } from '../platform/persistence/index.js';
import type { LaunchPtyProcessInput } from '../pty-processes/index.js';
import { prepareHarnessIntegrationArtifacts } from './artifacts.js';
import {
  QuotaUnavailable,
  type HeadlessLaunchContext,
  type LaunchablePlan,
  type ObservedSession,
} from './contract.js';
import { launchSettings, readChosenSettings } from './drivers/sdk/chosen-settings.js';
import {
  HarnessCapabilitiesCache,
  makeLiveSdkSession,
  type DriverCapabilities,
  type LiveSdkSession,
  type WorkerSetupError,
} from './drivers/sdk/index.js';
import { harnessEnvForProcess } from './env.js';
import { AgentSessionArtifacts } from './ledger.js';
import { createSdkEventRecorder } from './observation/sdk-recorder.js';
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
  const capabilitiesCache = yield* HarnessCapabilitiesCache;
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
      const cached = yield* capabilitiesCache.get(input.session.harness);
      const cachedSkills = yield* capabilitiesCache.getSkills(
        input.session.harness,
        input.session.cwd,
      );
      const onCapabilitiesRefreshed = (caps: DriverCapabilities) => capabilitiesCache.set(caps);
      const onSkillsRefreshed = (skills: readonly Skill[]) =>
        capabilitiesCache.setSkills(input.session.harness, input.session.cwd, skills);
      const paths = artifacts.paths({ agentSessionId: input.session.id });
      const chosenSettings = readChosenSettings(paths.chosenSettingsPath);
      const initialSettings = launchSettings(input.initialSettings ?? {}, chosenSettings);
      const source = yield* sdk.openSession(input.session, {
        resume: input.resume,
        environment: input.environment,
        initialSettings,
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
      return yield* makeLiveSdkSession({
        executionId: input.executionId,
        harness: input.session.harness,
        source,
        cachedCapabilities: cached,
        cachedSkills,
        initialSettings,
        approvedPlanPath: folder.approvedPlanPath,
        chosenSettingsPath: folder.chosenSettingsPath,
        chosenSettings,
        transcriptMarksPath: folder.transcriptMarksPath,
        onCapabilitiesRefreshed,
        onSkillsRefreshed,
        onEvent: recorder.record,
      });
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
    cachedCapabilities: (harness) => capabilitiesCache.get(harness),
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
       * `model` and `effort` are explicit launch options and win over what the person chose for the
       * session (`gui-settings.json`); `approvalMode` is the harness default from config, which a
       * chosen mode overrides.
       */
      readonly initialSettings?:
        | {
            readonly model?: string | undefined;
            readonly effort?: string | undefined;
            readonly approvalMode?: ApprovalModeId | null | undefined;
          }
        | undefined;
    }) => Effect.Effect<LiveSdkSession, HarnessAdapterError | WorkerSetupError, Scope.Scope>;
    readonly readHarnessQuota: (
      harness: AgentHarness,
      environment: NodeJS.ProcessEnv,
    ) => Effect.Effect<HarnessQuotaSnapshot, QuotaUnavailable>;
    readonly cachedCapabilities: (
      harness: AgentHarness,
    ) => Effect.Effect<DriverCapabilities | null>;
  }
>()('isagi/runtime/harnesses/HarnessLaunchers') {
  static readonly layerNoDeps = Layer.effect(HarnessLaunchers, make);
  static readonly layer = HarnessLaunchers.layerNoDeps.pipe(
    Layer.provide([
      AgentSessionArtifacts.layer,
      InternalEvents.layer,
      HarnessCapabilitiesCache.layer,
    ]),
  );
}
