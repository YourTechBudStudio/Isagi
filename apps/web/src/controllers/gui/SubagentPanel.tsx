import { useMemo, useState, type ReactNode } from 'react';

import type { AgentHarness, SpawnRecordWire } from '@isagi/shared/contracts';

import { activityCopy } from '../../copy/index.js';
import { spawnThreadParent } from '../../lib/chat/activity.js';
import type { ChatSession, ChatState } from '../../lib/chat/reducer.js';
import {
  entryItems,
  threadActivity,
  threadItems,
  type TranscriptItem,
} from '../../lib/chat/transcript.js';
import {
  SidebarErrorBanner,
  SidebarHeader,
  SidebarTranscript,
  SpawnHeaderSubtitle,
  SpawnStopButton,
} from './sidebar-parts.js';
import { spawnMetaLine, spawnStatusDotClass } from './spawn-presentation.js';
import { useThreadActivity } from './thread-activity.js';
import { ThinkingLine } from './TranscriptStream.js';
import { useSpawnStopAction } from './useSpawnStopAction.js';

const copy = activityCopy.sidebar;

export interface SubagentPanelProps {
  readonly spawn: SpawnRecordWire;
  readonly chat: ChatState;
  readonly session: ChatSession;
  readonly harness: AgentHarness;
  readonly harnessName: string;
  readonly onClose: () => void;
  readonly messageSpawn: (spawnId: string, text: string) => Promise<void>;
  readonly stopSpawn: (spawnId: string) => Promise<void>;
}

/**
 * Right-sidebar panel for a sub-agent spawn: status dot, metadata strip, collapsible initial
 * prompt, live thread transcript, and optional Stop / Reply controls.
 */
export function SubagentPanel({
  spawn,
  chat,
  session,
  harness,
  harnessName,
  onClose,
  messageSpawn,
  stopSpawn,
}: SubagentPanelProps) {
  const running = spawn.status === 'running';
  const { error, stopping, clearError, fail, stop } = useSpawnStopAction(
    spawn.id,
    running,
    stopSpawn,
  );
  const canStop = spawn.canStop && running;
  const dotClass = spawnStatusDotClass(spawn.status);
  const statusLabel = activityCopy.status[spawn.status];
  const metaLine = spawnMetaLine(spawn, session.capabilities.models);

  const renderItems = (items: readonly TranscriptItem[]) => (
    <SidebarTranscript
      items={items}
      session={session}
      harness={harness}
      harnessName={harnessName}
    />
  );

  return (
    <div className="side-main" data-spawn-kind="subagent" data-status={spawn.status}>
      <SidebarHeader
        leading={
          <span
            className={dotClass === '' ? 'g-dot' : `g-dot ${dotClass}`}
            role="img"
            aria-label={statusLabel}
            title={statusLabel}
          >
            ⏺
          </span>
        }
        title={spawn.title}
        subtitle={<SpawnHeaderSubtitle kind="subagent" running={running} />}
        actions={canStop ? <SpawnStopButton stopping={stopping} onStop={stop} /> : null}
        onClose={onClose}
      />
      {metaLine !== null ? (
        <div className="side-meta-bar" title={metaLine}>
          {metaLine}
        </div>
      ) : null}
      <div className="side-body">
        <SubagentThread spawn={spawn} chat={chat} session={session} render={renderItems} />
        <SidebarErrorBanner error={error} />
      </div>
      {spawn.canReply && running ? (
        <ReplyFooter
          onSend={(text) => {
            clearError();
            return messageSpawn(spawn.id, text).catch((cause: unknown) => {
              fail(cause);
              throw cause;
            });
          }}
        />
      ) : null}
    </div>
  );
}

const PROMPT_COLLAPSE_CHARS = 220;
const PROMPT_COLLAPSE_LINES = 3;

function SubagentPromptBand({ prompt }: { readonly prompt: string }) {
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

function SubagentThread({
  spawn,
  chat,
  session,
  render,
}: {
  readonly spawn: SpawnRecordWire;
  readonly chat: ChatState;
  readonly session: ChatSession;
  readonly render: (items: readonly TranscriptItem[]) => ReactNode;
}) {
  const running = spawn.status === 'running';
  const parent = useMemo(() => spawnThreadParent(session.history, spawn), [session.history, spawn]);
  const items = useMemo(() => {
    const thread = threadItems(chat, parent, running);
    // A harness that hands over the sub-agent's entries on the spawn itself (rather than in the
    // session history) still draws them.
    return thread.length > 0 || spawn.entries === undefined || spawn.entries.length === 0
      ? thread
      : entryItems(spawn.entries, running);
  }, [chat, parent, running, spawn.entries]);
  const initialPrompt =
    spawn.prompt !== undefined &&
    spawn.prompt !== null &&
    spawn.prompt.trim().length > 0 &&
    items[0]?.kind !== 'user'
      ? spawn.prompt.trim()
      : null;
  const activity = threadActivity(session, parent, items, running, spawn.startedAt);
  const status = useThreadActivity(activity);
  return (
    <>
      {initialPrompt !== null ? <SubagentPromptBand prompt={initialPrompt} /> : null}
      {items.length === 0 && initialPrompt === null && !running ? (
        <div className="side-empty">{copy.emptyThread}</div>
      ) : null}
      {items.length > 0 ? render(items) : null}
      <ThinkingLine visible={status.visible} since={status.since} label={status.label} />
    </>
  );
}

function ReplyFooter({ onSend }: { readonly onSend: (text: string) => Promise<void> }) {
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const send = () => {
    const text = draft.trim();
    if (text === '' || sending) return;
    setSending(true);
    onSend(text)
      .then(() => setDraft(''))
      .catch(() => undefined)
      .finally(() => setSending(false));
  };
  return (
    <div className="side-foot">
      <input
        type="text"
        className="side-input"
        placeholder={copy.replyPlaceholder}
        value={draft}
        disabled={sending}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            send();
          }
        }}
      />
      <button type="button" className="send-pill" disabled={sending} onClick={send}>
        {copy.send}
      </button>
    </div>
  );
}
