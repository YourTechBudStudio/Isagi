import { Clock, type Duration, Effect, Layer } from 'effect';

import type { FluidcastStartFailed, FluidcastUnavailable } from './errors.js';
import type { FluidcastSessionId } from './ids.js';
import {
  FluidcastSessions,
  type FluidcastAttachInput,
  type FluidcastAvailability,
  type FluidcastExecution,
} from './sessions.service.js';
import { fakeSessionsLayer } from './tests/support.js';

export type FakeFluidcastCall =
  | { readonly kind: 'attach'; readonly input: FluidcastAttachInput }
  | { readonly kind: 'detach'; readonly fluidcastSessionId: FluidcastSessionId };

/**
 * A `FluidcastSessions` that builds nothing, for tests of the modules that own its callers. It
 * records every attach and detach in call order, and `onAttach` can hold or fail an attach.
 */
export function makeFakeFluidcastSessions(
  options: {
    readonly availability?: FluidcastAvailability | undefined;
    readonly onAttach?:
      | ((
          input: FluidcastAttachInput,
        ) => Effect.Effect<void, FluidcastUnavailable | FluidcastStartFailed>)
      | undefined;
    readonly onDetach?:
      | ((fluidcastSessionId: FluidcastSessionId) => Effect.Effect<void>)
      | undefined;
    readonly log?: string[] | undefined;
  } = {},
) {
  const calls: FakeFluidcastCall[] = [];
  const sessions = new Map<
    FluidcastSessionId,
    { readonly input: FluidcastAttachInput; execution: FluidcastExecution }
  >();
  let minted = 0;

  const service = FluidcastSessions.of({
    availability: options.availability ?? 'ready',
    attach: (input) =>
      Effect.gen(function* () {
        calls.push({ kind: 'attach', input });
        options.log?.push(`fluidcast.attach:${input.agentSessionId}`);
        if (options.onAttach) yield* options.onAttach(input);
        const fluidcastSessionId = `fc-${++minted}` as FluidcastSessionId;
        const since = new Date(yield* Clock.currentTimeMillis).toISOString();
        sessions.set(fluidcastSessionId, {
          input,
          execution: { since, worker: { state: 'live', status: 'idle' } },
        });
        return { fluidcastSessionId, since };
      }),
    detach: (fluidcastSessionId) =>
      Effect.gen(function* () {
        calls.push({ kind: 'detach', fluidcastSessionId });
        options.log?.push(`fluidcast.detach:${fluidcastSessionId}`);
        if (options.onDetach) yield* options.onDetach(fluidcastSessionId);
        sessions.delete(fluidcastSessionId);
      }),
    current: () => Effect.die('FluidcastSessions.current is not used by this fake'),
    execution: (fluidcastSessionId) => sessions.get(fluidcastSessionId)?.execution,
  });

  return {
    service,
    layer: Layer.succeed(FluidcastSessions, service),
    calls,
    live: () => [...sessions.keys()],
    setStatus: (fluidcastSessionId: FluidcastSessionId, status: 'idle' | 'working' | 'failed') => {
      const session = sessions.get(fluidcastSessionId);
      if (session !== undefined && session.execution.worker.state === 'live')
        session.execution = { since: session.execution.since, worker: { state: 'live', status } };
    },
    fault: (fluidcastSessionId: FluidcastSessionId, reason: string) => {
      const session = sessions.get(fluidcastSessionId);
      if (session !== undefined)
        session.execution = { since: session.execution.since, worker: { state: 'ended', reason } };
    },
  };
}

export type FakeFluidcastSessions = ReturnType<typeof makeFakeFluidcastSessions>;

export function hangingFluidcastSessionsLayer(buildTimeout: Duration.Input) {
  return fakeSessionsLayer({ fakes: [], buildTimeout, builder: () => Effect.never }).layer;
}
