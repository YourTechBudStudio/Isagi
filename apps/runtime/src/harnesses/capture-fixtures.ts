/**
 * Test support: replays the committed capture fixtures (`<harness>/fixtures/`) through a driver's `observe`, the
 * shared reducer and `liveStateFromObservations` (admission reads the same observations). Not exported from the module
 * index.
 */
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';

import type { AgentHarness } from '@isagi/shared/contracts';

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
import { liveStateFromObservations } from './observation/program-status.js';
import { decodeProgramStatusLine } from './observation/records.js';
import { reduceIncarnation, type IncarnationState } from './observation/reduce.js';

export const fixturesDirectory = (harness: AgentHarness) =>
  join(import.meta.dirname, harness, 'fixtures');

export function fixtureReports(harness: AgentHarness, scenario: string) {
  return readFileSync(join(fixturesDirectory(harness), `${scenario}.program-status.jsonl`), 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => {
      const decoded = decodeProgramStatusLine(line);
      if (decoded === null) throw new Error(`Fixture line does not decode: ${line}`);
      return { receivedAt: decoded.receivedAt, line: decoded.line } satisfies RecordedReport;
    });
}

export function fixtureInputs(harness: AgentHarness, scenario: string) {
  return readFileSync(join(fixturesDirectory(harness), `${scenario}.inputs.jsonl`), 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as { readonly sentAt: string; readonly action?: string });
}

export const unusedFolder: SessionFolder = sessionFolder('/nonexistent/isagi-fixture-session');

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
    live: liveStateFromObservations(result.observations, capture, driver.readiness(lines, capture)),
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
    folder: sessionFolder(directory),
    cleanup: () => rmSync(directory, { recursive: true, force: true }),
  };
}

/** Appends one hook-ledger record (labelled synthetic by the caller) to its native ID's file. */
export function appendHookRecord(
  folder: Pick<SessionFolder, 'directory'>,
  record: {
    readonly harness: AgentHarness;
    readonly harnessSessionId: string;
    readonly nativeEvent: string;
    readonly recordedAt: string;
    readonly event?: unknown;
    readonly ptyProcessId?: number;
  },
) {
  appendFileSync(
    hookLedgerFile(folder, record.harnessSessionId),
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

/**
 * Appends every record of `<harness>/fixtures/<scenario>.harness.jsonl` (complete ledger envelopes, all sessions mixed,
 * in capture order) to its native ID's ledger file in `folder`, unchanged, as the harness's hook or plugin would have.
 */
export function installFixtureLedger(
  folder: Pick<SessionFolder, 'directory'>,
  harness: AgentHarness,
  scenario: string,
) {
  installLedgerFile(folder, join(fixturesDirectory(harness), `${scenario}.harness.jsonl`));
}

/** `installFixtureLedger` for any file of ledger envelopes; throws on a line with no `harnessSessionId`. */
export function installLedgerFile(folder: Pick<SessionFolder, 'directory'>, path: string) {
  const lines = readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim());
  for (const line of lines) {
    const id = (JSON.parse(line) as { readonly harnessSessionId?: unknown }).harnessSessionId;
    if (typeof id !== 'string' || id === '') {
      throw new Error(`Ledger line has no harnessSessionId: ${line}`);
    }
    appendFileSync(hookLedgerFile(folder, id), `${line}\n`);
  }
}

/** A native ID's hook-ledger file: `<hex(harnessSessionId)>.harness.jsonl`, as hook scripts and plugins name it. */
function hookLedgerFile(folder: Pick<SessionFolder, 'directory'>, harnessSessionId: string) {
  return join(
    folder.directory,
    `${Buffer.from(harnessSessionId, 'utf8').toString('hex')}.harness.jsonl`,
  );
}
