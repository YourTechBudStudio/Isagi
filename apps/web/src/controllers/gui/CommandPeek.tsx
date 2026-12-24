import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

import type {
  AgentHarness,
  CompactionEntryWire,
  ContextSizeWire,
  SessionContextUsageWire,
  SessionTokensWire,
} from '@isagi/shared/contracts';

import { QuotaProblem, QuotaStaleNote } from '../../components/QuotaNotice.js';
import { QuotaWindow } from '../../components/QuotaWindow.js';
import { peekCopy, quotasCopy } from '../../copy/index.js';
import type { CompactionRun } from '../../lib/chat/compaction-run.js';
import {
  compactionScale,
  formatContextSize,
  isCompactionNoSmaller,
} from '../../lib/chat/compaction.js';
import {
  TRAY_TILES,
  trayParts,
  trayTiles,
  type TrayKind,
  type TrayPart,
} from '../../lib/chat/context-tray.js';
import { formatCost, formatTokens } from '../../lib/chat/format.js';
import {
  contextSnapshot,
  contextSummary,
  namedWindows,
  usageSnapshot,
  type ChatSnapshot,
} from '../../lib/chat/snapshots.js';
import { formatWholeSeconds } from '../../lib/chat/transcript.js';
import { DURATION, EASE_EXPO, easeExpoOut } from '../../lib/motion.js';
import { isQuotaReading, type QuotaView } from '../../lib/quotas/queries.js';
import { ContextTray, type ContextTrayProps, type TrayTile } from './ContextTray.js';

/** `Compact now` leads once this much of the window is used; below it the button stays quiet. */
const COMPACT_LEAD_PERCENT = 80;
const ROLL_MS = 950;

/** What `/usage` has to go on: a harness with a quota reader, or one without. */
export type PeekUsage =
  | { readonly kind: 'quota'; readonly view: QuotaView; readonly now: number }
  | { readonly kind: 'failed' }
  | {
      readonly kind: 'session';
      readonly costUsd: number | null;
      readonly tokens: SessionTokensWire | null;
      readonly cacheHitRate: number | null;
    };

export type PeekContent =
  | {
      readonly kind: 'context';
      /** `null` when the harness can't compact or there is no conversation yet. */
      readonly compact: { readonly starting: boolean; readonly onCompact: () => void } | null;
    }
  | {
      readonly kind: 'compact';
      readonly run: CompactionRun;
      readonly entry: CompactionEntryWire | null;
      /** The next Esc would interrupt, so the hint is true. */
      readonly escInterrupts: boolean;
    }
  | { readonly kind: 'usage'; readonly usage: PeekUsage; readonly onRefresh: () => void };

export interface CommandPeekProps {
  readonly content: PeekContent | null;
  /** Something else is in front: the panel stays mounted, but out of sight and out of reach. */
  readonly covered: boolean;
  readonly harness: AgentHarness;
  readonly harnessName: string;
  readonly context: SessionContextUsageWire | null;
  readonly onKeep: (snapshot: ChatSnapshot) => void;
}

/**
 * The panel `/context`, `/usage` and `/compact` raise from the composer. One panel per pane: its
 * content changes inside it, its height glides, and `/context` and `/compact` share one tray.
 */
export function CommandPeek({ content, covered, ...rest }: CommandPeekProps) {
  const reduced = useReducedMotion() ?? false;
  return (
    <AnimatePresence initial={false}>
      {content === null ? null : (
        <motion.div
          key="peek"
          className="peek"
          data-covered={covered ? 'true' : undefined}
          inert={covered}
          initial={reduced ? false : { y: 34, opacity: 0 }}
          animate={{
            y: 0,
            opacity: 1,
            transition: { duration: reduced ? 0 : DURATION.surface, ease: EASE_EXPO },
          }}
          exit={{
            y: reduced ? 0 : 30,
            opacity: 0,
            transition: { duration: reduced ? 0 : DURATION.ui, ease: EASE_EXPO },
          }}
        >
          <Panel content={content} reduced={reduced} {...rest} />
        </motion.div>
      )}
    </AnimatePresence>
  );
}

/** Glides the panel between the heights of two contents instead of snapping. */
function useHeightGlide(view: string, reduced: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  const last = useRef<{ readonly view: string; readonly height: number } | null>(null);
  useLayoutEffect(() => {
    const node = ref.current;
    if (node === null) return;
    const height = node.offsetHeight;
    const from = last.current;
    last.current = { view, height };
    if (from === null || from.view === view || from.height === height || reduced) return;
    node.animate?.([{ height: `${from.height}px` }, { height: `${height}px` }], {
      duration: DURATION.surface * 1000,
      easing: `cubic-bezier(${EASE_EXPO.join(',')})`,
    });
  });
  return ref;
}

function Panel({
  content,
  reduced,
  harness,
  harnessName,
  context,
  onKeep,
}: Omit<CommandPeekProps, 'content' | 'covered'> & {
  readonly content: PeekContent;
  readonly reduced: boolean;
}) {
  const [highlight, setHighlight] = useState<TrayKind | null>(null);
  const view =
    content.kind === 'compact' && content.run.phase === 'finished' ? 'result' : content.kind;
  const ref = useHeightGlide(view, reduced);
  const label =
    content.kind === 'context'
      ? peekCopy.context.label
      : content.kind === 'usage'
        ? peekCopy.usage.label
        : peekCopy.compact.label;
  const shell = (halo: string, children: ReactNode) => (
    <div ref={ref} className="peek-panel" role="region" aria-label={label} data-halo={halo}>
      {children}
    </div>
  );

  if (content.kind === 'usage') {
    const { usage } = content;
    const reading = usage.kind === 'quota' && isQuotaReading(usage.view) ? usage.view : null;
    const plan =
      usage.kind === 'quota' && usage.view.state !== 'loading'
        ? usage.view.snapshot.planLabel
        : null;
    return shell(
      reading?.tone ?? 'normal',
      <>
        <div className="peek-head">
          <span className="peek-cmd">{peekCopy.usage.command}</span>
          {plan === null ? null : <span className="peek-mono">{peekCopy.usage.plan(plan)}</span>}
          <EscKey />
        </div>
        <UsageBody
          usage={usage}
          harness={harness}
          harnessName={harnessName}
          onRefresh={content.onRefresh}
        />
        {reading === null ? null : (
          <div className="peek-acts">
            <KeepButton
              onKeep={() => {
                const snapshot = usageSnapshot(reading, Date.now());
                if (snapshot !== null) onKeep(snapshot);
              }}
            />
          </div>
        )}
      </>,
    );
  }

  const compacting = content.kind === 'compact';
  const tray = compacting ? compactTray(content.run, content.entry, context) : liveTray(context);
  return shell(
    compacting ? 'compact' : 'normal',
    <>
      <div className="peek-head">
        <span className="peek-cmd">
          {compacting ? peekCopy.compact.command : peekCopy.context.command}
        </span>
        {compacting ? <CompactMeta {...content} /> : <EscKey />}
      </div>
      <div className="peek-body">
        {/* The same element in both views, so the tiles carry over into the compaction. */}
        <ContextTray {...tray} highlight={compacting ? null : highlight} />
        <div className="peek-side" key={compacting ? 'compact' : 'context'}>
          {compacting ? (
            <CompactSide
              run={content.run}
              entry={content.entry}
              harnessName={harnessName}
              reduced={reduced}
            />
          ) : (
            <ContextSide
              context={context}
              compact={content.compact}
              onHighlight={setHighlight}
              onKeep={onKeep}
            />
          )}
        </div>
      </div>
    </>,
  );
}

function EscKey() {
  return <kbd className="peek-esc">{peekCopy.escKey}</kbd>;
}

function KeepButton({ onKeep }: { readonly onKeep: () => void }) {
  return (
    <button type="button" className="peek-quiet" onClick={onKeep}>
      {peekCopy.keep}
    </button>
  );
}

/* ── /context ── */

function liveTray(context: SessionContextUsageWire | null): ContextTrayProps {
  const summary = contextSummary(context);
  if (summary === null) return { tiles: [], label: peekCopy.context.trayUnknown };
  const mark =
    context === null || context.autoCompactAtTokens === null
      ? null
      : Math.min(1, context.autoCompactAtTokens / summary.maxTokens);
  return {
    tiles: trayTiles(
      summary.usedTokens,
      trayParts(summary.usedTokens, summary.groups),
      summary.maxTokens,
    ),
    label: peekCopy.context.tray(summary.used, summary.max),
    motion: 'enter',
    autoCompact: mark,
    autoCompactTitle:
      mark === null ? undefined : peekCopy.context.autoCompact(Math.round(mark * 100)),
  };
}

function ContextSide({
  context,
  compact,
  onHighlight,
  onKeep,
}: {
  readonly context: SessionContextUsageWire | null;
  readonly compact: Extract<PeekContent, { kind: 'context' }>['compact'];
  readonly onHighlight: (kind: TrayKind | null) => void;
  readonly onKeep: (snapshot: ChatSnapshot) => void;
}) {
  const summary = contextSummary(context);
  const parts = summary === null ? [] : trayParts(summary.usedTokens, summary.groups);
  const leads =
    summary !== null && (summary.usedTokens / summary.maxTokens) * 100 >= COMPACT_LEAD_PERCENT;
  return (
    <>
      {summary === null ? (
        <p className="peek-why">{peekCopy.context.unknown}</p>
      ) : (
        <>
          <div className="peek-big">{summary.left}</div>
          <div className="peek-mono">{summary.usedLine}</div>
          <Legend
            parts={parts}
            estimated={context?.groups?.estimated ?? context?.estimated ?? false}
            onHighlight={onHighlight}
          />
        </>
      )}
      <div className="peek-acts">
        {compact === null ? null : (
          <button
            type="button"
            className={leads ? 'peek-lead' : 'peek-quiet'}
            disabled={compact.starting}
            onClick={compact.onCompact}
          >
            {compact.starting ? peekCopy.context.starting : peekCopy.context.compactNow}
          </button>
        )}
        {summary === null ? null : (
          <KeepButton
            onKeep={() => {
              const snapshot = contextSnapshot(context, Date.now());
              if (snapshot !== null) onKeep(snapshot);
            }}
          />
        )}
      </div>
    </>
  );
}

function Legend({
  parts,
  estimated,
  onHighlight,
}: {
  readonly parts: readonly TrayPart[];
  readonly estimated: boolean;
  readonly onHighlight: (kind: TrayKind | null) => void;
}) {
  return (
    <div className="peek-legend">
      {parts.map((part, index) => (
        <button
          key={`${part.kind}:${index}`}
          type="button"
          onMouseEnter={() => onHighlight(part.kind)}
          onMouseLeave={() => onHighlight(null)}
          onFocus={() => onHighlight(part.kind)}
          onBlur={() => onHighlight(null)}
        >
          <i data-kind={part.kind} />
          {peekCopy.context.groups[part.kind]}
          <b>{formatContextSize({ tokens: part.tokens, estimated })}</b>
        </button>
      ))}
    </div>
  );
}

/* ── /compact ── */

const tilesFor = (size: ContextSizeWire, scale: number) =>
  trayTiles(size.tokens, trayParts(size.tokens, size.groups), scale);

const outlined: readonly TrayTile[] = Array.from({ length: TRAY_TILES }, () => 'unknown');

function compactTray(
  run: CompactionRun,
  entry: CompactionEntryWire | null,
  context: SessionContextUsageWire | null,
): ContextTrayProps {
  const before = entry?.before ?? run.before;
  const windowTokens = context !== null && context.maxTokens > 0 ? context.maxTokens : null;
  const scale = windowTokens ?? compactionScale(before, null);
  const sizeLabel = (size: ContextSizeWire) =>
    windowTokens === null
      ? peekCopy.context.trayUsed(formatContextSize(size))
      : peekCopy.context.tray(formatContextSize(size), formatTokens(windowTokens));
  const label = before === null ? peekCopy.context.trayUnknown : sizeLabel(before);
  if (run.phase !== 'finished') {
    return {
      tiles: before === null ? outlined : tilesFor(before, scale),
      label,
      motion: 'running',
      press: true,
    };
  }
  const after = entry?.after ?? null;
  if (after !== null) {
    return {
      tiles: tilesFor(after, Math.max(scale, after.tokens)),
      label: sizeLabel(after),
      motion: 'settling',
      press: true,
    };
  }
  // Compacted, but nothing says to what: the tiles that were filled are now anyone's guess.
  return {
    tiles:
      before === null
        ? outlined
        : tilesFor(before, scale).map((tile) => (tile === null ? null : 'unknown')),
    label: peekCopy.context.trayUnknown,
    motion: 'settling',
  };
}

function CompactMeta({ run, entry, escInterrupts }: Extract<PeekContent, { kind: 'compact' }>) {
  if (run.phase === 'finished') {
    const duration = entry?.durationMs ?? null;
    const seconds = duration === null ? null : formatWholeSeconds(duration);
    return (
      <span className="peek-mono peek-meta">
        {seconds === null ? peekCopy.compact.done : peekCopy.compact.doneIn(seconds)}
      </span>
    );
  }
  return (
    <span className="peek-mono peek-meta">
      <Elapsed since={run.startedAt} />
      {run.phase === 'running' && escInterrupts ? ` · ${peekCopy.compact.escHint}` : null}
    </span>
  );
}

function Elapsed({ since }: { readonly since: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, []);
  return <span>{formatWholeSeconds(Math.max(0, now - since)) ?? '0s'}</span>;
}

/** Counts from the old size to the new one, or just shows it under reduced motion. */
function RollingSize({
  from,
  to,
  reduced,
}: {
  readonly from: number;
  readonly to: ContextSizeWire;
  readonly reduced: boolean;
}) {
  const [progress, setProgress] = useState(reduced ? 1 : 0);
  useEffect(() => {
    if (reduced) {
      setProgress(1);
      return;
    }
    let frame = 0;
    const start = performance.now();
    const tick = (time: number) => {
      const next = Math.min(1, Math.max(0, (time - start) / ROLL_MS));
      setProgress(next);
      if (next < 1) frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [reduced]);
  const tokens = from + (to.tokens - from) * easeExpoOut(progress);
  return <>{formatContextSize({ tokens, estimated: to.estimated })}</>;
}

function CompactSide({
  run,
  entry,
  harnessName,
  reduced,
}: {
  readonly run: CompactionRun;
  readonly entry: CompactionEntryWire | null;
  readonly harnessName: string;
  readonly reduced: boolean;
}) {
  const copy = peekCopy.compact;
  const before = entry?.before ?? run.before;
  const after = entry?.after ?? null;
  const instructions = entry?.instructions ?? run.instructions;
  const asked =
    instructions === null ? null : (
      <p className="peek-mono peek-asked">
        {copy.asked} <span>{instructions}</span>
      </p>
    );
  if (run.phase !== 'finished') {
    const keepsFixedParts = (before?.groups ?? []).some(
      (group) => group.kind !== 'conversation' && group.kind !== 'summary',
    );
    return (
      <>
        {before === null ? null : <div className="peek-big">{formatContextSize(before)}</div>}
        <div className="peek-mono">{copy.running}</div>
        <p className="peek-why">{copy.why(keepsFixedParts)}</p>
        {asked}
      </>
    );
  }
  if (after === null) {
    return (
      <>
        {before === null ? null : (
          <>
            <div className="peek-big">{formatContextSize(before)}</div>
            <div className="peek-mono">{copy.beforeSize}</div>
          </>
        )}
        <p className="peek-why">{copy.sizeLater(harnessName)}</p>
        {asked}
      </>
    );
  }
  const summary = after.groups?.find((group) => group.kind === 'summary') ?? null;
  return (
    <>
      <div className="peek-big">
        {before === null ? (
          formatContextSize(after)
        ) : (
          <RollingSize from={before.tokens} to={after} reduced={reduced} />
        )}
      </div>
      <div className="peek-mono">
        {before === null
          ? copy.afterSize
          : isCompactionNoSmaller(before, after)
            ? copy.noSmaller
            : copy.back(
                formatContextSize({
                  tokens: before.tokens - after.tokens,
                  estimated: before.estimated || after.estimated,
                }),
              )}
      </div>
      <p className="peek-why">
        {copy.summary(
          summary === null
            ? null
            : formatContextSize({ tokens: summary.tokens, estimated: after.estimated }),
        )}
      </p>
      {asked}
    </>
  );
}

/* ── /usage ── */

function UsageBody({
  usage,
  harness,
  harnessName,
  onRefresh,
}: {
  readonly usage: PeekUsage;
  readonly harness: AgentHarness;
  readonly harnessName: string;
  readonly onRefresh: () => void;
}) {
  if (usage.kind === 'session') return <SessionUsage {...usage} harnessName={harnessName} />;
  if (usage.kind === 'failed') {
    return <QuotaProblem state="error" harness={harness} diagnostic={null} onRefresh={onRefresh} />;
  }
  const { view } = usage;
  if (view.state === 'loading') {
    return <p className="peek-why">{quotasCopy.pillLoadingTitle(harness)}</p>;
  }
  if (!isQuotaReading(view)) {
    return (
      <QuotaProblem
        state={view.state}
        harness={harness}
        diagnostic={view.snapshot.diagnostic}
        onRefresh={onRefresh}
      />
    );
  }
  const windows = namedWindows(view);
  return (
    <>
      {view.state === 'stale' ? (
        <QuotaStaleNote snapshot={view.snapshot} now={usage.now} onRefresh={onRefresh} />
      ) : null}
      <div
        className={view.state === 'stale' ? 'peek-windows quota-dimmed' : 'peek-windows'}
        data-single={windows.length === 1 ? 'true' : undefined}
      >
        {windows.map((window) => (
          <QuotaWindow key={window.id} window={window} />
        ))}
      </div>
    </>
  );
}

function SessionUsage({
  costUsd,
  tokens,
  cacheHitRate,
  harnessName,
}: Extract<PeekUsage, { kind: 'session' }> & { readonly harnessName: string }) {
  const copy = peekCopy.usage;
  const line = [
    tokens === null
      ? null
      : copy.tokens(formatTokens(tokens.input + tokens.cached), formatTokens(tokens.output)),
    cacheHitRate === null ? null : copy.cached(Math.round(cacheHitRate * 100)),
  ].filter((part) => part !== null);
  return (
    <>
      {costUsd === null ? null : (
        <div className="peek-big">{copy.sessionCost(formatCost(costUsd))}</div>
      )}
      {line.length === 0 ? null : <div className="peek-mono">{line.join(' · ')}</div>}
      {costUsd === null && line.length === 0 ? (
        <div className="peek-mono">{copy.nothingYet}</div>
      ) : null}
      <p className="peek-why">
        {copy.noLimits(harnessName)}
        {costUsd === null ? null : ` ${copy.costEstimate}`}
      </p>
    </>
  );
}
