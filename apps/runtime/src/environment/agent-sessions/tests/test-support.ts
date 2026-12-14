import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { Effect, Layer } from 'effect';

import type { AgentHarness } from '@isagi/shared/contracts';

import { ProcessTokens } from '../../../access/index.js';
import {
  makeFakeFluidcastSessions,
  type FakeFluidcastSessions,
} from '../../../controllers/fluidcast/testing.js';
import { ControllerRegistry } from '../../../controllers/registry/index.js';
import {
  AgentSessionArtifacts,
  HarnessObservationTargets,
  sdkIncarnation,
} from '../../../harnesses/index.js';
import {
  AgentObservationsWithInternalsLayerNoDeps,
  harnessLaunchersTestLayer,
  programStatusOnlyPtyService,
} from '../../../harnesses/testing.js';
import { InternalEvents } from '../../../platform/events/index.js';
import {
  DataDirectory,
  RuntimeDatabase,
  type RuntimeDrizzleDatabase,
} from '../../../platform/persistence/index.js';
import { makeTestDataDirectory } from '../../../platform/persistence/testing.js';
import { projects, worktrees } from '../../../projects/tables.js';
import {
  LaunchEnvironment,
  PtyForegroundState,
  PtyService,
  type ProgramStatusSnapshot,
  type PtyProcessRow,
} from '../../../pty-processes/index.js';
import { ptyProcesses } from '../../../pty-processes/tables.js';
import type { AgentSessionRow, TerminalSessionRow } from '../../sessions/types.js';
import { agentSessions } from '../../tables.js';
import { AgentSessionAttentionProjection } from '../attention.js';
import { HarnessObservationTargetsLayerNoDeps } from '../observation-targets.js';

/** The session folder of `agentSessionId` under a test data root. */
export function sessionDirectory(dataRoot: string, agentSessionId = 10) {
  return join(dataRoot, 'sessions', 'agent-sessions', String(agentSessionId));
}

/** Writes a session's marker: v2 (no identity), or v1 with a legacy seed (or a null one). */
export function writeMarker(
  dataRoot: string,
  marker: { readonly version: 2 } | { readonly version: 1; readonly seed: string | null },
  agentSessionId = 10,
) {
  const directory = sessionDirectory(dataRoot, agentSessionId);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(directory, 'harness.json'),
    `${JSON.stringify(
      marker.version === 2
        ? { schemaVersion: 2, createdAt: '2026-07-09T00:00:00.000Z' }
        : {
            schemaVersion: 1,
            harnessSessionId: marker.seed,
            updatedAt: '2026-07-09T00:00:00.000Z',
          },
    )}\n`,
    { mode: 0o600 },
  );
}

/** Appends one OSC 7501 report to the session's `program-status.jsonl`, as the PTY capture records it. */
export function appendProgramStatus(
  dataRoot: string,
  input: {
    readonly agentSessionId?: number;
    readonly ptyProcessId: number;
    readonly report: string;
    readonly receivedAt: string;
  },
) {
  const directory = sessionDirectory(dataRoot, input.agentSessionId);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  appendFileSync(
    join(directory, 'program-status.jsonl'),
    `${JSON.stringify({
      schemaVersion: 1,
      receivedAt: input.receivedAt,
      ptyProcessId: input.ptyProcessId,
      report: input.report,
    })}\n`,
  );
}

/** Appends one recorded `WorkerEvent` to the session's `sdk-events.jsonl`, as the SDK recorder writes it. */
export function appendSdkEvent(
  dataRoot: string,
  input: {
    readonly agentSessionId?: number;
    readonly sdkExecutionId: string;
    readonly event: unknown;
    readonly receivedAt: string;
  },
) {
  const directory = sessionDirectory(dataRoot, input.agentSessionId);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  appendFileSync(
    join(directory, 'sdk-events.jsonl'),
    `${JSON.stringify({
      schemaVersion: 1,
      receivedAt: input.receivedAt,
      sdkExecutionId: input.sdkExecutionId,
      event: input.event,
    })}\n`,
  );
}

export function agentSession(overrides: Partial<AgentSessionRow> = {}): AgentSessionRow {
  return {
    id: 10,
    worktreeId: 1,
    harness: 'pi',
    cwd: '/repo/isagi',
    interfaceMode: 'terminal',
    marker: { status: 'valid', diagnostic: null },
    resumeHint: { _tag: 'resume' },
    nativeSessionIdForDiagnostics: 'pi-session-1',
    activePtyProcessId: 20,
    createdAt: '2026-06-18T00:00:00.000Z',
    updatedAt: '2026-06-18T00:00:00.000Z',
    lastSeenAt: null,
    activePtyProcess: ptyProcess({ id: 20 }),
    ...overrides,
  };
}

export function terminalSession(overrides: Partial<TerminalSessionRow> = {}): TerminalSessionRow {
  return {
    id: 30,
    worktreeId: 1,
    cwd: '/repo/isagi',
    shellCommand: 'bash',
    shellArgs: [],
    shellArgsJson: '[]',
    activePtyProcessId: 30,
    createdAt: '2026-06-18T00:00:00.000Z',
    updatedAt: '2026-06-18T00:00:00.000Z',
    activePtyProcess: ptyProcess({ id: 30 }),
    ...overrides,
  };
}

export function ptyProcess(overrides: Partial<PtyProcessRow> = {}): PtyProcessRow {
  return {
    id: 20,
    backend: 'node_pty',
    backendRefJson: '{}',
    command: 'pi',
    args: [],
    argsJson: '[]',
    cwd: '/repo/isagi',
    status: 'running',
    statusReason: null,
    exitCode: null,
    signal: null,
    logMode: 'none',
    logPath: null,
    createdAt: '2026-06-18T00:00:00.000Z',
    updatedAt: '2026-06-18T00:00:00.000Z',
    exitedAt: null,
    lastSeenAt: null,
    ...overrides,
  };
}

export async function seedActiveAgentSession(dataRoot: string, harness: AgentHarness = 'pi') {
  await Effect.runPromise(
    Effect.gen(function* () {
      const database = yield* RuntimeDatabase;
      yield* database.use('seed_attention_relevant_agent_session', (db) => {
        const now = '2026-06-18T00:00:00.000Z';
        db.insert(projects)
          .values({
            id: 1,
            name: 'Isagi',
            rootPath: '/repo/isagi',
            status: 'present',
            createdAt: now,
            updatedAt: now,
            lastSeenAt: now,
            missingReason: null,
          })
          .run();
        db.insert(worktrees)
          .values({
            id: 1,
            projectId: 1,
            path: '/repo/isagi',
            branch: 'main',
            head: null,
            createdAt: now,
            updatedAt: now,
            firstSeenAt: now,
            lastSeenAt: now,
          })
          .run();
        db.insert(ptyProcesses)
          .values({
            id: 20,
            backend: 'node_pty',
            backendRefJson: '{}',
            command: 'pi',
            argsJson: '[]',
            cwd: '/repo/isagi',
            status: 'running',
            statusReason: null,
            exitCode: null,
            signal: null,
            logMode: 'none',
            logPath: null,
            createdAt: now,
            updatedAt: now,
            exitedAt: null,
            lastSeenAt: null,
          })
          .run();
        db.insert(agentSessions)
          .values({
            id: 10,
            worktreeId: 1,
            harness,
            cwd: '/repo/isagi',
            activePtyProcessId: 20,
            createdAt: now,
            updatedAt: now,
            lastSeenAt: now,
          })
          .run();
      });
    }).pipe(Effect.provide(databaseLayer(dataRoot))),
  );
}

/**
 * Seeds durable rows before the projection layer is built, so observation's
 * startup baseline actually sees them. Tests that insert rows
 * inside the projection effect are only exercising the unobserved path.
 */
export function seedRuntimeDatabase(
  dataRoot: string,
  seed: (database: RuntimeDrizzleDatabase) => void,
) {
  return Effect.runPromise(
    Effect.gen(function* () {
      const database = yield* RuntimeDatabase;
      yield* database.use('seed_attention_fixture', seed);
    }).pipe(Effect.provide(databaseLayer(dataRoot))),
  );
}

function databaseLayer(dataRoot: string) {
  return RuntimeDatabase.layer.pipe(Layer.provide(dataDirectoryLayer(dataRoot)));
}

/**
 * The observation stack over a test data root, with the real targets layer over one interaction.
 * `targets` replaces the environment's observation targets with a stub. `fluidcast` is the fake
 * behind the interaction (disabled by default); seed Fluidcast mode with `seedFluidcastMode`.
 * `snapshot` answers the PTY's program-status capture position (none by default).
 */
export function testLayer(
  dataRoot: string,
  options: {
    readonly targets?: Layer.Layer<HarnessObservationTargets>;
    readonly fluidcast?: FakeFluidcastSessions;
    readonly snapshot?: (ptyProcessId: number) => ProgramStatusSnapshot | null;
  } = {},
) {
  const directoryLayer = dataDirectoryLayer(dataRoot);
  const database = RuntimeDatabase.layer.pipe(Layer.provide(directoryLayer));
  const artifacts = AgentSessionArtifacts.layer.pipe(Layer.provide(directoryLayer));
  const internalBus = InternalEvents.layer;
  const foreground = PtyForegroundState.layer;
  const fluidcast = (options.fluidcast ?? makeFakeFluidcastSessions({ availability: 'disabled' }))
    .layer;
  const launchEnvironment = Layer.succeed(LaunchEnvironment, {
    userEnvironment: process.env,
    forProcess: () => Effect.succeed(process.env),
  });
  const registry = ControllerRegistry.layerNoDeps.pipe(
    Layer.provide(harnessLaunchersTestLayer(dataRoot, internalBus)),
    Layer.provide(launchEnvironment),
    Layer.provide(ProcessTokens.layer),
    Layer.provide(internalBus),
  );
  const pty = Layer.succeed(PtyService, programStatusOnlyPtyService(options.snapshot));
  const observations = AgentObservationsWithInternalsLayerNoDeps.pipe(
    Layer.provide(pty),
    Layer.provide(
      options.targets ??
        HarnessObservationTargetsLayerNoDeps.pipe(
          Layer.provide(database),
          Layer.provide(registry),
        ),
    ),
    Layer.provide(artifacts),
    Layer.provide(internalBus),
  );
  const attention = AgentSessionAttentionProjection.layerNoDeps.pipe(
    Layer.provide(database),
    Layer.provide(foreground),
    Layer.provide(observations),
    Layer.provide(registry),
    Layer.provide(fluidcast),
  );
  return Layer.mergeAll(
    attention,
    observations,
    artifacts,
    foreground,
    internalBus,
    database,
    registry,
    fluidcast,
  );
}

/**
 * Puts an agent in Fluidcast mode the way a switch records it: starts a fake session, sets the
 * voice overlay and publishes the `switched` interval, without the switch's admission or cleanup.
 */
export const seedFluidcastMode = Effect.fnUntraced(function* (
  fluidcast: FakeFluidcastSessions,
  input: {
    readonly agentSessionId: number;
    readonly harness: Extract<AgentHarness, 'claude' | 'codex'>;
  },
) {
  const registry = yield* ControllerRegistry;
  const bus = yield* InternalEvents;
  const started = yield* registry.startSdkExecution({
    agentSessionId: input.agentSessionId,
    session: { id: input.agentSessionId, harness: input.harness, cwd: '/repo/isagi' },
    resume: { _tag: 'Fresh' },
  });
  const attached = yield* fluidcast.service.attach({
    agentSessionId: input.agentSessionId,
    harness: input.harness,
  });
  yield* registry.setVoiceOverlay(input.agentSessionId, {
    mode: 'fluidcast',
    fluidcastSessionId: attached.fluidcastSessionId,
    since: attached.since,
  });
  yield* bus.publish({
    type: 'agent_session_execution_changed',
    agentSessionId: input.agentSessionId,
    change: {
      _tag: 'switched',
      interval: { incarnation: sdkIncarnation(started.executionId), since: started.since },
    },
  });
  return { ...attached, executionId: started.executionId };
});

function dataDirectoryLayer(dataRoot: string) {
  return Layer.succeed(DataDirectory, makeTestDataDirectory(dataRoot));
}

// Timing helpers.

export const base = Date.UTC(2026, 6, 9);

export function at(seconds: number, origin = base) {
  return new Date(origin + seconds * 1000).toISOString();
}
