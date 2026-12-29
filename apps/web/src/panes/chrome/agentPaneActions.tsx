import { MessageSquare, Mic, SquareTerminal } from 'lucide-react';

import type { AgentSessionMetadata } from '@isagi/shared/contracts';

import type { PaneLeadingAction } from '../../components/PaneActionCluster.js';
import { chatToggleCopy, fluidcastCopy } from '../../copy/index.js';
import {
  fluidcastToggleTarget,
  interfaceToggleTarget,
  useInteractionSwitchTarget,
} from '../../lib/fluidcast/commits.js';
import type { PaneChromeActions } from './usePaneChromeActions.js';

/**
 * The leading actions an agent pane's cluster shows, by controller:
 *
 * - terminal: `GUI ↔ TUI` (to the Chat UI, when the harness has one), then Fluidcast when the
 *   runtime reports it available;
 * - gui: `GUI ↔ TUI` (to the terminal), then Fluidcast (zero-restart, sharing the SDK session);
 * - fluidcast: the Fluidcast toggle, pressed, back to the interface it came from.
 *
 * Only the button for the switch in flight shows the running sweep.
 */
export function agentPaneLeadingActions(
  interaction: AgentSessionMetadata['interaction'],
  chrome: Pick<PaneChromeActions, 'onToggleInteraction' | 'onToggleInterface'>,
  pendingTarget: AgentSessionMetadata['interaction']['mode'] | null,
): readonly PaneLeadingAction[] {
  const actions: PaneLeadingAction[] = [];
  const interfaceTarget = interfaceToggleTarget(interaction);
  if (interfaceTarget !== null) {
    actions.push({
      label: interfaceTarget === 'terminal' ? chatToggleCopy.toTerminal : chatToggleCopy.toGui,
      icon:
        interfaceTarget === 'terminal' ? <SquareTerminal size={13} /> : <MessageSquare size={13} />,
      pressed: false,
      pending: pendingTarget === interfaceTarget,
      onClick: chrome.onToggleInterface,
    });
  }
  const fluidcastAvailable =
    interaction.mode === 'fluidcast' ||
    ((interaction.mode === 'terminal' || interaction.mode === 'gui') &&
      interaction.fluidcast === 'available');
  if (fluidcastAvailable) {
    const target = fluidcastToggleTarget(interaction);
    actions.push({
      label:
        interaction.mode === 'fluidcast'
          ? target === 'gui'
            ? fluidcastCopy.toggle.toChat
            : fluidcastCopy.toggle.toTerminal
          : fluidcastCopy.toggle.toFluidcast,
      icon: <Mic size={13} />,
      pressed: interaction.mode === 'fluidcast',
      pending: pendingTarget === target,
      onClick: chrome.onToggleInteraction,
    });
  }
  return actions;
}

/** `agentPaneLeadingActions` for one pane, with its in-flight switch. */
export function useAgentPaneLeadingActions(
  paneId: number,
  interaction: AgentSessionMetadata['interaction'] | null,
  chrome: Pick<PaneChromeActions, 'onToggleInteraction' | 'onToggleInterface'>,
): readonly PaneLeadingAction[] {
  const pendingTarget = useInteractionSwitchTarget(paneId);
  return interaction === null ? [] : agentPaneLeadingActions(interaction, chrome, pendingTarget);
}
