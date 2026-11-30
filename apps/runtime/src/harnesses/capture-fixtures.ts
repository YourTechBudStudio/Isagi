/**
 * Test support: replays the committed capture fixtures (`<harness>/fixtures/`) through a driver's `observe`, the
 * shared reducer and `liveStateFromReports`. Not exported from the module index.
 */
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';

import type {
  IncarnationSources,
  LiveState,
  ObservationResult,
  ObservedSession,
  ProgramStatusCaptureView,
  RecordedReport,
  TerminalDriver,
} from './contract.js';
import { noCapture } from './contract.js';
import { ptyIncarnation } from './incarnation.js';
import { sessionFolder, type SessionFolder } from './ledger.js';
import { liveStateFromReports } from './observation/program-status.js';
import { decodeProgramStatusLine } from './observation/records.js';
import { reduceIncarnation, type IncarnationState } from './observation/reduce.js';

export const fixturesDirectory = (harness: 'claude' | 'codex' | 'pi') =>
  join(import.meta.dirname, harness, 'fixtures');

export function fixtureReports(harness: 'claude' | 'codex' | 'pi', scenario: string) {
  return readFileSync(join(fixturesDirectory(harness), `${scenario}.program-status.jsonl`), 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => {
      const decoded = decodeProgramStatusLine(line);
      if (decoded === null) throw new Error(`Fixture line does not decode: ${line}`);
      return { receivedAt: decoded.receivedAt, line: decoded.line } satisfies RecordedReport;
    });
}

export function fixtureInputs(harness: 'claude' | 'codex' | 'pi', scenario: string) {
  return readFileSync(join(fixturesDirectory(harness), `${scenario}.inputs.jsonl`), 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as { readonly sentAt: string; readonly action?: string });
}

export const unusedFolder: SessionFolder = sessionFolder({
  directory: '/nonexistent/isagi-fixture-session',
  metadataPath: '/nonexistent/isagi-fixture-session/harness.json',
});

export interface Replay {
  readonly result: ObservationResult;
  readonly state: IncarnationState;
  readonly live: LiveState;
}

/** One incarnation's lines through observe, the reducer and the live state, as observation and admission see them. */
export function replayTerminal(
  driver: TerminalDriver,
  lines: readonly RecordedReport[],
  options: {
    readonly live?: boolean;
    readonly capture?: ProgramStatusCaptureView;
    readonly session?: ObservedSession;
    readonly folder?: SessionFolder;
  } = {},
): Replay {
  const session = options.session ?? { id: 1, harness: 'claude', cwd: '/nonexistent' };
  const folder = options.folder ?? unusedFolder;
  const capture = options.capture ?? noCapture;
  const live = options.live ?? true;
  const poll = Effect.runSync(driver.observe(session, ptyIncarnation(1), folder).poll);
  const sources: IncarnationSources = { programStatus: lines, sdk: [], live, capture, folder };
  const result = poll.observe(sources);
  return {
    result,
    state: reduceIncarnation(result.observations, live),
    live: liveStateFromReports(
      lines,
      capture,
      driver.readiness(lines, capture),
      driver.ignoreReport,
    ),
  };
}

/** The lines up to and including the first at or after `at`, for a mid-sequence admission check. */
export function linesThrough(lines: readonly RecordedReport[], at: string) {
  return lines.filter((line) => Date.parse(line.receivedAt) <= Date.parse(at));
}

/** A temporary session folder for tests that tail real files. */
export function temporarySessionFolder(): {
  readonly folder: SessionFolder;
  readonly cleanup: () => void;
} {
  const directory = mkdtempSync(join(tmpdir(), 'isagi-harness-session-'));
  return {
    folder: sessionFolder({ directory, metadataPath: join(directory, 'harness.json') }),
    cleanup: () => rmSync(directory, { recursive: true, force: true }),
  };
}

/** Appends one hook-ledger record (labelled synthetic by the caller) to its native ID's file. */
export function appendHookRecord(
  folder: SessionFolder,
  record: {
    readonly harness: 'claude' | 'codex' | 'pi';
    readonly harnessSessionId: string;
    readonly nativeEvent: string;
    readonly recordedAt: string;
    readonly event?: unknown;
    readonly ptyProcessId?: number;
  },
) {
  appendFileSync(
    join(
      folder.directory,
      `${Buffer.from(record.harnessSessionId, 'utf8').toString('hex')}.harness.jsonl`,
    ),
    `${JSON.stringify({
      schemaVersion: 1,
      recordedAt: record.recordedAt,
      agentSessionId: 1,
      harnessSessionId: record.harnessSessionId,
      ptyProcessId: record.ptyProcessId ?? 1,
      sdkExecutionId: null,
      harness: record.harness,
      nativeEvent: record.nativeEvent,
      event: record.event ?? {},
    })}\n`,
  );
}
