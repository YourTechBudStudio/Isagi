/**
 * Antigravity's identity tracker (program design §3.5, ADR 0007 as amended). agy names its conversation only in its
 * own log, `Streaming conversation <uuid>`, and wipes that log at every launch. So each poll reads the whole current
 * `agy.log`, copies every such line not yet recorded into the Isagi-owned `agy-identity.jsonl` in the session folder,
 * stamped with the runtime clock, and answers identity from that record alone.
 *
 * Invariants: only this tracker writes or reads the record (I1); the record's meaning is the first occurrence of
 * each distinct raw line, so duplicates from concurrent trackers are harmless (I2); it is only ever appended to (I3);
 * malformed record lines are skipped (I5). No log offset is kept: agy truncates in place, which an offset can miss.
 */
import { closeSync, constants, openSync, writeSync } from 'node:fs';

import { Clock, Effect } from 'effect';

import { describeOperationalCause } from '../../platform/diagnostics/index.js';
import type { IdentityTracker, ObservedSession } from '../contract.js';
import { buildIdentityRead } from '../identity-timeline.js';
import {
  jsonlFileState,
  jsonlTail,
  readJsonlBytes,
  splitCompleteJsonlLines,
} from '../jsonl-tailer.js';
import type { SessionFolder } from '../ledger.js';
import { nativeRef } from '../native-ref.js';
import { sdkIdentityEvidence } from '../observation/sdk-events.js';
import { agyIdentityRecordPath, agyLogPath } from './paths.js';

/** One identity line copied from agy's log, as read, in Isagi's envelope. */
export interface AgyIdentityRecordLine {
  readonly schemaVersion: 1;
  /** Runtime clock when the line was copied, ISO 8601 UTC. The only time identity uses. */
  readonly recordedAt: string;
  /** The `agy.log` line verbatim, without its line terminator. */
  readonly line: string;
}

// The glog prefix is deliberately not required, so a drift in the prefix does not lose identity.
const streamingConversation =
  /\] Streaming conversation ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s*$/;

/** The conversation a `Streaming conversation <uuid>` log line switches to; null for any other line. */
export function streamingConversationId(line: string): string | null {
  return streamingConversation.exec(line)?.[1] ?? null;
}

export function encodeIdentityRecordLine(recordedAt: string, line: string): string {
  return `${JSON.stringify({ schemaVersion: 1, recordedAt, line } satisfies AgyIdentityRecordLine)}\n`;
}

/** A record line with its conversation, or null for anything malformed or not an identity line (I5). */
export function parseIdentityRecordLine(
  text: string,
): { readonly line: string; readonly id: string; readonly recordedAt: string } | null {
  if (!text.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const { schemaVersion, recordedAt, line } = parsed as Record<string, unknown>;
  if (schemaVersion !== 1) return null;
  if (typeof recordedAt !== 'string' || Number.isNaN(Date.parse(recordedAt))) return null;
  if (typeof line !== 'string') return null;
  const id = streamingConversationId(line);
  return id === null ? null : { line, id, recordedAt };
}

const appendFlags =
  constants.O_WRONLY |
  constants.O_APPEND |
  constants.O_CREAT |
  (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW);

/** One append, never through a symbolic link, creating the record as 0600 (the session-artifact policy). */
function appendRecord(path: string, text: string) {
  const fd = openSync(path, appendFlags, 0o600);
  try {
    writeSync(fd, text);
  } finally {
    closeSync(fd);
  }
}

export function antigravityIdentityTracker(
  session: ObservedSession,
  folder: SessionFolder,
): IdentityTracker {
  const recordPath = agyIdentityRecordPath(folder);
  const logPath = agyLogPath(folder);
  const record = jsonlTail(recordPath);
  const recorded = new Set<string>();
  let entries: { readonly id: string; readonly at: string }[] = [];
  /** Matched log lines whose append failed; retried on the next poll even if agy has wiped its log since. */
  let pending: string[] = [];
  let unreadable: readonly string[] = [];
  let appendFailing = false;

  /** Folds new record lines into the view; false when the record cannot be read. */
  const readRecord = Effect.gen(function* () {
    const read = yield* record.read.pipe(
      Effect.catchTag('HarnessSourceUnreadable', () => Effect.succeed(null)),
    );
    if (read === null) return { readable: false, rebased: false } as const;
    if (read.rebased) {
      recorded.clear();
      entries = [];
    }
    for (const tailed of read.lines) {
      const parsed = parseIdentityRecordLine(tailed.text);
      if (parsed === null || recorded.has(parsed.line)) continue;
      recorded.add(parsed.line);
      entries.push({ id: parsed.id, at: parsed.recordedAt });
    }
    return { readable: true, rebased: read.rebased } as const;
  });

  /** Every complete line of the current `agy.log`, from byte 0; null when it cannot be read. Missing reads as empty. */
  const readLog = Effect.gen(function* () {
    const file = yield* jsonlFileState(logPath);
    if (file === null) return [];
    const bytes = yield* readJsonlBytes(logPath, 0, file.size);
    return splitCompleteJsonlLines(bytes).completeLines;
  }).pipe(Effect.catchTag('HarnessSourceUnreadable', () => Effect.succeed(null)));

  const append = (lines: readonly string[]) =>
    Effect.gen(function* () {
      const recordedAt = new Date(yield* Clock.currentTimeMillis).toISOString();
      const text = lines.map((line) => encodeIdentityRecordLine(recordedAt, line)).join('');
      return yield* Effect.try({
        try: () => appendRecord(recordPath, text),
        catch: (cause) => cause,
      }).pipe(
        Effect.as(true),
        Effect.catch((cause) =>
          (appendFailing
            ? Effect.void
            : Effect.logWarning('Antigravity identity record could not be appended').pipe(
                Effect.annotateLogs({
                  agentSessionId: session.id,
                  path: recordPath,
                  cause: describeOperationalCause(cause),
                }),
              )
          ).pipe(Effect.as(false)),
        ),
      );
    });

  const poll = Effect.gen(function* () {
    const before = entries.length;
    const first = yield* readRecord;
    if (!first.readable) {
      // Appending blind could not dedupe against what is already recorded.
      unreadable = [recordPath];
      return { changed: false, unreadable };
    }
    let rebased = first.rebased;
    const log = yield* readLog;
    const fresh: string[] = [];
    for (const line of [
      ...pending,
      ...(log ?? []).filter((text) => streamingConversationId(text) !== null),
    ]) {
      if (!recorded.has(line) && !fresh.includes(line)) fresh.push(line);
    }
    let appendFailed = false;
    if (fresh.length > 0) {
      if (yield* append(fresh)) {
        pending = [];
        appendFailing = false;
        // Entries come from the record only: read back what was just written.
        const again = yield* readRecord;
        rebased ||= again.rebased;
        if (!again.readable) appendFailed = true;
      } else {
        pending = fresh;
        appendFailing = true;
        appendFailed = true;
      }
    }
    unreadable = [...(log === null ? [logPath] : []), ...(appendFailed ? [recordPath] : [])];
    return { changed: rebased || entries.length !== before, unreadable };
  });

  return {
    poll,
    read: (input) =>
      buildIdentityRead({
        legacySeed: input.legacySeed,
        native: entries.map(({ id, at }) => ({ native: nativeRef(id), at })),
        // Every conversation switch logs its own `Streaming conversation` line, so there is no separate reset.
        resets: [],
        sdk: sdkIdentityEvidence(input.sdk),
        unreadable,
      }),
  };
}
