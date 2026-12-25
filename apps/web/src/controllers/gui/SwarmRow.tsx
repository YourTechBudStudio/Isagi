import { ChevronRight } from 'lucide-react';
import { useMemo, useState } from 'react';

import { swarmCopy as copy } from '../../copy/index.js';
import { JobTime } from './JobTime.js';
import {
  listedAgents,
  mentionNames,
  messagePreview,
  rowAgents,
  type SwarmAgent,
  type SwarmView,
  swarmDotClass,
  swarmSummary,
  swarmTitle,
} from './swarm-model.js';
import { MentionText, SwarmAgentRow } from './swarm-parts.js';

export interface SwarmRowProps {
  readonly swarm: SwarmView;
  /** The sidebar shows this swarm's panel. */
  readonly selected: boolean;
  /** The agent whose log the sidebar shows, if any. */
  readonly activeAgentId: string | null;
  readonly onOpen: () => void;
  readonly onOpenAgent: (conversationId: string) => void;
}

/**
 * The swarm in the transcript: its title and counts, the latest message, and its agents. The title
 * and the message open the panel, an agent opens its log, and the arrow folds the agents away.
 */
export function SwarmRow({ swarm, selected, activeAgentId, onOpen, onOpenAgent }: SwarmRowProps) {
  const [open, setOpen] = useState(true);
  const names = useMemo(() => mentionNames(swarm.members), [swarm.members]);
  const latest = swarm.messages.at(-1);
  const summary = swarmSummary(swarm);
  const span = useMemo(() => [swarm.span], [swarm.span]);
  const foldLabel = open ? copy.hideAgents : copy.showAgents;
  return (
    <div className="spawn-list">
      <div className="spawn-row swarm-row" data-status={swarm.status}>
        <span
          className={swarmDotClass[swarm.status]}
          role="img"
          aria-label={copy.status[swarm.status]}
          title={copy.status[swarm.status]}
        >
          ⏺
        </span>
        <div className="swarm-box">
          <div className="swarm-top">
            <button
              type="button"
              className={`spawn-btn ${selected ? 'selected' : ''}`}
              aria-pressed={selected}
              title={copy.open}
              onClick={onOpen}
            >
              <span className="spawn-kind agent">{copy.kind}</span>
              <span className="spawn-title" title={swarmTitle(swarm)}>
                {swarmTitle(swarm)}
              </span>
              <span className="spawn-status" title={summary}>
                {summary}
              </span>
              <JobTime stretches={span} />
            </button>
            {swarm.members.length > 0 ? (
              <button
                type="button"
                className="swarm-fold"
                aria-expanded={open}
                aria-label={foldLabel}
                title={foldLabel}
                onClick={() => setOpen((value) => !value)}
              >
                <ChevronRight size={13} className="swarm-caret" aria-hidden />
              </button>
            ) : null}
          </div>
          {latest !== undefined ? (
            <button type="button" className="swarm-latest" title={copy.open} onClick={onOpen}>
              <span className="swarm-num">#{latest.seq}</span>
              <strong>@{latest.author}</strong>
              <span className="swarm-latest-text">
                <MentionText text={messagePreview(latest.text)} names={names} />
              </span>
            </button>
          ) : null}
          {open && swarm.members.length > 0 ? (
            <RowAgentList
              members={swarm.members}
              activeAgentId={activeAgentId}
              onOpenAgent={onOpenAgent}
            />
          ) : null}
        </div>
      </div>
    </div>
  );
}

function RowAgentList({
  members,
  activeAgentId,
  onOpenAgent,
}: {
  readonly members: readonly SwarmAgent[];
  readonly activeAgentId: string | null;
  readonly onOpenAgent: (conversationId: string) => void;
}) {
  const [all, setAll] = useState(false);
  const { shown, folded } = rowAgents(members);
  const listed = all ? listedAgents(members) : shown;
  return (
    <div className="swarm-members">
      {listed.map((agent) => (
        <SwarmAgentRow
          key={agent.conversationId}
          agent={agent}
          selected={agent.conversationId === activeAgentId}
          onOpen={onOpenAgent}
        />
      ))}
      {folded.length > 0 ? (
        <button
          type="button"
          className="swarm-more"
          aria-expanded={all}
          onClick={() => setAll((value) => !value)}
        >
          {all ? copy.showLess : foldedLabel(folded)}
        </button>
      ) : null}
    </div>
  );
}

/** `6 more waiting · @monitor · 1 removed`: everyone folded is accounted for. */
function foldedLabel(folded: readonly SwarmAgent[]): string {
  const waiting = folded.filter((agent) => agent.role === 'agent' && agent.state === 'waiting');
  const helpers = folded.filter((agent) => agent.role !== 'agent' && agent.state !== 'removed');
  const removed = folded.filter((agent) => agent.state === 'removed');
  return [
    waiting.length > 0 ? copy.moreWaiting(waiting.length) : null,
    helpers.length > 0 ? copy.moreHelpers(helpers.map((agent) => agent.name)) : null,
    removed.length > 0 ? copy.moreRemoved(removed.length) : null,
  ]
    .filter((part) => part !== null)
    .join(' · ');
}
