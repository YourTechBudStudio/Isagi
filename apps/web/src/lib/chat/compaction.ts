/** What a finished compaction says, shared by the transcript's seam and the peek's result. */
import type { CompactionEntryWire, ContextSizeWire } from '@isagi/shared/contracts';

import { compactionCopy, peekCopy } from '../../copy/chat.js';
import type { CompactionRun } from './compaction-run.js';
import { formatClock, formatTokens } from './format.js';

/** Formats a single `ContextSize`: exact values are plain, estimates carry `≈`. */
export function formatContextSize(size: Pick<ContextSizeWire, 'tokens' | 'estimated'>): string {
  return `${size.estimated ? '≈' : ''}${formatTokens(Math.max(0, size.tokens))}`;
}

export interface CompactionWording {
  readonly label: string;
  /** `184k → 47k`, `from 184k`, or `null` when no size is known or it got no smaller. */
  readonly sizes: string | null;
  /** The quieter half: what was asked for, else the size it stayed at, else when it finished. */
  readonly tail: string | null;
}

/** True when compaction did not reduce the displayed token count (including equal rounded labels). */
export function isCompactionNoSmaller(
  before: Pick<ContextSizeWire, 'tokens'> | null,
  after: Pick<ContextSizeWire, 'tokens'> | null,
): boolean {
  if (before === null || after === null) return false;
  return (
    after.tokens >= before.tokens ||
    formatTokens(Math.max(0, after.tokens)) === formatTokens(Math.max(0, before.tokens))
  );
}

export function compactionWording(
  entry: Pick<CompactionEntryWire, 'before' | 'after' | 'trigger' | 'instructions' | 'completedAt'>,
): CompactionWording {
  const { before, after } = entry;
  const auto = entry.trigger === 'auto';
  const asked = entry.instructions === null ? null : compactionCopy.asked(entry.instructions);
  const clock = entry.completedAt === null ? null : formatClock(entry.completedAt);
  if (isCompactionNoSmaller(before, after) && after !== null) {
    return {
      label: compactionCopy.noSmaller(auto),
      sizes: null,
      tail: asked ?? formatContextSize(after),
    };
  }
  const sizes =
    before === null
      ? null
      : after === null
        ? compactionCopy.from(formatContextSize(before))
        : `${formatContextSize(before)} → ${formatContextSize(after)}`;
  return { label: compactionCopy.done(auto), sizes, tail: asked ?? clock };
}

/** The scale both of a seam's trays share: this window, or the old size if that was larger. */
export function compactionScale(before: ContextSizeWire | null, windowTokens: number | null) {
  return Math.max(before?.tokens ?? 0, windowTokens ?? 0);
}

/** What a screen reader hears of a compaction: its start and its result, once each. */
export function compactionAnnouncement(
  run: CompactionRun | null,
  entry: CompactionEntryWire | null,
): string {
  if (run === null) return '';
  if (run.phase !== 'finished') return peekCopy.compact.announceRunning;
  if (entry === null) return '';
  const { label, sizes } = compactionWording(entry);
  return `${label}${sizes === null ? '' : ` ${sizes}`}.`;
}
