/**
 * Readers of the two runtime-written session files (program design §6.2): `program-status.jsonl` (the PTY capture's
 * format, decoded with the PTY layer's own schema) and `sdk-events.jsonl` (the SDK recorder's). Harness-agnostic.
 */
import { Effect, Schema } from 'effect';

import { programStatusLineSchema } from '../../pty-processes/index.js';
import type { Degraded, GroupedLine, GroupedReport, GroupedSdkLine } from '../contract.js';
import { ptyIncarnation, sdkIncarnation } from '../incarnation.js';
import { jsonlTail, type TailedLine } from '../jsonl-tailer.js';
import type { SessionFolder } from '../ledger.js';

export const sdkEventLineSchema = Schema.Union([
  Schema.Struct({
    schemaVersion: Schema.Literal(1),
    receivedAt: Schema.String,
    sdkExecutionId: Schema.String,
    event: Schema.Unknown,
  }),
  Schema.Struct({
    schemaVersion: Schema.Literal(1),
    receivedAt: Schema.String,
    sdkExecutionId: Schema.String,
    gap: Schema.Struct({ lost: Schema.Number, reason: Schema.Literal('append_failed') }),
  }),
]);
export type SdkEventLine = typeof sdkEventLineSchema.Type;

export interface RuntimeTailRead<Line extends GroupedLine> {
  readonly appended: readonly Line[];
  readonly rebased: boolean;
  /** The file's path when it could not be read this time. */
  readonly unreadable: string | null;
  /** One `unrecognised_record` per malformed line, with its byte offset. */
  readonly degraded: readonly Degraded[];
  /** Bytes consumed so far. */
  readonly size: number;
}

export interface RuntimeTail<Line extends GroupedLine = GroupedLine> {
  readonly path: string;
  /**
   * Reads what was appended since the last read. `minBytes` is the size the caller needs covered (a capture
   * snapshot's `durableBytes`); a read always runs to the file's current end, which is at least that.
   */
  readonly read: (minBytes?: number) => Effect.Effect<RuntimeTailRead<Line>>;
}

function runtimeTail<Line extends GroupedLine>(
  path: string,
  decode: (text: string) => Line | null,
): RuntimeTail<Line> {
  const tail = jsonlTail(path);
  return {
    path,
    read: () =>
      tail.read.pipe(
        Effect.map(({ lines, rebased, size }) => {
          const appended: Line[] = [];
          const degraded: Degraded[] = [];
          for (const line of lines) {
            if (!line.text.trim()) continue;
            const decoded = decodeOrNull(decode, line);
            if (decoded === null) {
              degraded.push({
                code: 'unrecognised_record',
                source: path,
                detail: `malformed line at byte ${line.offset}`,
              });
            } else appended.push(decoded);
          }
          return { appended, rebased, unreadable: null, degraded, size } as RuntimeTailRead<Line>;
        }),
        Effect.catchTag('HarnessSourceUnreadable', () =>
          Effect.succeed<RuntimeTailRead<Line>>({
            appended: [],
            rebased: false,
            unreadable: path,
            degraded: [],
            size: 0,
          }),
        ),
      ),
  };
}

function decodeOrNull<Line>(decode: (text: string) => Line | null, line: TailedLine): Line | null {
  try {
    return decode(line.text);
  } catch {
    return null;
  }
}

const isProgramStatusLine = Schema.is(programStatusLineSchema);
const isSdkEventLine = Schema.is(sdkEventLineSchema);

export function decodeProgramStatusLine(text: string): GroupedReport | null {
  const value: unknown = JSON.parse(text);
  if (!isProgramStatusLine(value)) return null;
  const incarnation = ptyIncarnation(value.ptyProcessId);
  return 'gap' in value
    ? { incarnation, receivedAt: value.receivedAt, line: { _tag: 'Gap', lost: value.gap.lost } }
    : {
        incarnation,
        receivedAt: value.receivedAt,
        line: { _tag: 'Report', payload: value.report },
      };
}

export function decodeSdkEventLine(text: string): GroupedSdkLine | null {
  const value: unknown = JSON.parse(text);
  if (!isSdkEventLine(value)) return null;
  const incarnation = sdkIncarnation(value.sdkExecutionId);
  return 'gap' in value
    ? { incarnation, receivedAt: value.receivedAt, line: { _tag: 'Gap', lost: value.gap.lost } }
    : { incarnation, receivedAt: value.receivedAt, line: { _tag: 'Event', event: value.event } };
}

export const programStatusTail = (path: string): RuntimeTail<GroupedReport> =>
  runtimeTail(path, decodeProgramStatusLine);

export const sdkEventsTail = (path: string): RuntimeTail<GroupedSdkLine> =>
  runtimeTail(path, decodeSdkEventLine);

/** A fresh full read of `sdk-events.jsonl`, for a resume plan. */
export function readAllSdkLines(folder: SessionFolder): Effect.Effect<{
  readonly lines: readonly GroupedSdkLine[];
  readonly unreadable: readonly string[];
}> {
  return sdkEventsTail(folder.sdkEventsPath)
    .read()
    .pipe(
      Effect.map((read) => ({
        lines: read.appended,
        unreadable: read.unreadable === null ? [] : [read.unreadable],
      })),
    );
}
