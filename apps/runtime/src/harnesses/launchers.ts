/**
 * `HarnessLaunchers`: the one way other modules start a harness or read harness quotas/capabilities.
 * It hands each launch to the harness's own driver and never exposes the `Harness` value. It must
 * not depend on `AgentObservations`: controllers depend on this service, and observation reaches
 * live executions through its targets port, so that dependency would be a layer cycle. SDK capture
 * losses therefore travel as internal events.
 */
import type { Skill } from '@yourtechbudstudio/fluidcast-tool-agent/schema';
import { Clock, Context, Data, Effect, Layer, type Scope } from 'effect';

import type {
  AgentHarness,
  ApprovalModeId,
  HarnessQuotaSnapshot,
  ResumableGuiSessionWire,
} from '@isagi/shared/contracts';

import { describeOperationalCause } from '../platform/diagnostics/index.js';
import { InternalEvents } from '../platform/events/index.js';
import { DataDirectory } from '../platform/persistence/index.js';
import type { LaunchPtyProcessInput } from '../pty-processes/index.js';
import { prepareHarnessIntegrationArtifacts } from './artifacts.js';
import {
  QuotaUnavailable,
  ResumableSessionsUnavailableError,
  type HeadlessLaunchContext,
  type LaunchablePlan,
  type NativeRef,
  type ObservedSession,
  type ResumableSessionsUnavailable,
  type SdkDriver,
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
import { nativeRef, nativeValue } from './native-ref.js';
import { createSdkEventRecorder } from './observation/sdk-recorder.js';
import { implementation } from './roster.js';
import { HarnessAdapterError, type HarnessLaunchOptions } from './types.js';

export class ResumableTargetError extends Data.TaggedError('ResumableTargetError')<{
  readonly reason: 'not_found' | 'in_use';
  readonly message: string;
}> {}

function encodeResumeToken(harness: AgentHarness, id: string): string {
  return Buffer.from(JSON.stringify({ v: 1, h: harness, id }), 'utf8').toString('base64url');
}

function decodeResumeToken(harness: AgentHarness, token: string): string | null {
  try {
    const parsed = JSON.parse(Buffer.from(token, 'base64url').toString('utf8')) as {
      v?: unknown;
      h?: unknown;
      id?: unknown;
    };
    if (
      parsed.v === 1 &&
      parsed.h === harness &&
      typeof parsed.id === 'string' &&
      parsed.id.length > 0
    ) {
      return parsed.id;
    }
    return null;
  } catch {
    return null;
  }
}

export function listResumableSessionsWithDriver(
  sdk: SdkDriver | undefined,
  input: {
    readonly harness: AgentHarness;
    readonly cwd: string;
    readonly environment: NodeJS.ProcessEnv;
    readonly inUse: readonly NativeRef[];
  },
): Effect.Effect<readonly ResumableGuiSessionWire[], ResumableSessionsUnavailable> {
  return Effect.gen(function* () {
    if (sdk?.listResumableSessions === undefined) {
      return yield* new ResumableSessionsUnavailableError({
        reason: 'unsupported',
        diagnostic: `Harness ${input.harness} does not support resuming sessions in GUI mode.`,
      });
    }
    const candidates = yield* sdk.listResumableSessions({
      cwd: input.cwd,
      environment: input.environment,
    });
    const inUseIds = new Set(input.inUse.map(nativeValue));
    return candidates
      .filter((item) => !item.activeExternally && !inUseIds.has(item.id))
      .map(({ id, activeExternally: _, ...rest }): ResumableGuiSessionWire => ({
        ...rest,
        token: encodeResumeToken(input.harness, id),
      }));
  });
}

export function prepareResumeWithDriver(
  sdk: SdkDriver | undefined,
  input: {
    readonly harness: AgentHarness;
    readonly cwd: string;
    readonly environment: NodeJS.ProcessEnv;
    readonly token: string;
    readonly inUse: readonly NativeRef[];
  },
): Effect.Effect<LaunchablePlan, ResumableSessionsUnavailable | ResumableTargetError> {
  return Effect.gen(function* () {
    if (sdk?.listResumableSessions === undefined) {
      return yield* new ResumableSessionsUnavailableError({
        reason: 'unsupported',
        diagnostic: `Harness ${input.harness} does not support resuming sessions in GUI mode.`,
      });
    }
    const targetId = decodeResumeToken(input.harness, input.token);
    if (targetId === null) {
      return yield* new ResumableTargetError({
        reason: 'not_found',
        message: 'The requested session token is invalid for this harness.',
      });
    }
    const inUseIds = new Set(input.inUse.map(nativeValue));
    if (inUseIds.has(targetId)) {
      return yield* new ResumableTargetError({
        reason: 'in_use',
        message: 'The requested session is already assigned to a pane in this worktree.',
      });
    }
    const matches = yield* sdk.listResumableSessions({
      cwd: input.cwd,
      environment: input.environment,
      targetId,
    });
    const target = matches.find((item) => item.id === targetId);
    if (!target) {
      return yield* new ResumableTargetError({
        reason: 'not_found',
        message: 'The requested session was not found in this worktree.',
      });
    }
    if (target.activeExternally) {
      return yield* new ResumableTargetError({
        reason: 'in_use',
        message: 'The requested session is currently active in an external process.',
      });
    }
    return { _tag: 'Resume', native: nativeRef(target.id) } satisfies LaunchablePlan;
  });
}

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
      const liveSession = yield* makeLiveSdkSession({
        executionId: input.executionId,
        harness: input.session.harness,
        source,
        cachedCapabilities: cached,
        cachedSkills,
        supportsResume: sdk.listResumableSessions !== undefined,
        initialSettings,
        approvedPlanPath: folder.approvedPlanPath,
        chosenSettingsPath: folder.chosenSettingsPath,
        chosenSettings,
        transcriptMarksPath: folder.transcriptMarksPath,
        onCapabilitiesRefreshed,
        onSkillsRefreshed,
        onEvent: recorder.record,
      });
      if (input.explicitResume === true && input.resume._tag === 'Resume') {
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
      /** Only true for explicit user `/resume` switches, not routine relaunches. */
      readonly explicitResume?: boolean | undefined;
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
