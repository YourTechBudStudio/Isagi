import { appendFileSync, statSync } from 'node:fs';

import { Schema } from 'effect';

/**
 * The generic OSC 7501 program-status capture: a program reports its state as `ESC ] 7501 ; <payload> BEL|ST`, and the
 * runtime records every report raw, stamped with its own receipt time, in a JSONL file the launcher chose. The PTY
 * layer never interprets a payload; whoever launched the program reads the file (ADR 0007).
 *
 * The capture only observes: it never alters output bytes and never touches input. A report it cannot record is
 * counted as a loss and notified as `CaptureFailed` at once; the next successful append (or `close`) is preceded by
 * one gap line, so a reader can tell that status went missing and when. The support query (`ESC ] 7501 ; ?`) is answered by the terminal-query filter and skipped
 * here.
 *
 * Pure and synchronous apart from the appends: it runs inside node-pty's data callback, where no Effect may run.
 */

const ESC = '\x1b';
const BEL = '\x07';
const ST = `${ESC}\\`;
const reportPrefix = `${ESC}]7501;`;

/** The longest unterminated report the scanner holds, in UTF-16 code units (string length, not bytes). */
export const maxProgramStatusCarryCodeUnits = 8 * 1024;

const lineBase = {
  schemaVersion: Schema.Literal(1),
  /** Runtime receipt time (ISO 8601), the clock every turn and readiness rule uses. */
  receivedAt: Schema.String,
  ptyProcessId: Schema.Number,
};

export const programStatusLineSchema = Schema.Union([
  Schema.Struct({ ...lineBase, report: Schema.String }),
  Schema.Struct({
    ...lineBase,
    gap: Schema.Struct({
      lost: Schema.Number,
      reason: Schema.Literals(['oversize', 'append_failed']),
    }),
  }),
]);
export type ProgramStatusLine = typeof programStatusLineSchema.Type;
export type ProgramStatusGapReason = 'oversize' | 'append_failed';

export interface ProgramStatusSnapshot {
  /** Bumps on every appended line and every counted loss; the conditional write compares only this. */
  readonly version: number;
  /** Record file size after this process's last successful append (the size at creation before any). */
  readonly durableBytes: number;
  /** Losses with no gap line yet. */
  readonly pendingLoss: number;
  /** Runtime time of the read. */
  readonly at: string;
}

export type ProgramStatusNotice =
  | { readonly _tag: 'Recorded' }
  | {
      readonly _tag: 'CaptureFailed';
      readonly at: string;
      /** `oversize`: the program sent a report past the carry cap; `append_failed`: the record file refused a line. */
      readonly reason: ProgramStatusGapReason;
      /** The append error for `append_failed`, null for `oversize`. */
      readonly cause: unknown;
      /** Losses since the last successful append, this one included; 1 starts a new run of losses. */
      readonly pendingLoss: number;
    };

export interface ProgramStatusCapture {
  /** Called once by the adapter when the process starts; notices go to its events queue. */
  readonly listen: (notify: (notice: ProgramStatusNotice) => void) => void;
  /** Scan an output chunk for reports and append each. Never alters bytes. */
  readonly observe: (chunk: string) => void;
  /** At exit, before `Exited`: drop an unterminated carry (not a loss) and append a pending gap line if possible. */
  readonly close: () => void;
  readonly snapshot: () => ProgramStatusSnapshot;
}

export function createProgramStatusCapture(input: {
  readonly ptyProcessId: number;
  readonly recordPath: string;
  /** Test seam; defaults to `new Date().toISOString()`. */
  readonly now?: () => string;
  /** Test seam; appends `line` and returns the file size afterwards. Throws on failure. */
  readonly append?: (path: string, line: string) => number;
}): ProgramStatusCapture {
  const now = input.now ?? (() => new Date().toISOString());
  const append = input.append ?? appendRecordLine;
  let notify: (notice: ProgramStatusNotice) => void = () => {};
  let carry = '';
  let version = 0;
  let durableBytes = initialSize(input.recordPath);
  let pendingLoss = 0;
  let pendingSince = '';
  let pendingReason: ProgramStatusGapReason = 'append_failed';

  // Every loss is counted and notified at once, so observation learns of it even if no later report brings its gap
  // line.
  const loseReport = (at: string, reason: ProgramStatusGapReason, cause: unknown) => {
    if (pendingLoss === 0) {
      pendingSince = at;
      pendingReason = reason;
    }
    pendingLoss += 1;
    version += 1;
    notify({ _tag: 'CaptureFailed', at, reason, cause, pendingLoss });
  };

  // One line, or the append error; the caller decides what a failure costs.
  const write = (line: ProgramStatusLine): { readonly failed: unknown } | null => {
    try {
      durableBytes = append(input.recordPath, `${JSON.stringify(line)}\n`);
    } catch (cause) {
      return { failed: cause };
    }
    version += 1;
    notify({ _tag: 'Recorded' });
    return null;
  };

  const writeGap = () =>
    write({
      schemaVersion: 1,
      receivedAt: pendingSince,
      ptyProcessId: input.ptyProcessId,
      gap: { lost: pendingLoss, reason: pendingReason },
    });

  const record = (report: string, receivedAt: string) => {
    // The gap goes first so a reader sees the loss before the report that follows it. If it cannot be written, the
    // report is not attempted either: writing it would put it ahead of the loss it follows.
    if (pendingLoss > 0) {
      const gapFailure = writeGap();
      if (gapFailure !== null) {
        loseReport(receivedAt, 'append_failed', gapFailure.failed);
        return;
      }
      pendingLoss = 0;
    }
    const failure = write({
      schemaVersion: 1,
      receivedAt,
      ptyProcessId: input.ptyProcessId,
      report,
    });
    // Not retried: a later report supersedes it, and the gap line says it was lost.
    if (failure !== null) loseReport(receivedAt, 'append_failed', failure.failed);
  };

  return {
    listen: (listener) => {
      notify = listener;
    },
    observe: (chunk) => {
      if (chunk.length === 0) return;
      const scanned = scanProgramStatusReports(carry, chunk);
      carry = scanned.carry;
      if (scanned.events.length === 0) return;
      const receivedAt = now();
      // In stream order, so a gap line lands exactly where the loss happened among the chunk's reports.
      for (const event of scanned.events) {
        if (event._tag === 'Report') record(event.payload, receivedAt);
        else loseReport(receivedAt, 'oversize', null);
      }
    },
    close: () => {
      // A truncated report is not a reported state, so dropping it costs nothing a reader could act on.
      carry = '';
      if (pendingLoss > 0 && writeGap() === null) pendingLoss = 0;
    },
    snapshot: () => ({ version, durableBytes, pendingLoss, at: now() }),
  };
}

/** One finding of the scanner, in stream order: a complete report's payload, or a report lost to the carry cap. */
export type ProgramStatusScanEvent =
  | { readonly _tag: 'Report'; readonly payload: string }
  | { readonly _tag: 'Oversize' };

/**
 * Finds reports in `carry + chunk`, in stream order. A payload ends at the first BEL or `ESC \`, and any other ESC
 * aborts it as xterm does; a payload starting with `?` is the support query and is skipped. A report longer than
 * `maxProgramStatusCarryCodeUnits` is an `Oversize` event. The returned carry is an unterminated report or a trailing
 * partial prefix; an unterminated report past the cap is dropped as `Oversize` instead.
 */
export function scanProgramStatusReports(
  carry: string,
  chunk: string,
): { readonly events: readonly ProgramStatusScanEvent[]; readonly carry: string } {
  const data = carry + chunk;
  const events: ProgramStatusScanEvent[] = [];
  let from = 0;
  for (;;) {
    const start = data.indexOf(reportPrefix, from);
    if (start === -1) {
      return { events, carry: partialPrefixAtEnd(data, from) };
    }
    const payloadStart = start + reportPrefix.length;
    const end = terminatorAt(data, payloadStart);
    if (end._tag === 'Incomplete') {
      const held = data.slice(start);
      if (held.length > maxProgramStatusCarryCodeUnits) {
        events.push({ _tag: 'Oversize' });
        return { events, carry: '' };
      }
      return { events, carry: held };
    }
    if (end._tag === 'Aborted') {
      // Any other ESC cancels an OSC string in xterm, so this was never a report; scan on from that ESC.
      from = end.at;
      continue;
    }
    const payload = data.slice(payloadStart, end.at);
    if (end.at - start > maxProgramStatusCarryCodeUnits) events.push({ _tag: 'Oversize' });
    else if (!payload.startsWith('?')) events.push({ _tag: 'Report', payload });
    from = end.at + end.length;
  }
}

type Terminator =
  | { readonly _tag: 'Ended'; readonly at: number; readonly length: number }
  | { readonly _tag: 'Aborted'; readonly at: number }
  | { readonly _tag: 'Incomplete' };

/** The first BEL or `ESC \` after `from`; an ESC starting anything else aborts the string. */
function terminatorAt(data: string, from: number): Terminator {
  for (let at = from; at < data.length; at++) {
    const char = data[at];
    if (char === BEL) return { _tag: 'Ended', at, length: 1 };
    if (char !== ESC) continue;
    if (at + 1 === data.length) return { _tag: 'Incomplete' };
    return data[at + 1] === '\\'
      ? { _tag: 'Ended', at, length: ST.length }
      : { _tag: 'Aborted', at };
  }
  return { _tag: 'Incomplete' };
}

/** The tail of `data` (from `from` on) that could still become `ESC ] 7501 ;`, or `''`. */
function partialPrefixAtEnd(data: string, from: number): string {
  const earliest = Math.max(from, data.length - reportPrefix.length + 1);
  for (let at = earliest; at < data.length; at++) {
    if (data[at] === ESC && reportPrefix.startsWith(data.slice(at))) return data.slice(at);
  }
  return '';
}

function appendRecordLine(path: string, line: string): number {
  appendFileSync(path, line, { encoding: 'utf8', mode: 0o600 });
  return statSync(path).size;
}

function initialSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}
