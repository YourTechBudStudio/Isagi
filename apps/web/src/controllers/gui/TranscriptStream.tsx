import { useAtomValue } from '@effect/atom-react';
import { Option } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from 'react';

import type {
  AgentHarness,
  ArtifactDescriptorWire,
  AttachmentRefWire,
} from '@isagi/shared/contracts';

import {
  chatMessageActionsCopy,
  chatRewindCopy,
  chatTranscriptCopy,
  composerControlsCopy,
  noticeCopy,
  quotasCopy,
  swarmWorkingCopy,
} from '../../copy/index.js';
import { replacementBlock, type ReplacementBlock } from '../../lib/chat/activity.js';
import { linkCandidate, type ReplyArtifacts } from '../../lib/chat/artifacts.js';
import { formatCompactionLine } from '../../lib/chat/compaction.js';
import { formatClock, formatCost, formatMessageTime, formatTokens } from '../../lib/chat/format.js';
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
import { quotasAtom } from '../../lib/quotas/queries.js';
import { QuotaGroups } from '../../routes/workspace/QuotaPills.js';
import { ArtifactChips } from './artifact-presentation.js';
import { findMarkdownLinkTarget } from './markdown-link-menu.js';
import { Markdown } from './Markdown.js';
import { useRuntimeAssetUrl } from './runtime-assets.js';
import { buildModeOption } from './shelf-model.js';
import { StepRow } from './StepRow.js';
import { ToolRunBlock } from './ToolRunBlock.js';
import { TranscriptPlan } from './TranscriptPlan.js';
import { isRewindEligibleUserItem } from './useGuiRewind.js';
import { useStreamingReveal } from './useStreamingReveal.js';

export interface TranscriptStreamProps {
  readonly state: ChatState;
  /** Pre-derived main-thread items from `transcriptItems(state)`. */
  readonly items: readonly TranscriptItem[];
  readonly harness: AgentHarness;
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
  readonly onRewindSelect?: ((promptId: string) => void) | undefined;
  /** Artifact chips and clickable links for settled replies; the main thread passes it, sub-agent threads never do. */
  readonly artifacts?: TranscriptArtifacts | undefined;
}

/** The main thread's verified artifacts per reply, and how to open one. */
export interface TranscriptArtifacts {
  readonly byReply: ReadonlyMap<string, ReplyArtifacts>;
  readonly activeKey: string | null;
  readonly onOpen: (artifact: ArtifactDescriptorWire) => void;
}

/**
 * The conversation, top to bottom: user bands, tool runs, the agent's replies (markdown, swept in
 * left to right as they stream), turn notes and the client's own cards. Everything here is the
 * runtime's history except the anchored extras and the outbox bands, so a reconnect redraws it
 * exactly.
 */
export function TranscriptStream({
  state,
  items,
  harness,
  harnessName,
  outbox,
  onKeepAsDraft,
  renderSpawn,
  renderSwarm,
  canRewind = false,
  rewindTargetPromptId = null,
  onRewindSelect,
  artifacts,
}: TranscriptStreamProps) {
  // Local cards made after this mount were just typed; older ones are only being redrawn.
  const [mountedAt] = useState(() => Date.now());
  const session = state.session;
  const rewindCutIndex = useMemo(() => {
    if (rewindTargetPromptId === null) return -1;
    return items.findIndex(
      (item) => item.kind === 'user' && item.promptId === rewindTargetPromptId,
    );
  }, [items, rewindTargetPromptId]);
  if (session === null) return null;
  return (
    <>
      {items.map((item, index) => {
        const isRewindTarget = rewindCutIndex !== -1 && index === rewindCutIndex;
        const willDiscard = rewindCutIndex !== -1 && index > rewindCutIndex;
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
              harness={harness}
              harnessName={harnessName}
              renderSpawn={renderSpawn}
              renderSwarm={renderSwarm}
              revealLocalSince={mountedAt}
              canRewind={canRewind}
              isRewindTarget={isRewindTarget}
              onRewindSelect={onRewindSelect}
              artifacts={artifacts}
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
  harness,
  harnessName,
  renderSpawn,
  renderSwarm,
  wholeSeconds = false,
  revealLocalSince,
  canRewind = false,
  isRewindTarget = false,
  onRewindSelect,
  artifacts,
}: {
  readonly item: TranscriptItem;
  readonly session: ChatSession;
  readonly harness: AgentHarness;
  readonly harnessName: string;
  readonly renderSpawn: TranscriptStreamProps['renderSpawn'];
  readonly renderSwarm?: TranscriptStreamProps['renderSwarm'];
  /** Every duration in the row counts in whole seconds, and shorter ones are left out. */
  readonly wholeSeconds?: boolean | undefined;
  /** A `/usage` or `/context` card made at or after this time scrolls itself into view. */
  readonly revealLocalSince?: number | undefined;
  readonly canRewind?: boolean | undefined;
  readonly isRewindTarget?: boolean | undefined;
  readonly onRewindSelect?: ((promptId: string) => void) | undefined;
  readonly artifacts?: TranscriptArtifacts | undefined;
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
        />
      );
    case 'status':
      return <Note tone="info" text={item.text} />;
    case 'compaction':
      return <Note tone="info" text={formatCompactionLine(item.entry)} />;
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
          harness={harness}
          harnessName={harnessName}
          revealLocalSince={revealLocalSince}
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
}: {
  readonly text: string;
  readonly streaming: boolean;
  readonly createdAt?: number | null;
  readonly turnDurationMs?: number | null;
  readonly wholeSeconds?: boolean;
  readonly artifacts?: ReplyArtifacts | undefined;
  readonly activeArtifactKey?: string | null;
  readonly onOpenArtifact?: ((artifact: ArtifactDescriptorWire) => void) | undefined;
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
      if (verifiedLinkArtifact(link, artifacts) !== null) link.dataset.artifact = 'true';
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
      const artifact = verifiedLinkArtifact(event.target, artifacts);
      if (artifact === null) return;
      event.preventDefault();
      onOpenArtifact(artifact);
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

/** The verified artifact a rendered link (or a node inside one) names, if any. */
function verifiedLinkArtifact(
  target: EventTarget | null,
  artifacts: ReplyArtifacts | undefined,
): ArtifactDescriptorWire | null {
  if (artifacts === undefined) return null;
  const link = findMarkdownLinkTarget(target);
  const candidate = link === null ? null : linkCandidate(link);
  return candidate === null ? null : (artifacts.byCandidate.get(candidate) ?? null);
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
    case 'compaction_interrupted':
    case 'compaction_failed':
    case 'compaction_nothing_to_compact':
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
  harness,
  harnessName,
  revealLocalSince,
}: {
  readonly extra: TranscriptExtra;
  readonly session: ChatSession;
  readonly harness: AgentHarness;
  readonly harnessName: string;
  readonly revealLocalSince: number | undefined;
}) {
  switch (extra.kind) {
    case 'notice':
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
    case 'usage':
    case 'context': {
      const reveal = revealLocalSince !== undefined && extra.at >= revealLocalSince;
      return extra.kind === 'usage' ? (
        <UsageCard harness={harness} session={session} reveal={reveal} />
      ) : (
        <ContextCard session={session} reveal={reveal} />
      );
    }
  }
}

/**
 * A just-typed `/usage` or `/context` card lands at the transcript's end, often below the fold; the
 * transcript's stick-to-bottom follows the runtime's observations, not local cards. So the card
 * brings itself into view once, when it mounts: smoothly, or instantly under reduced motion.
 */
function useRevealOnMount(reveal: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!reveal) return;
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
    ref.current?.scrollIntoView({ block: 'nearest', behavior: reduced ? 'auto' : 'smooth' });
  }, [reveal]);
  return ref;
}

function sessionLine(session: ChatSession): string | null {
  const cost = session.sessionCostUsd === null ? null : formatCost(session.sessionCostUsd);
  const cache =
    session.cacheHitRate === null
      ? null
      : composerControlsCopy.context.cached(session.cacheHitRate);
  return cost === null && cache === null ? null : quotasCopy.usageCard.session(cost, cache);
}

/** `/usage`: the account quotas for this pane's harness, inline. Local; never sent to the agent. */
function UsageCard({
  harness,
  session,
  reveal,
}: {
  readonly harness: AgentHarness;
  readonly session: ChatSession;
  readonly reveal: boolean;
}) {
  const ref = useRevealOnMount(reveal);
  const result = useAtomValue(quotasAtom);
  const snapshot = Option.getOrUndefined(AsyncResult.value(result))?.harnesses.find(
    (candidate) => candidate.harness === harness,
  );
  const now = Date.now();
  const sessionSummary = sessionLine(session);
  return (
    <div ref={ref} className="gutter">
      <span className="g-dot ok">⏺</span>
      <div className="cmd-card">
        <div className="cmd-card-head">
          <span>
            <strong>{quotasCopy.usageCard.command}</strong>
            {snapshot?.planLabel ? ` · ${snapshot.planLabel}` : ''}
          </span>
          {sessionSummary !== null ? <span>{sessionSummary}</span> : null}
        </div>
        {snapshot !== undefined && snapshot.status === 'ok' && snapshot.groups.length > 0 ? (
          <div className="cmd-grid">
            <QuotaGroups snapshot={snapshot} now={now} />
          </div>
        ) : (
          <div className="usage-foot">
            <span>{quotasCopy.usageCard.noQuota(harness)}</span>
          </div>
        )}
      </div>
    </div>
  );
}

/** `/context`: the context window as the runtime reports it (totals; no per-category split). */
function ContextCard({
  session,
  reveal,
}: {
  readonly session: ChatSession;
  readonly reveal: boolean;
}) {
  const ref = useRevealOnMount(reveal);
  const copy = composerControlsCopy.context;
  const context = session.context;
  const model = session.capabilities.models.find(
    (candidate) => candidate.id === session.settings.model,
  );
  const sessionSummary = sessionLine(session);
  return (
    <div ref={ref} className="gutter">
      <span className="g-dot ok">⏺</span>
      <div className="cmd-card">
        <div className="cmd-card-head">
          <span>
            <strong>{copy.cardCommand}</strong>
            {model ? ` · ${model.displayName}` : ''}
          </span>
          {sessionSummary !== null ? <span>{sessionSummary}</span> : null}
        </div>
        {context === null || context.usedTokens === null || context.percentage === null ? (
          <div className="usage-foot">
            <span>{copy.unknown}</span>
          </div>
        ) : (
          <>
            {(() => {
              const autoCompactPercent =
                context.autoCompactAtTokens !== null && context.maxTokens > 0
                  ? Math.round((context.autoCompactAtTokens / context.maxTokens) * 100)
                  : null;
              return (
                <>
                  <div className="usage-row">
                    <div className="usage-lbl">
                      <span>{copy.cardWindow}</span>
                      <strong>
                        {copy.usedValue(
                          `${context.estimated ? '≈' : ''}${formatTokens(context.usedTokens)}`,
                          formatTokens(context.maxTokens),
                          Math.round(context.percentage),
                        )}
                      </strong>
                    </div>
                    <div className="ctx-stack" role="img" aria-label={copy.dialogLabel}>
                      <i
                        data-cat="used"
                        style={{ width: `${Math.min(100, context.percentage)}%` }}
                      />
                      {autoCompactPercent !== null ? (
                        <span
                          className="ctx-stack-compact"
                          style={{ left: `${autoCompactPercent}%` }}
                          title={`${copy.autoCompact} ${autoCompactPercent}%`}
                        />
                      ) : null}
                    </div>
                  </div>
                  <div className="usage-foot">
                    <span>
                      {[
                        copy.breakdown(
                          context.inputTokens === null ? null : formatTokens(context.inputTokens),
                          context.cachedTokens === null ? null : formatTokens(context.cachedTokens),
                        ),
                        context.outputTokens === null
                          ? null
                          : copy.output(formatTokens(context.outputTokens)),
                      ]
                        .filter((part) => part !== null && part !== '')
                        .join(' · ')}
                    </span>
                    {autoCompactPercent !== null ? (
                      <span>
                        {copy.autoCompact} {autoCompactPercent}%
                      </span>
                    ) : null}
                  </div>
                </>
              );
            })()}
          </>
        )}
      </div>
    </div>
  );
}
