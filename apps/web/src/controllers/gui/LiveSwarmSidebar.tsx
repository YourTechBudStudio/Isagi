import { useMemo } from 'react';

import type { AgentHarness, SwarmWire } from '@isagi/shared/contracts';

import type { ChatSession, ChatState } from '../../lib/chat/reducer.js';
import { threadItems } from '../../lib/chat/transcript.js';
import { spawnModelLabel } from './spawn-presentation.js';
import type { SwarmAgentThread } from './SwarmAgentLog.js';
import { SwarmSidebar } from './SwarmSidebar.js';
import { useSwarmStopAction } from './useSwarmStopAction.js';

/** The session's swarm in the right sidebar: the panel, or one agent's log read from the history. */
export function LiveSwarmSidebar({
  swarm,
  agentId,
  chat,
  session,
  harness,
  harnessName,
  onOpenAgent,
  onClose,
  stopSwarm,
}: {
  readonly swarm: SwarmWire;
  /** The conversation id of the agent whose log is open, or `null` for the panel. */
  readonly agentId: string | null;
  readonly chat: ChatState;
  readonly session: ChatSession;
  readonly harness: AgentHarness;
  readonly harnessName: string;
  readonly onOpenAgent: (agentId: string | null) => void;
  readonly onClose: () => void;
  readonly stopSwarm: () => Promise<void>;
}) {
  const { stopping, error, stop } = useSwarmStopAction(swarm.status, stopSwarm);
  const agent = swarm.members.find((member) => member.conversationId === agentId) ?? null;
  const working = agent?.state === 'working';
  const briefSeq = agent?.briefSeq ?? null;
  const brief = useMemo(
    () => swarm.messages.find((message) => message.seq === briefSeq)?.text.trim() || null,
    [swarm.messages, briefSeq],
  );
  const items = useMemo(
    () => (agentId === null ? [] : threadItems(chat, agentId, working)),
    [chat, agentId, working],
  );
  const thread: SwarmAgentThread = {
    prompt: items[0]?.kind === 'user' ? null : brief,
    items,
    workingSince: agent?.workingSince ?? null,
  };
  return (
    <SwarmSidebar
      swarm={swarm}
      openAgent={
        agent === null
          ? null
          : {
              agent,
              thread,
              modelLabel: spawnModelLabel(agent.model, session.capabilities.models),
            }
      }
      session={session}
      harness={harness}
      harnessName={harnessName}
      stopping={stopping}
      stopError={error}
      onStop={stop}
      onOpenAgent={onOpenAgent}
      onBack={() => onOpenAgent(null)}
      onClose={onClose}
    />
  );
}
