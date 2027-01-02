import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from 'react';

import type { ArtifactDescriptorWire, AttachmentRefWire } from '@isagi/shared/contracts';

import {
  chatMessageActionsCopy,
  chatRewindCopy,
  chatTranscriptCopy,
  compactionCopy,
  noticeCopy,
  swarmWorkingCopy,
} from '../../copy/index.js';
import { replacementBlock, type ReplacementBlock } from '../../lib/chat/activity.js';
import { linkCandidate, linkFragment, type ReplyArtifacts } from '../../lib/chat/artifacts.js';
import { isCompactionNotice, type CompactionNoticeCode } from '../../lib/chat/compaction-run.js';
import { formatClock, formatMessageTime } from '../../lib/chat/format.js';
import { splitMarkdownBlocks } from '../../lib/chat/markdown.js';
import type { OutboxItem } from '../../lib/chat/outbox.js';
import type { ChatSession, ChatState, TranscriptExtra } from '../../lib/chat/reducer.js';
import {
  checklistGlyph,
  formatDuration,
  formatWholeSeconds,
  isChecklistComplete,
  type StatusStep,
  type TranscriptItem,
} from '../../lib/chat/transcript.js';
import { ArtifactChips } from './artifact-presentation.js';
import { CompactionSeam, PlainSeam } from './CompactionSeam.js';
import { findMarkdownLinkTarget } from './markdown-link-menu.js';
import { Markdown } from './Markdown.js';
import { isRewindEligibleUserItem, userItemIndex } from './rewind-extent.js';
import { useRuntimeAssetUrl } from './runtime-assets.js';
import { buildModeOption } from './shelf-model.js';
import { SnapshotCard } from './SnapshotCard.js';
import { StepRow } from './StepRow.js';
import { ToolRunBlock } from './ToolRunBlock.js';
import { TranscriptPlan } from './TranscriptPlan.js';
import type { OpenArtifact } from './useGuiArtifacts.js';
import { useStreamingReveal } from './useStreamingReveal.js';

export interface TranscriptStreamProps {
  readonly state: ChatState;
  /** Pre-derived main-thread items from `transcriptItems(state)`. */
  readonly items: readonly TranscriptItem[];
  readonly harnessName: string;
  /** Prompts handed over but not recorded yet, drawn as dimmed bands after the transcript. */
  readonly outbox: readonly OutboxItem[];
  readonly onKeepAsDraft: (id: string) => void;
  /** An intercepted spawn row (sub-agent, workflow, background shell). */
  readonly renderSpawn?: ((spawnId: string, toolUseId: string) => ReactNode) | undefined;
  /** The swarm's row, drawn where the call that started it was. */
  readonly renderSwarm?: (() => ReactNode) | undefined;
  /** Whether the active harness supports conversation rewind. */
  readonly canRewind?: boolean | undefined;
  /** The prompt currently selected for rewind preview (stays bright; later rows dim). */
  readonly rewindTargetPromptId?: string | null | undefined;
  /** Where the discarded part starts, when the agent has to cut before the target. */
  readonly rewindFirstRemovedPromptId?: string | null | undefined;
  readonly onRewindSelect?: ((promptId: string) => void) | undefined;
  /** Artifact chips and clickable links for settled replies; the main thread passes it, sub-agent threads never do. */
  readonly artifacts?: TranscriptArtifacts | undefined;
  /** The compaction whose result the peek is showing; its seam waits so nothing is said twice. */
  readonly shownCompactionId?: string | null | undefined;
  /** Runs a failed compaction again; absent while one can't start. */
  readonly onRetryCompact?: ((instructions: string | null) => void) | undefined;
}

/** The main thread's verified artifacts per reply, and how to open one. */
export interface TranscriptArtifacts {
  readonly byReply: ReadonlyMap<string, ReplyArtifacts>;
  readonly activeKey: string | null;
  readonly onOpen: OpenArtifact;
  readonly onContextMenu?:
    | ((event: MouseEvent, artifact: ArtifactDescriptorWire) => void)
    | undefined;
}

/**
 * The conversation, top to bottom: user bands, tool runs, the agent's replies (markdown, swept in
 * left to right as they stream), turn notes and the client's own snapshots. Everything here is the
 * runtime's history except the anchored extras and the outbox bands, so a reconnect redraws it
 * exactly.
 */
export function TranscriptStream({
  state,
  items,
  harnessName,
  outbox,
  onKeepAsDraft,
  renderSpawn,
  renderSwarm,
  canRewind = false,
  rewindTargetPromptId = null,
  rewindFirstRemovedPromptId = null,
  onRewindSelect,
  artifacts,
  shownCompactionId = null,
  onRetryCompact,
}: TranscriptStreamProps) {
  // Snapshots kept after this mount are new; older ones are only being redrawn.
  const [mountedAt] = useState(() => Date.now());
  const session = state.session;
  const rewindCutIndex = useMemo(
    () => userItemIndex(items, rewindTargetPromptId),
    [items, rewindTargetPromptId],
  );
  // The target on always goes; anything before it dims only once the runtime has said so.
  const firstRemovedIndex = useMemo(() => {
    const index = userItemIndex(items, rewindFirstRemovedPromptId);
    return index === -1 ? rewindCutIndex : index;
  }, [items, rewindCutIndex, rewindFirstRemovedPromptId]);
  if (session === null) return null;
  return (
    <>
      {items.map((item, index) => {
        const isRewindTarget = rewindCutIndex !== -1 && index === rewindCutIndex;
        const willDiscard = rewindCutIndex !== -1 && index >= firstRemovedIndex && !isRewindTarget;
        return (
          <div
            key={item.key}
            className={
              willDiscard ? 'transcript-row-slot transcript-discard-preview' : 'transcript-row-slot'
            }
          >
            <TranscriptRow
              item={item}
              session={session}
              harnessName={harnessName}
              renderSpawn={renderSpawn}
              renderSwarm={renderSwarm}
              revealLocalSince={mountedAt}
              canRewind={canRewind}
              isRewindTarget={isRewindTarget}
              onRewindSelect={onRewindSelect}
              artifacts={artifacts}
              compaction={
                item.kind === 'compaction'
                  ? {
                      live: state.liveCompactionIds.includes(item.entry.id),
                      hidden: item.entry.id === shownCompactionId,
                    }
                  : undefined
              }
              // An older line is about a conversation that has moved on.
              onRetryCompact={index === items.length - 1 ? onRetryCompact : undefined}
              isLast={index === items.length - 1}
            />
          </div>
        );
      })}
      {outbox
        .filter((item) => item.delivery !== 'queue' || item.status === 'failed')
        .map((item) => (
          <PendingBand key={item.id} item={item} onKeepAsDraft={onKeepAsDraft} />
        ))}
    </>
  );
}

export function TranscriptRow({
  item,
  session,
  harnessName,
  renderSpawn,
  renderSwarm,
  wholeSeconds = false,
  revealLocalSince,
  canRewind = false,
  isRewindTarget = false,
  onRewindSelect,
  artifacts,
  compaction = { live: false, hidden: false },
  onRetryCompact,
  isLast = false,
}: {
  readonly item: TranscriptItem;
  readonly session: ChatSession;
  readonly harnessName: string;
  readonly renderSpawn: TranscriptStreamProps['renderSpawn'];
  readonly renderSwarm?: TranscriptStreamProps['renderSwarm'];
  /** Every duration in the row counts in whole seconds, and shorter ones are left out. */
  readonly wholeSeconds?: boolean | undefined;
  /** A snapshot kept at or after this time scrolls itself into view. */
  readonly revealLocalSince?: number | undefined;
  readonly canRewind?: boolean | undefined;
  readonly isRewindTarget?: boolean | undefined;
  readonly onRewindSelect?: ((promptId: string) => void) | undefined;
  readonly artifacts?: TranscriptArtifacts | undefined;
  readonly compaction?: { readonly live: boolean; readonly hidden: boolean } | undefined;
  readonly onRetryCompact?: TranscriptStreamProps['onRetryCompact'];
  readonly isLast?: boolean | undefined;
}) {
  switch (item.kind) {
    case 'user': {
      const eligibleForRewind =
        canRewind && isRewindEligibleUserItem(item) && onRewindSelect !== undefined;
      return (
        <UserBand
          skills={item.skills}
          attachments={item.attachments}
          skipped={item.skippedPrompt}
          createdAt={item.createdAt}
          showMeta
          rewindTarget={isRewindTarget}
          canRewind={eligibleForRewind}
          rewindBlock={replacementBlock(session)}
          onRewind={
            eligibleForRewind && item.promptId !== null
              ? () => onRewindSelect(item.promptId!)
              : undefined
          }
        >
          {item.text}
        </UserBand>
      );
    }
    case 'tools':
      return <ToolRunBlock group={item} wholeSeconds={wholeSeconds} />;
    case 'spawn':
      return renderSpawn ? <>{renderSpawn(item.spawnId, item.toolUseId)}</> : null;
    case 'swarm':
      return renderSwarm ? <>{renderSwarm()}</> : null;
    case 'reply':
      return (
        <Reply
          text={item.text}
          streaming={item.streaming}
          createdAt={item.createdAt}
          turnDurationMs={item.turnDurationMs}
          wholeSeconds={wholeSeconds}
          artifacts={item.streaming ? undefined : artifacts?.byReply.get(item.key)}
          activeArtifactKey={artifacts?.activeKey ?? null}
          onOpenArtifact={artifacts?.onOpen}
          onArtifactContextMenu={artifacts?.onContextMenu}
        />
      );
    case 'status':
      return <Note tone="info" text={item.text} />;
    case 'compaction':
      return (
        <CompactionSeam
          entry={item.entry}
          windowTokens={session.context?.maxTokens ?? null}
          {...compaction}
        />
      );
    case 'checklist':
      return <StepList steps={item.steps} />;
    case 'plan':
      return <TranscriptPlan title={item.title} markdown={item.markdown} />;
    case 'turnEnd':
      return (
        <Note
          tone="warn"
          text={turnEndText(item)}
          diagnostic={
            item.message !== null && item.outcome !== 'usage_limit'
              ? { code: null, detail: item.message }
              : null
          }
        />
      );
    case 'extra':
      return (
        <Extra
          extra={item.extra}
          session={session}
          harnessName={harnessName}
          revealLocalSince={revealLocalSince}
          onRetryCompact={onRetryCompact}
          isLast={isLast}
        />
      );
  }
}

function turnEndText(item: Extract<TranscriptItem, { kind: 'turnEnd' }>): string {
  const copy = chatTranscriptCopy.turnEnd;
  const base =
    item.outcome === 'usage_limit'
      ? copy.usage_limit(item.resetsAt === null ? null : formatClock(item.resetsAt))
      : copy[item.outcome];
  return item.message !== null && item.outcome !== 'usage_limit'
    ? `${base} · ${item.message}`
    : base;
}

function CopyGhostButton({ text, label }: { readonly text: string; readonly label: string }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );
  const onCopy = () => {
    const write = navigator.clipboard?.writeText(text);
    if (!write) return;
    void write
      .then(() => {
        setCopied(true);
        if (timerRef.current !== null) window.clearTimeout(timerRef.current);
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null;
          setCopied(false);
        }, 1200);
      })
      .catch(() => undefined);
  };
  return (
    <button
      type="button"
      className={copied ? 'ghost-icon-btn copied' : 'ghost-icon-btn'}
      onClick={onCopy}
      title={copied ? chatMessageActionsCopy.copied : label}
      aria-label={copied ? chatMessageActionsCopy.copied : label}
    >
      {copied ? (
        <svg
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M3.5 8.5l3 3 6-6.5" />
        </svg>
      ) : (
        <svg
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.35"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
          <path d="M3.5 10.5h-.5a1.5 1.5 0 0 1-1.5-1.5V3a1.5 1.5 0 0 1 1.5-1.5h6A1.5 1.5 0 0 1 10.5 3v.5" />
        </svg>
      )}
    </button>
  );
}

export function UserBand({
  skipped = false,
  skills,
  attachments = [],
  createdAt = null,
  showMeta = false,
  rewindTarget = false,
  canRewind = false,
  rewindBlock = null,
  onRewind,
  children,
}: {
  readonly skipped?: boolean;
  readonly skills: readonly string[];
  readonly attachments?: readonly AttachmentRefWire[];
  readonly createdAt?: number | null;
  readonly showMeta?: boolean;
  readonly rewindTarget?: boolean;
  readonly canRewind?: boolean;
  readonly rewindBlock?: ReplacementBlock | null;
  readonly onRewind?: (() => void) | undefined;
  readonly children: string;
}) {
  const assetUrl = useRuntimeAssetUrl();
  const wrapRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!rewindTarget) return;
    const reducedMotion =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
    wrapRef.current?.scrollIntoView({
      block: 'nearest',
      behavior: reducedMotion ? 'auto' : 'smooth',
    });
  }, [rewindTarget]);

  const band = (
    <div className={rewindTarget ? 'user-band user-band-rewind-target' : 'user-band'}>
      <span className="chev">❯</span>
      <div className="text">
        {attachments.length > 0 ? (
          <div className="band-images">
            {attachments.map((attachment) => {
              const src = assetUrl(attachment.previewUrl);
              return src === null ? null : (
                <img key={attachment.id} src={src} alt={attachment.filename} />
              );
            })}
          </div>
        ) : null}
        {skipped ? <span className="skill-inline">{chatTranscriptCopy.skippedPrompt}</span> : null}
        {skills.map((skill) => (
          <span key={skill} className="skill-inline">
            {skill}
          </span>
        ))}
        {children}
      </div>
    </div>
  );

  if (!showMeta) return band;

  return (
    <div
      ref={wrapRef}
      className={rewindTarget ? 'user-band-wrap is-rewind-target' : 'user-band-wrap'}
    >
      {rewindTarget ? <div className="rewind-cut-line">{chatRewindCopy.cutLine}</div> : null}
      {band}
      <div className="msg-meta">
        {createdAt !== null ? (
          <span className="msg-time">{formatMessageTime(createdAt)}</span>
        ) : null}
        <span className="msg-meta-icons">
          {canRewind && onRewind !== undefined ? (
            <button
              type="button"
              className="ghost-icon-btn"
              disabled={rewindBlock !== null}
              onClick={onRewind}
              title={
                rewindBlock === 'busy'
                  ? chatMessageActionsCopy.editUnavailableWhileBusy
                  : rewindBlock === 'swarm'
                    ? swarmWorkingCopy
                    : chatMessageActionsCopy.editFromHere
              }
              aria-label={chatMessageActionsCopy.editFromHere}
            >
              <svg
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.35"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M11.2 2.6a1.5 1.5 0 0 1 2.12 2.12L5.6 12.44l-2.9.76.76-2.9L11.2 2.6Z" />
              </svg>
            </button>
          ) : null}
          <CopyGhostButton text={children} label={chatMessageActionsCopy.copyMessage} />
        </span>
      </div>
    </div>
  );
}

function PendingBand({
  item,
  onKeepAsDraft,
}: {
  readonly item: OutboxItem;
  readonly onKeepAsDraft: (id: string) => void;
}) {
  return (
    <div className="band-pending">
      <UserBand
        skills={item.modifiers.map((modifier) => `/${modifier.name}`)}
        attachments={item.attachments}
      >
        {item.text}
      </UserBand>
      {item.status === 'failed' ? (
        <div className="gutter">
          <span className="g-dot note-warn">!</span>
          <span className="note-text note-warn">
            {item.error}{' '}
            <button type="button" className="kept-btn" onClick={() => onKeepAsDraft(item.id)}>
              {chatTranscriptCopy.keepAsDraft}
            </button>
          </span>
        </div>
      ) : (
        <span className="band-sending">{chatTranscriptCopy.sending}</span>
      )}
    </div>
  );
}

/** The ephemeral status line (`Thinking…` or running background job): takes no space once settled. */
export function ThinkingLine({
  visible,
  since,
  label = chatTranscriptCopy.thinking,
  wholeSeconds = false,
}: {
  readonly visible: boolean;
  readonly since: number | null;
  readonly label?: string | undefined;
  /** Counts in whole seconds and minutes, for work whose start is only roughly known. */
  readonly wholeSeconds?: boolean | undefined;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!visible || since === null) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), wholeSeconds ? 1000 : 100);
    return () => window.clearInterval(timer);
  }, [visible, since, wholeSeconds]);
  const elapsedMs = visible && since !== null ? Math.max(0, now - since) : 0;
  const elapsed = wholeSeconds
    ? formatWholeSeconds(elapsedMs)
    : elapsedMs >= 400
      ? `${(elapsedMs / 1000).toFixed(1)}s`
      : null;
  return (
    <div className={`think-slot ${visible ? '' : 'collapsed'}`} aria-live="polite">
      <div className="think-inner">
        <div className="think-row">
          <span className="g-dot run">⏺</span>
          <span className="think-text">
            <span className="shimmer">{label}</span>
            <span className="think-sec">{elapsed}</span>
          </span>
        </div>
      </div>
    </div>
  );
}

/** One markdown block, rendered once per change of its own source. */
const MarkdownBlock = memo(function MarkdownBlock({ source }: { readonly source: string }) {
  return <Markdown className="md-block" source={source} />;
});

/**
 * An agent reply. While it streams, each top-level block mounts once and only the last block
 * re-parses as text arrives; visual lines cascade in left-to-right behind a 5-line buffer with
 * bounded catch-up so large replies finish promptly. Status dot and metadata reflect `streaming`
 * directly so settled replies are immediately actionable. A restored reply renders still.
 */
function Reply({
  text,
  streaming,
  createdAt = null,
  turnDurationMs = null,
  wholeSeconds = false,
  artifacts,
  activeArtifactKey = null,
  onOpenArtifact,
  onArtifactContextMenu,
}: {
  readonly text: string;
  readonly streaming: boolean;
  readonly createdAt?: number | null;
  readonly turnDurationMs?: number | null;
  readonly wholeSeconds?: boolean;
  readonly artifacts?: ReplyArtifacts | undefined;
  readonly activeArtifactKey?: string | null;
  readonly onOpenArtifact?: OpenArtifact | undefined;
  readonly onArtifactContextMenu?:
    | ((event: MouseEvent, artifact: ArtifactDescriptorWire) => void)
    | undefined;
}) {
  const duration =
    turnDurationMs === null
      ? null
      : wholeSeconds
        ? formatWholeSeconds(turnDurationMs)
        : formatDuration(turnDurationMs);
  const blocks = useMemo(() => splitMarkdownBlocks(text), [text]);
  const { clipRef, mdRef } = useStreamingReveal(blocks, streaming);
  // Only links the runtime verified look and act clickable; every other file label stays inert.
  useEffect(() => {
    const root = mdRef.current;
    if (root === null) return;
    for (const link of root.querySelectorAll<HTMLElement>('a[href], .md-file-link')) {
      if (verifiedLink(link, artifacts) !== null) link.dataset.artifact = 'true';
      else delete link.dataset.artifact;
    }
  }, [mdRef, artifacts, blocks]);
  const onClick = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      // A plain primary click opens the sidebar; a modified or middle click keeps the browser's way.
      if (onOpenArtifact === undefined || artifacts === undefined) return;
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
        return;
      }
      const verified = verifiedLink(event.target, artifacts);
      if (verified === null) return;
      event.preventDefault();
      onOpenArtifact(verified.artifact, verified.fragment);
    },
    [artifacts, onOpenArtifact],
  );
  return (
    <div className="reply-wrap" onClick={onClick}>
      <div className="gutter">
        <span className={`g-dot ${streaming ? 'run' : ''}`}>⏺</span>
        <div ref={clipRef} className="md-reveal-slot">
          <div ref={mdRef} className="md">
            {blocks.map((block, index) => (
              <MarkdownBlock key={index} source={block} />
            ))}
          </div>
        </div>
      </div>
      {artifacts !== undefined && onOpenArtifact !== undefined ? (
        <ArtifactChips
          artifacts={artifacts.artifacts}
          activeKey={activeArtifactKey}
          onOpen={onOpenArtifact}
          onContextMenu={onArtifactContextMenu}
        />
      ) : null}
      {!streaming ? (
        <div className="msg-meta">
          {duration !== null ? (
            <span className="msg-dur">{chatMessageActionsCopy.workedFor(duration)}</span>
          ) : null}
          {duration !== null && createdAt !== null ? (
            <span className="msg-sep" aria-hidden="true">
              ·
            </span>
          ) : null}
          {createdAt !== null ? (
            <span className="msg-time">{formatMessageTime(createdAt)}</span>
          ) : null}
          <span className="msg-meta-icons">
            <CopyGhostButton text={text} label={chatMessageActionsCopy.copyResponse} />
          </span>
        </div>
      ) : null}
    </div>
  );
}

/** The verified artifact a rendered link (or a node inside one) names, and where in it, if any. */
function verifiedLink(
  target: EventTarget | null,
  artifacts: ReplyArtifacts | undefined,
): { readonly artifact: ArtifactDescriptorWire; readonly fragment: string | null } | null {
  if (artifacts === undefined) return null;
  const link = findMarkdownLinkTarget(target);
  const candidate = link === null ? null : linkCandidate(link);
  const artifact = candidate === null ? undefined : artifacts.byCandidate.get(candidate);
  if (link === null || artifact === undefined) return null;
  return { artifact, fragment: linkFragment(link) };
}

function StepList({ steps }: { readonly steps: readonly StatusStep[] }) {
  const hasFailed = steps.some((step) => step.state === 'failed');
  const hasActive = steps.some((step) => step.state === 'in_progress');
  const allFinished = isChecklistComplete(steps);
  const dotClass = hasFailed
    ? 'g-dot err'
    : allFinished
      ? 'g-dot ok'
      : hasActive
        ? 'g-dot step-active'
        : 'g-dot';
  const dotGlyph = checklistGlyph(steps);
  return (
    <div className="gutter step-block">
      <span className={dotClass} aria-hidden="true">
        {dotGlyph}
      </span>
      <ul className="step-list">
        {steps.map((step, index) => (
          <StepRow key={`${index}-${step.title}`} step={step} />
        ))}
      </ul>
    </div>
  );
}

function Note({
  tone,
  text,
  diagnostic = null,
}: {
  readonly tone: 'ok' | 'info' | 'warn' | 'skip';
  readonly text: string;
  /** The runtime's own detail, framed as a diagnostic beneath the line, never as the line. */
  readonly diagnostic?: { readonly code: string | null; readonly detail: string } | null;
}) {
  const glyph = tone === 'ok' ? '✓' : tone === 'skip' ? '–' : tone === 'warn' ? '!' : '◦';
  return (
    <div className="gutter note-row">
      <span className={`g-dot note-${tone}`}>{glyph}</span>
      <span className="note-body">
        <span className={`note-text note-${tone}`}>{text}</span>
        {diagnostic !== null ? (
          <code className="note-diag">
            {diagnostic.code === null
              ? diagnostic.detail
              : `${diagnostic.code} · ${diagnostic.detail}`}
          </code>
        ) : null}
      </span>
    </div>
  );
}

/** The line a runtime `Notice` gets: this client's copy for its code, the mode name from settings. */
function noticeLine(
  code: string,
  tone: 'info' | 'warn',
  session: ChatSession,
  harnessName: string,
): string {
  switch (code) {
    case 'approval_mode_refused': {
      // The notice is about the approval-mode group by name, so its mode comes from that group.
      const { effectiveOptions, options } = session.settings;
      const id = effectiveOptions.approvalMode ?? options.approvalMode;
      const mode = session.capabilities.optionGroups
        .find((group) => group.key === 'approvalMode')
        ?.options.find((option) => option.id === id);
      return noticeCopy.approval_mode_refused(harnessName, mode?.label ?? null);
    }
    case 'option_fallback':
    case 'relaunched_bypass':
    case 'set_model_failed':
    case 'set_effort_failed':
    case 'AntigravityPromptRejected':
    case 'AntigravityPromptFailed':
      return noticeCopy[code](harnessName);
    default:
      return tone === 'info'
        ? noticeCopy.fallbackInfo(harnessName)
        : noticeCopy.fallback(harnessName);
  }
}

function resolvedNote(extra: Extract<TranscriptExtra, { kind: 'resolved' }>): {
  readonly tone: 'ok' | 'skip' | 'warn';
  readonly text: string;
} {
  const copy = chatTranscriptCopy.interactionResolved;
  const label = (() => {
    switch (extra.outcome) {
      case 'approved':
        return copy.approval.approved;
      case 'denied':
        return copy.approval.denied;
      case 'answered':
        return copy.answered;
      case 'skipped':
        return copy.skipped;
      case 'aborted':
        return copy.aborted;
      case 'revised':
        return copy.revised;
      case 'cancelled':
        return copy.cancelled;
    }
  })();
  const tone =
    extra.outcome === 'approved' || extra.outcome === 'answered'
      ? 'ok'
      : extra.outcome === 'denied' || extra.outcome === 'aborted'
        ? 'warn'
        : 'skip';
  return { tone, text: extra.summary === null ? label : `${label} · ${extra.summary}` };
}

function Extra({
  extra,
  session,
  harnessName,
  revealLocalSince,
  onRetryCompact,
  isLast,
}: {
  readonly extra: TranscriptExtra;
  readonly session: ChatSession;
  readonly harnessName: string;
  readonly revealLocalSince: number | undefined;
  readonly onRetryCompact: TranscriptStreamProps['onRetryCompact'];
  readonly isLast: boolean;
}) {
  switch (extra.kind) {
    case 'notice':
      if (isCompactionNotice(extra.code)) {
        return (
          <CompactionNotice
            code={extra.code}
            harnessName={harnessName}
            queued={isLast ? (session.queuedPrompts?.length ?? 0) : 0}
            onRetry={
              extra.retryCompact === undefined || onRetryCompact === undefined
                ? undefined
                : () => onRetryCompact(extra.retryCompact?.instructions ?? null)
            }
          />
        );
      }
      return (
        <Note
          tone={extra.tone === 'warn' ? 'warn' : 'info'}
          text={noticeLine(
            extra.code,
            extra.tone === 'warn' ? 'warn' : 'info',
            session,
            harnessName,
          )}
          diagnostic={{ code: extra.code, detail: extra.text }}
        />
      );
    case 'resolved': {
      const note = resolvedNote(extra);
      return <Note tone={note.tone} text={note.text} />;
    }
    case 'planApproved':
      return (
        <Note
          tone="ok"
          text={chatTranscriptCopy.planApproved(
            buildModeOption(session.capabilities, extra.plan.buildMode).label,
          )}
        />
      );
    case 'restart':
      return (
        <div className="restart-divider">
          <span>{chatTranscriptCopy.restartDivider(harnessName, formatClock(extra.at))}</span>
        </div>
      );
    case 'snapshot':
      return (
        <SnapshotCard
          snapshot={extra.snapshot}
          reveal={revealLocalSince !== undefined && extra.snapshot.at >= revealLocalSince}
        />
      );
  }
}

/** A compaction that changed nothing: stopped, failed, or with nothing to do. */
function CompactionNotice({
  code,
  harnessName,
  queued,
  onRetry,
}: {
  readonly code: CompactionNoticeCode;
  readonly harnessName: string;
  /** Messages still queued behind it, once it is the last word in the chat. */
  readonly queued: number;
  readonly onRetry: (() => void) | undefined;
}) {
  const text = noticeCopy[code](harnessName);
  if (code !== 'compaction_failed') {
    return (
      <PlainSeam
        text={
          code === 'compaction_interrupted' && queued > 0
            ? `${text} ${compactionCopy.stillQueued(queued)}`
            : text
        }
      />
    );
  }
  return (
    <div className="gutter note-row">
      <span className="g-dot note-warn">!</span>
      <span className="compact-failed">
        <span className="note-text note-warn">{text}</span>
        {onRetry === undefined ? null : (
          <button type="button" className="peek-lead" onClick={onRetry}>
            {compactionCopy.tryAgain}
          </button>
        )}
      </span>
    </div>
  );
}
