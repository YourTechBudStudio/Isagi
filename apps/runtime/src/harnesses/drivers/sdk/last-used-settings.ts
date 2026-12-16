/**
 * Shared types, bounded tail reader, and timestamp-based selection for resolving a harness's
 * last-used GUI settings across Isagi's own SQLite store and each harness's read-only native
 * config/session artifacts.
 */
import { closeSync, openSync, readSync, statSync } from 'node:fs';

import type { ApprovalModeId } from '@isagi/shared/contracts';

export interface TimestampedValue<T> {
  readonly value: T;
  readonly updatedAtMs: number;
}

export interface LastUsedSettings {
  readonly model?: TimestampedValue<string> | undefined;
  readonly effort?: TimestampedValue<string | null> | undefined;
  readonly approvalMode?: TimestampedValue<ApprovalModeId> | undefined;
}

/**
 * Picks the valid candidate with the highest `updatedAtMs`. When two candidates share the same
 * timestamp, the earlier entry in `candidates` wins so callers can express deterministic tie-break
 * order.
 */
export function pickNewestCandidate<T>(
  candidates: ReadonlyArray<TimestampedValue<T> | null | undefined>,
  isValid?: (value: T) => boolean,
): TimestampedValue<T> | undefined {
  let best: TimestampedValue<T> | undefined;
  for (const candidate of candidates) {
    if (candidate === null || candidate === undefined) continue;
    if (!Number.isFinite(candidate.updatedAtMs)) continue;
    if (isValid !== undefined && !isValid(candidate.value)) continue;
    if (best === undefined || candidate.updatedAtMs > best.updatedAtMs) {
      best = candidate;
    }
  }
  return best;
}

/** Parses an ISO-8601 timestamp string into epoch milliseconds, or `null` if invalid. */
export function parseIsoTimestampMs(raw: unknown): number | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Parses a finite numeric epoch-millisecond timestamp, or `null` if invalid. */
export function parseEpochMs(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
}

/**
 * Reads at most the last `maxBytes` of a UTF-8 line-delimited file, dropping a leading partial
 * line when the file is larger than `maxBytes`.
 */
export function readFileTailUtf8(path: string, maxBytes: number): string {
  let fd: number | null = null;
  try {
    const stat = statSync(path);
    const size = stat.size;
    if (size === 0) return '';
    const length = Math.min(size, maxBytes);
    const offset = size - length;
    fd = openSync(path, 'r');
    const buf = Buffer.allocUnsafe(length);
    const bytesRead = readSync(fd, buf, 0, length, offset);
    const text = buf.toString('utf8', 0, bytesRead);
    if (offset > 0) {
      const firstNewline = text.indexOf('\n');
      return firstNewline >= 0 ? text.slice(firstNewline + 1) : '';
    }
    return text;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors on read-only file descriptors.
      }
    }
  }
}
