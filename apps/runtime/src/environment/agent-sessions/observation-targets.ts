import { eq, inArray, or } from 'drizzle-orm';
import { Effect, Layer } from 'effect';

import {
  ControllerRegistry,
  type HostedSdkExecutionSummary,
} from '../../controllers/registry/index.js';
import {
  HarnessObservationTargets,
  ptyIncarnation,
  sdkIncarnation,
  type ActiveExecution,
  type HarnessObservationTarget,
} from '../../harnesses/index.js';
import { RuntimeDatabase } from '../../platform/persistence/index.js';
import { ptyProcesses } from '../../pty-processes/tables.js';
import { agentSessions } from '../tables.js';

/**
 * The environment's answer to the observation targets port: every agent session with its active
 * execution. Any agent with a hosted SDK execution (GUI or Fluidcast) reports its SDK execution,
 * whatever the stale PTY pointer says; any other agent reports the PTY its pointer names.
 */
export const HarnessObservationTargetsLayerNoDeps = Layer.effect(
  HarnessObservationTargets,
  Effect.gen(function* () {
    const database = yield* RuntimeDatabase;
    const registry = yield* ControllerRegistry;
    return HarnessObservationTargets.of({
      list: (input) =>
        Effect.gen(function* () {
          const hostedList = yield* registry.listHostedSdkExecutions;
          const hostedBySession = new Map<number, HostedSdkExecutionSummary>(
            hostedList.map((entry) => [entry.agentSessionId, entry]),
          );
          const hostedIds = hostedList.map((entry) => entry.agentSessionId);
          return yield* database.use(`harness_observation_targets_${input.mode}`, (db) => {
            const base = db
              .select({
                agentSessionId: agentSessions.id,
                harness: agentSessions.harness,
                cwd: agentSessions.cwd,
                activePtyProcessId: agentSessions.activePtyProcessId,
                status: ptyProcesses.status,
                statusReason: ptyProcesses.statusReason,
                createdAt: ptyProcesses.createdAt,
              })
              .from(agentSessions)
              .leftJoin(ptyProcesses, eq(agentSessions.activePtyProcessId, ptyProcesses.id));
            const rows =
              input.mode === 'live'
                ? base
                    .where(
                      hostedIds.length > 0
                        ? or(
                            inArray(ptyProcesses.status, ['starting', 'running']),
                            inArray(agentSessions.id, hostedIds),
                          )
                        : inArray(ptyProcesses.status, ['starting', 'running']),
                    )
                    .all()
                : input.mode === 'one' && input.id !== undefined
                  ? base.where(eq(agentSessions.id, input.id)).all()
                  : base.all();
            return rows.map((row): HarnessObservationTarget => ({
              agentSessionId: row.agentSessionId,
              harness: row.harness,
              cwd: row.cwd,
              activeExecution: activeExecution(row, hostedBySession.get(row.agentSessionId)),
            }));
          });
        }),
    });
  }),
);

export const HarnessObservationTargetsLayer = HarnessObservationTargetsLayerNoDeps.pipe(
  Layer.provide(ControllerRegistry.layer),
);

function activeExecution(
  row: {
    readonly activePtyProcessId: number | null;
    readonly status: ActivePty['status'];
    readonly statusReason: string | null;
    readonly createdAt: string | null;
  },
  hosted: HostedSdkExecutionSummary | undefined,
): ActiveExecution | null {
  if (hosted !== undefined) {
    return {
      kind: 'sdk',
      incarnation: sdkIncarnation(hosted.executionId),
      executionId: hosted.executionId,
      live: hosted.live,
      since: hosted.since,
    };
  }
  if (row.activePtyProcessId === null || row.createdAt === null) return null;
  return {
    kind: 'pty',
    incarnation: ptyIncarnation(row.activePtyProcessId),
    ptyProcessId: row.activePtyProcessId,
    status: row.status,
    statusReason: row.statusReason,
    since: row.createdAt,
  };
}

type ActivePty = Extract<ActiveExecution, { readonly kind: 'pty' }>;
