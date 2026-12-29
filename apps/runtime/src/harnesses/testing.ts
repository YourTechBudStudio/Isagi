import type { ToolFault } from '@yourtechbudstudio/fluidcast-harness';
import { Effect, Layer, Queue, Stream, type Cause, type Scope } from 'effect';

import type { AgentHarness, HarnessQuotaSnapshot } from '@isagi/shared/contracts';

import { InternalEvents } from '../platform/events/index.js';
import { DataDirectory, type DatabaseError } from '../platform/persistence/index.js';
import { makeTestDataDirectory } from '../platform/persistence/testing.js';
import { PtyService, type ProgramStatusSnapshot } from '../pty-processes/index.js';
import type { LaunchablePlan, QuotaUnavailable } from './contract.js';
import {
  HarnessControlPlane,
  HarnessLaunchBlocked,
  type HarnessLaunchBlockReason,
} from './control-plane/service.js';
import {
  makeLiveSdkSession,
  type HarnessCapabilities,
  type InteractionResponse,
  type LiveSdkEntry,
  type LiveSdkEvent,
  type LiveSdkSession,
  type LiveSdkSessionSource,
  type LiveSdkSourceCommand,
  type SessionSettings,
} from './drivers/sdk/index.js';
import { LastUsedHarnessSettings } from './last-used-settings.js';
import { HarnessLaunchers } from './launchers.js';
import { AgentSessionArtifacts } from './ledger.js';
import { nativeRef, nativeValue } from './native-ref.js';
import { HarnessObservationTargets, type HarnessObservationTarget } from './observation-targets.js';
import {
  AgentObservations,
  AgentObservationsInternals,
  makeAgentObservationsContext,
  makeAgentObservationsContextWith,
} from './observation/service.js';
import type { AgentObservationView } from './observation/view.js';
import { isImplemented } from './roster.js';

/**
 * Observation's poll steps. Tests drive a pass through them instead of waiting for the interval;
 * `AgentObservationsWithInternalsLayerNoDeps` provides them.
 */
export { AgentObservationsInternals };

/** For fakes of `AgentSessionArtifacts` that fail a write the way the real one does. */
export { AgentSessionArtifactError } from './ledger.js';

/**
 * `AgentObservations.layerNoDeps` plus its poll steps (`AgentObservationsInternals`), built from the same instance.
 * Test-only: the production layers provide the service alone, so the seam stays out of the runtime's service graph.
 */
export const AgentObservationsWithInternalsLayerNoDeps = Layer.effectContext(
  makeAgentObservationsContext,
);

/** As `AgentObservationsWithInternalsLayerNoDeps`, with no periodic poll: every refresh comes from a trigger or a test. */
export const AgentObservationsWithoutPollLayerNoDeps = Layer.effectContext(
  makeAgentObservationsContextWith({ periodicPoll: false }),
);

/** Drives one poll pass (every live session) or, given an id, that one session's live refresh. */
export function pollAgentObservationsForTest(
  agentSessionId?: number,
): Effect.Effect<void, DatabaseError, AgentObservationsInternals> {
  return Effect.flatMap(AgentObservationsInternals, (internals) =>
    agentSessionId === undefined ? internals.pollOnce : internals.pollSession(agentSessionId),
  );
}

export const allowAllHarnessControlPlane: HarnessControlPlane['Service'] = {
  start: Effect.void,
  snapshot: Effect.die('snapshot is not used'),
  refreshInventory: Effect.die('refreshInventory is not used'),
  ensureInventoryReady: Effect.void,
  reconcileDocsForConfigChange: () => Effect.die('reconcileDocsForConfigChange is not used'),
  // Like the real gate, no policy makes an unavailable harness launchable.
  assertCanCreateProcess: (harness) =>
    isImplemented(harness)
      ? Effect.void
      : Effect.fail(
          new HarnessLaunchBlocked({ harness, reason: 'harness_unavailable', diagnostic: null }),
        ),
};
export const AllowAllHarnessControlPlaneLayer = Layer.succeed(
  HarnessControlPlane,
  allowAllHarnessControlPlane,
);

export function blockedHarnessControlPlaneLayer(reason: HarnessLaunchBlockReason) {
  return Layer.succeed(HarnessControlPlane, {
    ...allowAllHarnessControlPlane,
    assertCanCreateProcess: (harness) =>
      Effect.fail(new HarnessLaunchBlocked({ harness, reason, diagnostic: null })),
  });
}

// Internals and builders other modules' tests use; never imported by production code.
export {
  configSchemaReferenceSources,
  isagiDocsContentSources,
  isagiDocsName,
  isagiDocsPackageFiles,
  workflowScaffoldSources,
} from './isagi-docs.js';

/**
 * A `PtyService` for observation tests: it answers only `programStatusSnapshot` (from `snapshot`, null by default);
 * every other method dies, because observation calls nothing else.
 */
export function programStatusOnlyPtyService(
  snapshot: (ptyProcessId: number) => ProgramStatusSnapshot | null = () => null,
): PtyService['Service'] {
  const known = {
    programStatusSnapshot: ({ ptyProcessId }: { readonly ptyProcessId: number }) =>
      Effect.succeed(snapshot(ptyProcessId)),
  };
  return new Proxy(known, {
    get: (target, key) =>
      key in target
        ? target[key as keyof typeof target]
        : () => Effect.die(`PtyService.${String(key)} is not used by observation tests`),
  }) as unknown as PtyService['Service'];
}

export { appendHookRecord, fixtureReports } from './capture-fixtures.js';

/**
 * The real `HarnessLaunchers` over a test data root, with the given event bus: a module test exercises the actual
 * drivers (and the SDK recorder) with its own fake workers.
 */
export function harnessLaunchersTestLayer(
  dataRoot: string,
  events: Layer.Layer<InternalEvents>,
): Layer.Layer<HarnessLaunchers> {
  const directory = Layer.succeed(DataDirectory, makeTestDataDirectory(dataRoot));
  return HarnessLaunchers.layerNoDeps.pipe(
    Layer.provide([
      AgentSessionArtifacts.layer.pipe(Layer.provide(directory)),
      events,
      directory,
      LastUsedHarnessSettings.inMemoryLayer,
    ]),
    // A test data root that cannot take the generated hook files is a broken test, not a case.
    Layer.orDie,
  );
}

export interface FakeLiveSdkSessionHandle {
  readonly session: LiveSdkSession;
  readonly emit: (event: LiveSdkEvent) => Effect.Effect<void>;
  readonly fail: (fault: ToolFault) => Effect.Effect<void>;
  readonly commands: readonly LiveSdkSourceCommand[];
  readonly responses: readonly {
    readonly requestId: string;
    readonly response: InteractionResponse;
  }[];
  readonly cancelledRequestIds: readonly string[];
}

/** Harness-agnostic fake `LiveSdkSession` for controller and service tests outside `harnesses/`. */
export function makeFakeLiveSdkSession(input: {
  readonly executionId?: string;
  readonly harness?: AgentHarness;
  readonly sessionId?: string | null;
  readonly openedArtifactsPath?: string | null;
  readonly initialHistory?: readonly LiveSdkEntry[];
  readonly initialEvents?: readonly LiveSdkEvent[];
  readonly initialFault?: ToolFault;
  readonly onSend?: (
    command: LiveSdkSourceCommand,
    emit: (event: LiveSdkEvent) => Effect.Effect<void>,
  ) => Effect.Effect<void, never, Scope.Scope>;
  readonly capabilities?: Partial<HarnessCapabilities>;
  readonly settings?: Partial<SessionSettings>;
}): Effect.Effect<FakeLiveSdkSessionHandle, never, Scope.Scope> {
  return Effect.gen(function* () {
    const harness = input.harness ?? 'claude';
    const eventQueue = yield* Queue.unbounded<LiveSdkEvent, ToolFault | Cause.Done>();
    if (input.initialFault !== undefined) {
      yield* Queue.fail(eventQueue, input.initialFault);
    } else if (input.initialEvents !== undefined) {
      for (const event of input.initialEvents) {
        yield* Queue.offer(eventQueue, event);
      }
    }
    const commands: LiveSdkSourceCommand[] = [];
    const responses: { readonly requestId: string; readonly response: InteractionResponse }[] = [];
    const cancelledRequestIds: string[] = [];

    const caps: HarnessCapabilities = {
      harness,
      protocolLabel: 'Fake SDK',
      models: [
        {
          id: 'fake-model',
          displayName: 'Fake Model',
          supportedEfforts: ['low', 'medium', 'high'],
          defaultEffort: 'medium',
          supportsImages: true,
        },
      ],
      optionGroups: [
        {
          key: 'approvalMode',
          widget: 'picker',
          label: 'Approval Mode',
          applies: 'now',
          rememberLastUsed: true,
          options: [
            {
              id: 'ask',
              label: 'Ask',
              description: 'Ask before actions',
              tone: 'safe',
              applies: 'now',
              isHarnessDefault: true,
              available: true,
              disabledReason: null,
            },
          ],
        },
      ],
      plan: { supported: true, applies: 'now' },
      supportsSteer: true,
      supportsInterrupt: true,
      supportsImages: true,
      supportsResume: true,
      skills: [],
      updatedAt: new Date(0).toISOString(),
      ...input.capabilities,
    };

    const settings: SessionSettings = {
      model: 'fake-model',
      effort: 'medium',
      options: {},
      effectiveOptions: { approvalMode: 'ask' },
      pendingOptions: {},
      plan: false,
      pendingPlan: null,
      ...input.settings,
    };

    const { skills: fakeSkills, supportsResume, ...driverCaps } = caps;

    const source: LiveSdkSessionSource = {
      initialSessionId: input.sessionId ?? null,
      initialHistory: input.initialHistory ?? [],
      initialSpawns: [],
      handshake: Effect.succeed({ capabilities: driverCaps, settings, context: null }),
      skillRefresh: 'pull',
      discoverSkills: Effect.succeed(fakeSkills),
      connect: (commandsStream) =>
        Stream.unwrap(
          Effect.gen(function* () {
            yield* commandsStream.pipe(
              Stream.runForEach((cmd) =>
                Effect.gen(function* () {
                  commands.push(cmd);
                  if (input.onSend !== undefined) {
                    yield* input.onSend(cmd, (event) =>
                      Queue.offer(eventQueue, event).pipe(Effect.asVoid),
                    );
                  }
                }),
              ),
              Effect.forkScoped,
            );
            return Stream.fromQueue(eventQueue);
          }),
        ),
      ready: Effect.void,
      interrupt: Effect.void,
      respondToPrompt: (requestId, response) =>
        Effect.sync(() => void responses.push({ requestId, response })),
      revisePlan: (requestId, feedback) =>
        Effect.sync(() => {
          responses.push({
            requestId,
            response: { kind: 'plan', decision: 'revise', feedback: feedback.prompt },
          });
          return 'opened_turn' as const;
        }),
      cancelActivePrompt: (requestId) =>
        Effect.sync(() => void cancelledRequestIds.push(requestId)),
      setModel: () => Effect.void,
      setEffort: () => Effect.void,
      setOption: () => Effect.void,
      setPlan: () => Effect.void,
      messageSubagent: () => Effect.void,
      stopSpawn: () => Effect.void,
      stopSwarm: Effect.void,
      readWorkflowAgentTranscript: () => Effect.succeed([]),
    };

    const session = yield* makeLiveSdkSession({
      executionId: input.executionId ?? 'sdk-fake-1',
      harness,
      source,
      supportsResume,
      openedArtifactsPath: input.openedArtifactsPath,
    });

    return {
      session,
      emit: (event) => Queue.offer(eventQueue, event).pipe(Effect.asVoid),
      fail: (fault) => Queue.fail(eventQueue, fault).pipe(Effect.asVoid),
      commands,
      responses,
      cancelledRequestIds,
    };
  });
}

export type FakeQuotaReader = (
  harness: AgentHarness,
  environment: NodeJS.ProcessEnv,
) => Effect.Effect<HarnessQuotaSnapshot, QuotaUnavailable>;

/** A `Resume` plan for a native session ID, for tests outside `harnesses/` that cannot construct a `NativeRef`. */
export function resumePlanForTest(nativeSessionId: string): LaunchablePlan {
  return { _tag: 'Resume', native: nativeRef(nativeSessionId) };
}

/** The native session ID a plan resumes, or null for `Fresh`: lets a test outside `harnesses/` assert a plan. */
export function resumedIdForTest(plan: LaunchablePlan): string | null {
  return plan._tag === 'Resume' ? nativeValue(plan.native) : null;
}

/** A view for fakes: a valid v2 marker, idle, not ready, no turns, a fresh hint; `overrides` replace fields. */
export function observationViewForTest(
  overrides: Partial<AgentObservationView> = {},
): AgentObservationView {
  return {
    marker: { status: 'valid', version: 2 },
    live: false,
    observed: true,
    attention: 'idle',
    activity: 'idle',
    blockedKind: null,
    ready: false,
    turns: [],
    gaps: [],
    conversationHasTurn: false,
    resumeHint: { _tag: 'fresh' },
    description: { displayName: 'Pi', nativeSessionId: null },
    unreadable: [],
    degraded: [],
    ...overrides,
  };
}

/**
 * The real `AgentObservations` (with its internals) over a test data root, for tests outside `harnesses/`: `targets`
 * answers the targets port, `snapshot` each PTY's capture position, and `events` is the bus it subscribes to (a fresh
 * one by default).
 */
export function agentObservationsTestLayer(input: {
  readonly dataRoot: string;
  readonly targets: () => readonly HarnessObservationTarget[];
  readonly snapshot?: (ptyProcessId: number) => ProgramStatusSnapshot | null;
  readonly events?: Layer.Layer<InternalEvents>;
}): Layer.Layer<AgentObservations | AgentObservationsInternals> {
  const directory = Layer.succeed(DataDirectory, makeTestDataDirectory(input.dataRoot));
  return AgentObservationsWithInternalsLayerNoDeps.pipe(
    Layer.provide(
      Layer.succeed(HarnessObservationTargets, {
        list: (request) =>
          Effect.sync(() =>
            input
              .targets()
              .filter((target) => request.mode !== 'one' || target.agentSessionId === request.id),
          ),
      }),
    ),
    Layer.provide(AgentSessionArtifacts.layer.pipe(Layer.provide(directory))),
    Layer.provide(input.events ?? InternalEvents.layer),
    Layer.provide(Layer.succeed(PtyService, programStatusOnlyPtyService(input.snapshot))),
  );
}
