import { Eraser, Square } from 'lucide-react';
import { useEffect, useMemo, useState, type CSSProperties, type ReactNode } from 'react';

import type { AgentHarness, LiveSdkEntryWire, SpawnRecordWire } from '@isagi/shared/contracts';

import { activityCopy } from '../../copy/index.js';
import { clearedOutputStart, formatElapsed, spawnThreadParent } from '../../lib/chat/activity.js';
import type { ChatSession, ChatState } from '../../lib/chat/reducer.js';
import {
  entryItems,
  threadActivity,
  threadItems,
  type TranscriptItem,
} from '../../lib/chat/transcript.js';
import { Markdown } from './Markdown.js';
import type { SidebarResizeHandlers } from './sidebar-resize.js';
import { spawnMetaLine, spawnStatusDotClass } from './spawn-presentation.js';
import { activityLabel, useActivitySince } from './thread-activity.js';
import { ThinkingLine, TranscriptRow } from './TranscriptStream.js';
import { WorkflowVisualizer } from './WorkflowVisualizer.js';

const copy = activityCopy.sidebar;

export interface RightSidebarProps {
  readonly spawn: SpawnRecordWire | null;
  readonly chat: ChatState;
  readonly session: ChatSession;
  readonly harness: AgentHarness;
  readonly harnessName: string;
  readonly width: number;
  readonly resize: SidebarResizeHandlers;
  readonly onClose: () => void;
  readonly messageSpawn: (spawnId: string, text: string) => Promise<void>;
  readonly stopSpawn: (spawnId: string) => Promise<void>;
  readonly readAgentTranscript: (
    spawnId: string,
    agentId: string,
  ) => Promise<readonly LiveSdkEntryWire[]>;
}

/**
 * The pane's right sidebar for one spawn: a sub-agent's live thread, a background shell's log, a
 * markdown artifact, or a dynamic workflow. Inline and resizable while the pane is wide; a sheet
 * over a scrim when the pane is too small for a side-by-side split (the pane's `data-side-overlay`
 * styles decide which). Reply and Stop exist only where the harness says it can do them.
 */
export function RightSidebar(props: RightSidebarProps) {
  const { spawn, width, resize, onClose } = props;
  return (
    <>
      <div className="side-scrim" onClick={onClose} />
      <div className="split-resizer" title={copy.resize} {...resize} />
      <aside
        className="side-panel"
        aria-label={activityCopy.sidebar.label}
        aria-hidden={spawn === null}
        inert={spawn === null}
        style={{ '--side-w': `${width}px` } as CSSProperties}
      >
        {spawn !== null ? <SidebarContent key={spawn.id} {...props} spawn={spawn} /> : null}
      </aside>
    </>
  );
}

function SidebarContent({
  spawn,
  chat,
  session,
  harness,
  harnessName,
  onClose,
  messageSpawn,
  stopSpawn,
  readAgentTranscript,
}: RightSidebarProps & { readonly spawn: SpawnRecordWire }) {
  const [error, setError] = useState<string | null>(null);
  const [stopping, setStopping] = useState(false);
  const running = spawn.status === 'running';
  useEffect(() => {
    if (!running) setStopping(false);
  }, [running]);
  const fail = (cause: unknown) =>
    setError(copy.actionFailed(cause instanceof Error ? cause.message : String(cause)));
  const stop = () => {
    setError(null);
    setStopping(true);
    stopSpawn(spawn.id).catch((cause: unknown) => {
      setStopping(false);
      fail(cause);
    });
  };
  const canStop = spawn.canStop && running;
  const renderItems = (items: readonly TranscriptItem[]) => (
    <SidebarTranscript
      items={items}
      session={session}
      harness={harness}
      harnessName={harnessName}
    />
  );

  const dotClass = spawnStatusDotClass(spawn.status);
  const statusLabel = activityCopy.status[spawn.status];
  const metaLine =
    spawn.kind === 'subagent' ? spawnMetaLine(spawn, session.capabilities.models) : null;

  return (
    <div className="side-main" data-spawn-kind={spawn.kind} data-status={spawn.status}>
      <div className="side-head">
        {spawn.kind === 'subagent' ? (
          <span
            className={dotClass === '' ? 'g-dot' : `g-dot ${dotClass}`}
            role="img"
            aria-label={statusLabel}
            title={statusLabel}
          >
            ⏺
          </span>
        ) : null}
        <span className="side-head-title">{spawn.title}</span>
        <span className="side-head-sub">
          {activityCopy.kind[spawn.kind].toLowerCase()} ·{' '}
          <span className={running ? 'side-head-live' : undefined}>
            {running ? copy.live : copy.ready}
          </span>
        </span>
        {spawn.kind === 'subagent' && canStop ? (
          <button type="button" className="shell-btn danger" disabled={stopping} onClick={stop}>
            <Square size={10} /> {copy.stop}
          </button>
        ) : null}
        <button
          type="button"
          className="side-close"
          title={copy.close}
          aria-label={copy.close}
          onClick={onClose}
        >
          ×
        </button>
      </div>
      {metaLine !== null ? (
        <div className="side-meta-bar" title={metaLine}>
          {metaLine}
        </div>
      ) : null}
      <div className="side-body">
        {spawn.kind === 'subagent' ? (
          <SubagentThread spawn={spawn} chat={chat} session={session} render={renderItems} />
        ) : spawn.kind === 'shell' ? (
          <ShellView
            key={spawn.id}
            spawn={spawn}
            harnessName={harnessName}
            stopping={stopping}
            onStop={canStop ? stop : null}
          />
        ) : spawn.kind === 'artifact' ? (
          <div className="side-artifact">
            {spawn.artifactPath !== undefined ? (
              <div className="side-artifact-path">{spawn.artifactPath}</div>
            ) : null}
            <Markdown source={spawn.outputTail ?? ''} />
          </div>
        ) : spawn.workflow !== undefined ? (
          <WorkflowVisualizer
            spawn={spawn}
            workflow={spawn.workflow}
            harnessName={harnessName}
            readAgentTranscript={readAgentTranscript}
            renderTranscript={(entries, agentRunning) =>
              renderItems(entryItems(entries, agentRunning))
            }
          />
        ) : null}
        {error !== null ? (
          <div className="gutter note-row" role="alert">
            <span className="g-dot note-warn">!</span>
            <span className="note-text note-warn">{error}</span>
          </div>
        ) : null}
      </div>
      {spawn.kind === 'subagent' && spawn.canReply && running ? (
        <ReplyFooter
          onSend={(text) => {
            setError(null);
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

function SidebarTranscript({
  items,
  session,
  harness,
  harnessName,
}: {
  readonly items: readonly TranscriptItem[];
  readonly session: ChatSession;
  readonly harness: AgentHarness;
  readonly harnessName: string;
}) {
  return (
    <div className="side-thread">
      {items.map((item) => (
        <TranscriptRow
          key={item.key}
          item={item}
          session={session}
          harness={harness}
          harnessName={harnessName}
          renderSpawn={undefined}
        />
      ))}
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
  const streaming = items.at(-1)?.kind === 'reply' && items.at(-1)?.key === 'streaming';
  const rawActivity = threadActivity(session, parent, items, running);
  const activity =
    rawActivity ??
    (running && !streaming
      ? ({ kind: 'thinking', since: items.length === 0 ? spawn.startedAt : null } as const)
      : null);
  const since = useActivitySince(activity);
  return (
    <>
      {initialPrompt !== null ? <SubagentPromptBand prompt={initialPrompt} /> : null}
      {items.length === 0 && initialPrompt === null && !running ? (
        <div className="side-empty">{copy.emptyThread}</div>
      ) : null}
      {items.length > 0 ? render(items) : null}
      <ThinkingLine since={since} label={activityLabel(activity)} />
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

/**
 * A background shell: its streamed log, Stop where the harness can stop it, and a Clear that only
 * moves this view's start; the runtime keeps every line.
 */
function ShellView({
  spawn,
  harnessName,
  stopping,
  onStop,
}: {
  readonly spawn: SpawnRecordWire;
  readonly harnessName: string;
  readonly stopping: boolean;
  readonly onStop: (() => void) | null;
}) {
  const command = spawn.command?.trim() || null;
  const log = spawn.outputTail ?? '';
  const [cleared, setCleared] = useState<string | null>(null);
  const running = spawn.status === 'running';
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running]);
  const start = useMemo(() => clearedOutputStart(log, cleared), [log, cleared]);
  const shown = log.slice(start);
  const hiddenLines = start === 0 ? 0 : log.slice(0, start).split('\n').length - 1 || 1;
  return (
    <div className="shell-view">
      <div className="shell-bar">
        <span className={`ov-state-dot ${running ? 'run' : ''}`} />
        <span className="shell-status">
          {running
            ? stopping
              ? `${copy.stop.toLowerCase()}…`
              : copy.running(formatElapsed(now - spawn.startedAt))
            : activityCopy.status[spawn.status]}
        </span>
        <span className="flex-1" />
        <button
          type="button"
          className="shell-btn"
          disabled={shown.length === 0}
          title={copy.clearTitle}
          onClick={() => setCleared(log)}
        >
          <Eraser size={11} /> {copy.clear}
        </button>
        {onStop !== null ? (
          <button type="button" className="shell-btn danger" disabled={stopping} onClick={onStop}>
            <Square size={10} /> {copy.stop}
          </button>
        ) : running ? (
          <span className="shell-nostop" title={copy.noStopTitle(harnessName)}>
            {copy.noStop}
          </span>
        ) : null}
      </div>
      {command !== null ? (
        <pre className="shell-cmd">
          <span className="shell-cmd-prompt" aria-hidden="true">
            ${' '}
          </span>
          {command}
        </pre>
      ) : null}
      {start > 0 ? (
        <button type="button" className="shell-cleared" onClick={() => setCleared(null)}>
          {copy.hiddenLines(hiddenLines)}
        </button>
      ) : null}
      {shown.length > 0 ? (
        <pre className="shell-log">{shown}</pre>
      ) : start === 0 ? (
        <div className="shell-empty">{running ? copy.noOutputYet : copy.noOutput}</div>
      ) : null}
    </div>
  );
}
