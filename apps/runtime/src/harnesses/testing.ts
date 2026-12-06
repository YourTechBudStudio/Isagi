import { Effect, Layer } from 'effect';

import { InternalEvents } from '../platform/events/index.js';
import { DataDirectory, type DatabaseError } from '../platform/persistence/index.js';
import { makeTestDataDirectory } from '../platform/persistence/testing.js';
import { PtyService, type ProgramStatusSnapshot } from '../pty-processes/index.js';
import type { LaunchablePlan } from './contract.js';
import {
  HarnessControlPlane,
  HarnessLaunchBlocked,
  type HarnessLaunchBlockReason,
} from './control-plane/service.js';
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
  acceptPolicy: () => Effect.die('acceptPolicy is not used'),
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
    Layer.provide([AgentSessionArtifacts.layer.pipe(Layer.provide(directory)), events, directory]),
    // A test data root that cannot take the generated hook files is a broken test, not a case.
    Layer.orDie,
  );
}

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
