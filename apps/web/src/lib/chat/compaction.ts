/**
 * Pure formatting for `compaction` transcript entries, shared between Phase 1's plain note and
 * Phase 3's compaction seam.
 */
import type { CompactionEntryWire, ContextSizeWire } from '@isagi/shared/contracts';

import { formatTokens } from './format.js';

/** Formats a single `ContextSize` — exact values are plain, estimates carry `≈`. */
export function formatContextSize(size: ContextSizeWire): string {
  return `${size.estimated ? '≈' : ''}${formatTokens(Math.max(0, size.tokens))}`;
}

/**
 * Formats a completed compaction entry as a single human-readable summary line:
 * - Both sizes known and shrunk: `Compacted · 184k → 47k` (with `≈` on estimates).
 * - Both sizes known and not smaller: `Compacted, but no smaller`.
 * - Only `before` known: `Compacted · from 184k`.
 * - Neither known: `Compacted`.
 */
export function formatCompactionLine(entry: Pick<CompactionEntryWire, 'before' | 'after'>): string {
  const { before, after } = entry;
  if (before !== null && after !== null) {
    if (after.tokens >= before.tokens) {
      return 'Compacted, but no smaller';
    }
    return `Compacted · ${formatContextSize(before)} → ${formatContextSize(after)}`;
  }
  if (before !== null) {
    return `Compacted · from ${formatContextSize(before)}`;
  }
  return 'Compacted';
}
