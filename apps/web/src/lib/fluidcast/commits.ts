import { useAtomValue } from '@effect/atom-react';
import { Effect } from 'effect';
import { Atom, Reactivity } from 'effect/reactivity';

import type {
  AgentSessionInteractionMode,
  AgentSessionInteractionOrigin,
  AgentSessionMetadata,
} from '@isagi/shared/contracts';
import { RuntimeApiError } from '@isagi/shared/runtime-client';

import { RuntimeApi } from '../runtime/client.js';
import { keys } from '../state/keys.js';

/**
 * Panes whose interaction switch is in flight, with the mode each is switching to. Frontend
 * interaction state: it only says where the user is waiting, so the pane's toggle for that target
 * shows the running sweep and the cluster goes inert. The runtime owns the mode itself.
 */
export const pendingInteractionSwitchesAtom = Atom.make<
  ReadonlyMap<number, AgentSessionInteractionMode>
>(new Map<number, AgentSessionInteractionMode>()).pipe(Atom.keepAlive);

export const useInteractionSwitchPending = (paneId: number): boolean =>
  useAtomValue(pendingInteractionSwitchesAtom, (pending) => pending.has(paneId));

/** The mode this pane is switching to, or `null` when no switch is in flight. */
export const useInteractionSwitchTarget = (paneId: number): AgentSessionInteractionMode | null =>
  useAtomValue(pendingInteractionSwitchesAtom, (pending) => pending.get(paneId) ?? null);

const updatePending = (paneId: number, mode: AgentSessionInteractionMode | null) =>
  Atom.update(pendingInteractionSwitchesAtom, (current) => {
    if ((current.get(paneId) ?? null) === mode) return current;
    const next = new Map(current);
    if (mode !== null) next.set(paneId, mode);
    else next.delete(paneId);
    return next;
  });

/**
 * Switches one agent pane's controller: its terminal, the Chat UI (`gui`) or Fluidcast. `from` is
 * the controller the user's projection showed; the runtime refuses the switch when the agent has
 * moved on since. `persistDefault` (the pane's GUI ↔ TUI switch) also saves the new interface as
 * the harness's default in `config.yaml`, silently. The write is uninterruptible, so a second click
 * or an unmount never cuts a switch that reached the runtime. Either outcome re-reads the surface
 * (which carries the pane's interaction) and the workspace (status and attention): a failed switch
 * changes the projection too, by recording a failure or keeping a terminal.
 */
export const setPaneInteraction = (input: {
  readonly surfaceId: number;
  readonly paneId: number;
  readonly agentSessionId: number;
  readonly mode: AgentSessionInteractionMode;
  readonly from: AgentSessionInteractionOrigin;
  readonly persistDefault?: boolean;
}) =>
  Effect.gen(function* () {
    const api = yield* RuntimeApi;
    yield* updatePending(input.paneId, input.mode);
    yield* Effect.uninterruptible(
      api.setAgentInteractionMode(input.agentSessionId, {
        mode: input.mode,
        from: input.from,
        ...(input.persistDefault === true ? { persistDefault: true } : {}),
      }),
    );
  }).pipe(
    Effect.ensuring(Reactivity.invalidate([keys.surface(input.surfaceId), keys.workspace])),
    Effect.ensuring(updatePending(input.paneId, null)),
  );

const handoffFailureCodes: ReadonlySet<string> = new Set([
  'fluidcast_session_unreadable',
  'fluidcast_start_failed',
  'agent_terminal_stop_failed',
]);

/** A switch that failed after cleanup began: the pane's own failure panel shows it, so no toast repeats it. */
export function isHandoffFailure(error: unknown): boolean {
  return error instanceof RuntimeApiError && handoffFailureCodes.has(error.apiError.code);
}

/**
 * Where the pane's Fluidcast toggle goes from this projection: a terminal or a Chat UI pane goes to
 * Fluidcast; a Fluidcast pane, or a failed switch to it, goes back to the interface it came from
 * (zero-restart when that is the Chat UI, whose SDK session Fluidcast shared).
 */
export function fluidcastToggleTarget(
  interaction: AgentSessionMetadata['interaction'],
): AgentSessionInteractionMode {
  switch (interaction.mode) {
    case 'terminal':
    case 'gui':
      return 'fluidcast';
    case 'fluidcast':
    case 'fluidcast_failed':
      return interaction.returnInterface;
  }
}

/**
 * Where the pane's GUI ↔ TUI switch goes, or `null` where it is not offered: a terminal goes to the
 * Chat UI only when its harness has one; Fluidcast panes keep the interface they will return to.
 */
export function interfaceToggleTarget(
  interaction: AgentSessionMetadata['interaction'],
): 'terminal' | 'gui' | null {
  if (interaction.mode === 'gui') return 'terminal';
  if (interaction.mode === 'terminal' && interaction.guiSupported) return 'gui';
  return null;
}

/** The `from` of a switch made against this projection of the agent. */
export function interactionOrigin(
  agentSession: AgentSessionMetadata,
): AgentSessionInteractionOrigin {
  const { interaction } = agentSession;
  return {
    generation: interaction.generation,
    fluidcastSessionId: interaction.mode === 'fluidcast' ? interaction.fluidcastSessionId : null,
    processIncarnation: agentSession.processIncarnation,
  };
}
