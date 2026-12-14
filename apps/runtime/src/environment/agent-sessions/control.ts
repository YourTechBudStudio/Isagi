import { Effect } from 'effect';

import type { FluidcastHandoffFailure, HarnessInterface } from '@isagi/shared/contracts';

import type { FluidcastSessions } from '../../controllers/fluidcast/index.js';
import type {
  ControllerRegistry,
  FluidcastSessionId,
  HostedSdkExecution,
} from '../../controllers/registry/index.js';
import type { AgentSessionRow } from '../sessions/types.js';

/**
 * Single ADR 0012 predicate for SDK-backed agent sessions: restarting Isagi auto-relaunches
 * every GUI pane (in-session crashes stay tracked in memory only while the runtime remains open).
 */
export function isSdkExecutionInterruptedByRuntime(
  row: Pick<AgentSessionRow, 'interfaceMode'>,
): boolean {
  return row.interfaceMode === 'gui';
}

/**
 * The agent session's effective controller joined with its live in-memory execution state
 * (`ControllerRegistry` + `FluidcastSessions`), derived strictly from `row.interfaceMode` and
 * any active voice overlay.
 */
export type AgentControl = { readonly generation: number } & (
  | { readonly mode: 'terminal' }
  | {
      readonly mode: 'gui';
      readonly hosted: HostedSdkExecution | null;
    }
  | {
      readonly mode: 'fluidcast';
      readonly fluidcastSessionId: FluidcastSessionId;
      readonly since: string;
      readonly returnInterface: HarnessInterface;
      readonly hosted: HostedSdkExecution | null;
      readonly worker:
        | { readonly state: 'live'; readonly status: 'idle' | 'working' | 'failed' }
        | { readonly state: 'ended'; readonly reason: string };
    }
  | {
      readonly mode: 'fluidcast_failed';
      readonly returnInterface: HarnessInterface;
      readonly failure: FluidcastHandoffFailure;
    }
);

export function readAgentControl(
  registry: Pick<
    ControllerRegistry['Service'],
    'getGeneration' | 'getVoiceOverlay' | 'getHostedSdk'
  >,
  fluidcast: Pick<FluidcastSessions['Service'], 'execution'>,
  session: Pick<AgentSessionRow, 'id' | 'interfaceMode'>,
): Effect.Effect<AgentControl> {
  return Effect.gen(function* () {
    const generation = yield* registry.getGeneration(session.id);
    const overlay = yield* registry.getVoiceOverlay(session.id);
    const hosted = yield* registry.getHostedSdk(session.id);

    if (overlay !== null) {
      if (overlay.mode === 'fluidcast_failed') {
        return {
          mode: 'fluidcast_failed',
          generation,
          returnInterface: session.interfaceMode,
          failure: overlay.failure,
        };
      }
      const execution = fluidcast.execution(overlay.fluidcastSessionId);
      const worker =
        hosted?.status === 'faulted'
          ? ({ state: 'ended', reason: hosted.fault.code } as const)
          : (execution?.worker ?? ({ state: 'ended', reason: 'session_missing' } as const));
      return {
        mode: 'fluidcast',
        generation,
        fluidcastSessionId: overlay.fluidcastSessionId,
        since: overlay.since,
        returnInterface: session.interfaceMode,
        hosted,
        worker,
      };
    }

    if (session.interfaceMode === 'gui') {
      return { mode: 'gui', generation, hosted };
    }

    return { mode: 'terminal', generation };
  });
}
