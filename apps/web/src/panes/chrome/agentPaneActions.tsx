import { MessageSquare, Mic, SquareTerminal } from 'lucide-react';

import type { AgentSessionMetadata } from '@isagi/shared/contracts';

import type { ContextMenuItem } from '../../components/ContextMenu.js';
import type { PaneLeadingAction } from '../../components/PaneActionCluster.js';
import { chatToggleCopy, fluidcastCopy } from '../../copy/index.js';
import {
  fluidcastToggleTarget,
  interfaceToggleTarget,
  useInteractionSwitchTarget,
} from '../../lib/fluidcast/commits.js';
import type { IconType } from '../../lib/icon.js';
import type { PaneChromeActions } from './usePaneChromeActions.js';

interface AgentLeadingActionSpec {
  readonly label: string;
  readonly icon: IconType;
  readonly pressed: boolean;
  readonly pending: boolean;
  readonly onSelect: () => void;
}

/**
 * Single source of truth for an agent pane's leading actions, by controller:
 *
 * - terminal: `GUI ↔ TUI` (to the Chat UI, when the harness has one), then Fluidcast when the
 *   runtime reports it available;
 * - gui: `GUI ↔ TUI` (to the terminal), then Fluidcast (zero-restart, sharing the SDK session);
 * - fluidcast: the Fluidcast toggle, pressed, back to the interface it came from.
 *
 * Only the action for the switch in flight shows the running sweep.
 */
function agentPaneLeadingActionSpecs(
  interaction: AgentSessionMetadata['interaction'],
  chrome: Pick<PaneChromeActions, 'onToggleInteraction' | 'onToggleInterface'>,
  pendingTarget: AgentSessionMetadata['interaction']['mode'] | null,
): readonly AgentLeadingActionSpec[] {
  const actions: AgentLeadingActionSpec[] = [];
  const interfaceTarget = interfaceToggleTarget(interaction);
  if (interfaceTarget !== null) {
    actions.push({
      label: interfaceTarget === 'terminal' ? chatToggleCopy.toTerminal : chatToggleCopy.toGui,
      icon: interfaceTarget === 'terminal' ? SquareTerminal : MessageSquare,
      pressed: false,
      pending: pendingTarget === interfaceTarget,
      onSelect: chrome.onToggleInterface,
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
      icon: Mic,
      pressed: interaction.mode === 'fluidcast',
      pending: pendingTarget === target,
      onSelect: chrome.onToggleInteraction,
    });
  }
  return actions;
}

/** Leading actions formatted as desktop header cluster buttons. */
export function agentPaneLeadingActions(
  interaction: AgentSessionMetadata['interaction'],
  chrome: Pick<PaneChromeActions, 'onToggleInteraction' | 'onToggleInterface'>,
  pendingTarget: AgentSessionMetadata['interaction']['mode'] | null,
): readonly PaneLeadingAction[] {
  return agentPaneLeadingActionSpecs(interaction, chrome, pendingTarget).map((spec) => {
    const Icon = spec.icon;
    return {
      label: spec.label,
      icon: <Icon size={13} />,
      pressed: spec.pressed,
      pending: spec.pending,
      onClick: spec.onSelect,
    };
  });
}

/** Leading actions formatted as `ContextMenuItem`s for touch action sheets. */
export function agentPaneMenuItems(
  interaction: AgentSessionMetadata['interaction'],
  chrome: Pick<PaneChromeActions, 'onToggleInteraction' | 'onToggleInterface' | 'locked'>,
  pendingTarget: AgentSessionMetadata['interaction']['mode'] | null,
): ContextMenuItem[] {
  return agentPaneLeadingActionSpecs(interaction, chrome, pendingTarget).map((spec) => ({
    label: spec.label,
    icon: spec.icon,
    pending: spec.pending,
    disabled: chrome.locked,
    onSelect: spec.onSelect,
  }));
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

/** `agentPaneMenuItems` for one pane, with its in-flight switch. */
export function useAgentPaneMenuItems(
  paneId: number,
  interaction: AgentSessionMetadata['interaction'] | null,
  chrome: Pick<PaneChromeActions, 'onToggleInteraction' | 'onToggleInterface' | 'locked'>,
): readonly ContextMenuItem[] {
  const pendingTarget = useInteractionSwitchTarget(paneId);
  return interaction === null ? [] : agentPaneMenuItems(interaction, chrome, pendingTarget);
}
