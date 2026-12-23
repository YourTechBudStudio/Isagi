import type { AgentHarness } from '@isagi/shared/contracts';

import { swarmCopy as copy } from '../../copy/index.js';
import type { ChatSession } from '../../lib/chat/reducer.js';
import type { TranscriptItem } from '../../lib/chat/transcript.js';
import { AgentThread } from './AgentThread.js';
import { SidebarHeader, SidebarTranscript } from './sidebar-parts.js';
import type { SwarmAgent } from './swarm-model.js';

/** One swarm agent's transcript, as its log draws it. */
export interface SwarmAgentThread {
  /** The opening prompt, when it is not already the first item. */
  readonly prompt: string | null;
  readonly items: readonly TranscriptItem[];
  /** When the current stretch of work began, if known. */
  readonly workingSince: number | null;
}

/**
 * One agent's log, in the sidebar space the panel uses. Every duration in it is in whole seconds,
 * which is all the agent's own log records.
 */
export function SwarmAgentLog({
  agent,
  modelLabel,
  thread,
  session,
  harness,
  harnessName,
  onBack,
  onClose,
}: {
  readonly agent: SwarmAgent;
  readonly modelLabel: string | null;
  readonly thread: SwarmAgentThread;
  readonly session: ChatSession;
  readonly harness: AgentHarness;
  readonly harnessName: string;
  readonly onBack: () => void;
  readonly onClose: () => void;
}) {
  const working = agent.state === 'working';
  return (
    <>
      <div className="swarm-back">
        <button type="button" className="wf-back" data-swarm-back onClick={onBack}>
          {copy.back}
        </button>
      </div>
      <SidebarHeader
        leading={<span className="swarm-dot" data-state={agent.state} aria-hidden />}
        title={`@${agent.name}`}
        subtitle={
          <>
            {copy.agentKind} ·{' '}
            <span className={working ? 'side-head-live' : undefined}>
              {copy.state[agent.state]}
            </span>
          </>
        }
        onClose={onClose}
      />
      {modelLabel !== null ? <div className="side-meta-bar">{modelLabel}</div> : null}
      <div className="side-body">
        <AgentThread
          prompt={thread.prompt}
          items={thread.items}
          running={working}
          // "Working", not "Thinking": the agent may be inside a command.
          status={{
            visible: working,
            since: working ? thread.workingSince : null,
            label: copy.working,
            wholeSeconds: true,
          }}
          render={(items) => (
            <SidebarTranscript
              items={items}
              session={session}
              harness={harness}
              harnessName={harnessName}
              wholeSeconds
            />
          )}
        />
      </div>
    </>
  );
}
