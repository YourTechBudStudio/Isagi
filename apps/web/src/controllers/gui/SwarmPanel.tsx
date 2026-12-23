import { ChevronRight } from 'lucide-react';
import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { VerticalSplitter } from '../../components/VerticalSplitter.js';
import { swarmCopy as copy } from '../../copy/index.js';
import { formatClock } from '../../lib/chat/format.js';
import { Markdown } from './Markdown.js';
import { SidebarErrorBanner, SidebarHeader, SpawnStopButton } from './sidebar-parts.js';
import {
  isLongMessage,
  listedAgents,
  mentionNames,
  swarmCounts,
  type SwarmMessage,
  type SwarmView,
  swarmTitle,
} from './swarm-model.js';
import { SwarmAgentRow } from './swarm-parts.js';
import { useStickToBottom } from './useStickToBottom.js';

export interface SwarmPanelProps {
  readonly swarm: SwarmView;
  readonly stopping: boolean;
  /** Why the last Stop failed. */
  readonly stopError: string | null;
  readonly onStop: () => void;
  readonly onOpenAgent: (conversationId: string) => void;
  readonly onClose: () => void;
}

/**
 * The swarm in the right sidebar: agents above messages, each scrolling on its own, with a handle
 * between them. Folding the agents gives the messages the whole height.
 */
export function SwarmPanel({
  swarm,
  stopping,
  stopError,
  onStop,
  onOpenAgent,
  onClose,
}: SwarmPanelProps) {
  // Keyed on the names themselves: an agent changing state must not re-parse every message.
  const nameKey = mentionNames(swarm.members).join('\n');
  const names = useMemo(() => nameKey.split('\n'), [nameKey]);
  const live = swarm.status === 'live';
  return (
    <>
      <SidebarHeader
        title={<span title={swarmTitle(swarm)}>{swarmTitle(swarm)}</span>}
        subtitle={
          <>
            {copy.kind.toLowerCase()} ·{' '}
            <span className={live ? 'side-head-live' : undefined}>{copy.status[swarm.status]}</span>
          </>
        }
        actions={
          swarm.status !== 'stopped' ? (
            <SpawnStopButton
              stopping={stopping}
              stoppingLabel={copy.stopping}
              title={copy.stopTitle}
              onStop={onStop}
            />
          ) : null
        }
        onClose={onClose}
      />
      {stopError !== null ? (
        <div className="swarm-error">
          <SidebarErrorBanner error={stopError} />
        </div>
      ) : null}
      <div className="swarm-panel">
        <SwarmAgents swarm={swarm} onOpenAgent={onOpenAgent} />
        <SwarmMessages messages={swarm.messages} swarm={swarm} names={names} onOpen={onOpenAgent} />
      </div>
    </>
  );
}

/** The agents list never gets shorter than this, nor takes the messages below `messagesMin`. */
const agentsMin = 64;
const messagesMin = 170;

function SwarmAgents({
  swarm,
  onOpenAgent,
}: {
  readonly swarm: SwarmView;
  readonly onOpenAgent: (conversationId: string) => void;
}) {
  const [open, setOpen] = useState(true);
  // The height the user chose; `null` follows the default share. It caps the list rather than sizing
  // it, so a list shorter than the cap ends at its last agent.
  const [chosen, setChosen] = useState<number | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const [measured, setMeasured] = useState({ height: agentsMin, max: agentsMin });
  const agents = listedAgents(swarm.members);
  const counts = swarmCounts(swarm.members);

  const measure = () => {
    const node = list.current;
    const panel = node?.parentElement;
    if (!node || !panel) return null;
    const room = panel.clientHeight - messagesMin;
    return {
      height: node.offsetHeight,
      max: Math.max(agentsMin, Math.min(node.scrollHeight, room)),
    };
  };
  const measureRef = useRef(measure);
  measureRef.current = measure;
  useLayoutEffect(() => {
    const node = list.current;
    if (!open || !node?.parentElement) return;
    const update = () => {
      const next = measureRef.current();
      if (next === null) return;
      setMeasured((now) => (now.height === next.height && now.max === next.max ? now : next));
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(node);
    observer.observe(node.parentElement);
    return () => observer.disconnect();
  }, [open, agents.length, chosen]);

  const choose = (height: number) => {
    const max = measure()?.max ?? measured.max;
    setChosen(Math.max(agentsMin, Math.min(max, height)));
  };

  return (
    <>
      <button
        type="button"
        className="swarm-section"
        aria-expanded={open}
        title={open ? copy.hideAgents : copy.showAgents}
        onClick={() => setOpen((value) => !value)}
      >
        {copy.agents}
        <span className="swarm-section-note">{open ? counts.agents : copy.summary(counts)}</span>
        <ChevronRight size={13} className="swarm-caret" aria-hidden />
      </button>
      {open ? (
        <>
          <div
            ref={list}
            className="swarm-agents"
            style={
              chosen === null
                ? undefined
                : { maxHeight: `max(${agentsMin}px, min(${chosen}px, 100% - ${messagesMin}px))` }
            }
          >
            {agents.length === 0 ? <div className="side-empty">{copy.noAgents}</div> : null}
            {agents.map((agent) => (
              <SwarmAgentRow
                key={agent.conversationId}
                agent={agent}
                selected={false}
                onOpen={onOpenAgent}
              />
            ))}
          </div>
          <VerticalSplitter
            label={copy.resize}
            title={copy.resizeTitle}
            value={measured.height}
            min={Math.min(agentsMin, measured.height)}
            max={measured.max}
            grows="down"
            valueAt={(clientY) => clientY - (list.current?.getBoundingClientRect().top ?? 0)}
            onChange={choose}
            onReset={() => setChosen(null)}
            className="swarm-splitter"
            gripClassName="swarm-splitter-grip"
          />
        </>
      ) : null}
    </>
  );
}

function SwarmMessages({
  messages,
  swarm,
  names,
  onOpen,
}: {
  readonly messages: readonly SwarmMessage[];
  readonly swarm: SwarmView;
  readonly names: readonly string[];
  readonly onOpen: (conversationId: string) => void;
}) {
  const { scroll, onScroll } = useStickToBottom(messages.length, 0, true);
  const idByName = useMemo(
    () => new Map(swarm.members.map((member) => [member.name, member.conversationId])),
    [swarm.members],
  );
  return (
    <>
      <div className="swarm-section swarm-messages-head">
        {copy.messages}
        <span className="swarm-section-note">{messages.length}</span>
      </div>
      <div
        ref={scroll}
        className="swarm-messages"
        role="log"
        aria-label={copy.messages}
        tabIndex={0}
        onScroll={onScroll}
      >
        <div>
          {messages.length === 0 ? <div className="side-empty">{copy.noMessages}</div> : null}
          {messages.map((message) => (
            <SwarmMessageItem
              key={message.seq}
              message={message}
              authorId={idByName.get(message.author) ?? null}
              names={names}
              onOpen={onOpen}
            />
          ))}
        </div>
      </div>
    </>
  );
}

const SwarmMessageItem = memo(function SwarmMessageItem({
  message,
  authorId,
  names,
  onOpen,
}: {
  readonly message: SwarmMessage;
  /** `null` for the coordinator, whose log is the chat itself. */
  readonly authorId: string | null;
  readonly names: readonly string[];
  readonly onOpen: (conversationId: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const long = isLongMessage(message.text);
  return (
    <article className="swarm-message">
      <header>
        {authorId === null ? (
          <strong>@{message.author}</strong>
        ) : (
          <button
            type="button"
            title={copy.openAgent(message.author)}
            onClick={() => onOpen(authorId)}
          >
            @{message.author}
          </button>
        )}
        <time dateTime={new Date(message.at).toISOString()}>{formatClock(message.at)}</time>
      </header>
      <Markdown
        className={long && !expanded ? 'md swarm-message-cut' : 'md'}
        source={message.text}
        mentions={names}
      />
      {long ? (
        <button
          type="button"
          className="swarm-more"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? copy.collapseMessage : copy.showMessage}
        </button>
      ) : null}
    </article>
  );
});
