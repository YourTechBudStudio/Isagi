import { useState, type ReactNode } from 'react';

import { activityCopy } from '../../copy/index.js';
import type { TranscriptItem } from '../../lib/chat/transcript.js';
import { ThinkingLine } from './TranscriptStream.js';

const copy = activityCopy.sidebar;

const PROMPT_COLLAPSE_CHARS = 220;
const PROMPT_COLLAPSE_LINES = 3;

function PromptBand({ prompt }: { readonly prompt: string }) {
  const [expanded, setExpanded] = useState(false);
  const collapsible =
    prompt.length > PROMPT_COLLAPSE_CHARS || prompt.split('\n').length > PROMPT_COLLAPSE_LINES;
  return (
    <div className="user-band side-prompt">
      <span className="chev">❯</span>
      <div className="text">
        <div className={collapsible && !expanded ? 'side-prompt-text clamped' : 'side-prompt-text'}>
          {prompt}
        </div>
        {collapsible ? (
          <button
            type="button"
            className="side-prompt-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
          >
            {expanded ? copy.collapsePrompt : copy.showFullPrompt}
          </button>
        ) : null}
      </div>
    </div>
  );
}

/**
 * One agent's thread in the sidebar: its opening prompt, its transcript, and the line saying what it
 * is doing now. Sub-agents and swarm agents both draw it, each from its own source.
 */
export function AgentThread({
  prompt,
  items,
  running,
  status,
  render,
}: {
  /** The opening prompt, or `null` when unknown or already the first item. */
  readonly prompt: string | null;
  readonly items: readonly TranscriptItem[];
  readonly running: boolean;
  readonly status: {
    readonly visible: boolean;
    readonly since: number | null;
    readonly label: string;
    readonly wholeSeconds?: boolean;
  };
  readonly render: (items: readonly TranscriptItem[]) => ReactNode;
}) {
  return (
    <>
      {prompt !== null ? <PromptBand prompt={prompt} /> : null}
      {items.length === 0 && prompt === null && !running ? (
        <div className="side-empty">{copy.emptyThread}</div>
      ) : null}
      {items.length > 0 ? render(items) : null}
      <ThinkingLine
        visible={status.visible}
        since={status.since}
        label={status.label}
        wholeSeconds={status.wholeSeconds}
      />
    </>
  );
}
