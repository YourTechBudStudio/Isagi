import { useLayoutEffect, useRef } from 'react';

import type { AgentHarness } from '@isagi/shared/contracts';

import type { ChatSession } from '../../lib/chat/reducer.js';
import type { SwarmAgent } from './swarm-model.js';
import { SwarmAgentLog, type SwarmAgentThread } from './SwarmAgentLog.js';
import { SwarmPanel, type SwarmPanelProps } from './SwarmPanel.js';

export interface SwarmSidebarProps extends SwarmPanelProps {
  /** The agent whose log is open, or `null` for the panel. */
  readonly activeAgentId: string | null;
  readonly readThread: (agent: SwarmAgent) => SwarmAgentThread;
  readonly modelLabel: (agent: SwarmAgent) => string | null;
  readonly session: ChatSession;
  readonly harness: AgentHarness;
  readonly harnessName: string;
  readonly onBack: () => void;
}

/**
 * The sidebar's swarm view: the panel, with one agent's log laid over it when an agent is open. The
 * panel stays mounted underneath, so going back finds its scroll positions, divider and fold as they
 * were, and closing the sidebar drops them all.
 */
export function SwarmSidebar({
  activeAgentId,
  readThread,
  modelLabel,
  session,
  harness,
  harnessName,
  onBack,
  ...panel
}: SwarmSidebarProps) {
  const root = useRef<HTMLDivElement>(null);
  const agent =
    panel.swarm.members.find((member) => member.conversationId === activeAgentId) ?? null;
  const openId = agent?.conversationId ?? null;

  // Keyboard focus follows the swap: to Back when a log opens from the panel, and to the agent's own
  // row on return, or the Agents heading while the list is folded. Focus elsewhere in the pane, such as the composer, is left alone.
  const previousId = useRef(openId);
  useLayoutEffect(() => {
    const previous = previousId.current;
    previousId.current = openId;
    const node = root.current;
    if (!node || previous === openId) return;
    const active = document.activeElement;
    if (active !== null && active !== document.body && !node.contains(active)) return;
    const target =
      openId !== null
        ? node.querySelector<HTMLElement>('[data-swarm-back]')
        : ([...node.querySelectorAll<HTMLElement>('[data-agent-id]')].find(
            (row) => row.dataset.agentId === previous,
          ) ?? node.querySelector<HTMLElement>('button.swarm-section'));
    target?.focus({ preventScroll: true });
  }, [openId]);

  return (
    <div ref={root} className="side-main swarm-side" data-status={panel.swarm.status}>
      <div className="swarm-layer" data-covered={agent !== null} inert={agent !== null}>
        <SwarmPanel {...panel} />
      </div>
      {agent !== null ? (
        <div key={agent.conversationId} className="swarm-layer swarm-layer-log">
          <SwarmAgentLog
            agent={agent}
            modelLabel={modelLabel(agent)}
            thread={readThread(agent)}
            session={session}
            harness={harness}
            harnessName={harnessName}
            onBack={onBack}
            onClose={panel.onClose}
          />
        </div>
      ) : null}
    </div>
  );
}
