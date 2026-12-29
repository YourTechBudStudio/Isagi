import { swarmCopy as copy } from '../../copy/index.js';
import { splitMentions } from '../../lib/chat/mentions.js';
import type { SwarmAgent } from './swarm-model.js';

/** One line of text with the `@name`s of known agents marked. */
export function MentionText({
  text,
  names,
}: {
  readonly text: string;
  readonly names: readonly string[];
}) {
  return splitMentions(text, names).map((part, index) =>
    part.mention ? (
      <span key={index} className="md-mention">
        {part.text}
      </span>
    ) : (
      part.text
    ),
  );
}

/** One agent in the chat row or the panel: name, job when known, and state. Opens its log. */
export function SwarmAgentRow({
  agent,
  selected,
  onOpen,
}: {
  readonly agent: SwarmAgent;
  readonly selected: boolean;
  readonly onOpen: (conversationId: string) => void;
}) {
  return (
    <button
      type="button"
      className={`spawn-btn swarm-agent ${selected ? 'selected' : ''}`}
      aria-pressed={selected}
      data-agent-id={agent.conversationId}
      data-state={agent.state}
      title={agent.job ?? copy.openAgent(agent.name)}
      onClick={() => onOpen(agent.conversationId)}
    >
      <span className="swarm-dot" data-state={agent.state} aria-hidden />
      <span className="spawn-title">@{agent.name}</span>
      <span className="spawn-status">{agent.job}</span>
      <span className="swarm-state" data-state={agent.state}>
        {copy.state[agent.state]}
      </span>
      <span className="spawn-open" aria-hidden>
        ›
      </span>
    </button>
  );
}
