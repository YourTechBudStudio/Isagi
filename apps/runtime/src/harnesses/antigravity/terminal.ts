/**
 * Antigravity's terminal driver (program design §3.4, §4.2): the PTY launch envelope, readiness at the first `idle`,
 * and an observer that hides agy's startup sign-in blip in front of the shared OSC 7501 mapping.
 */
import { realpath } from 'node:fs/promises';

import { Effect } from 'effect';

import { describeOperationalCause } from '../../platform/diagnostics/index.js';
import type {
  IncarnationSources,
  ObservationResult,
  ProgramStatusCaptureView,
  Readiness,
  RecordedReport,
  TerminalDriver,
} from '../contract.js';
import { nativeValue } from '../native-ref.js';
import { parseProgramStatusReport, reportObservations } from '../observation/program-status.js';
import { agyLogPath } from './paths.js';

/**
 * How long a startup `blocked:auth` with nothing after it is held before it counts. agy (1.5.20, 1.5.23) reports it at
 * every launch, signed in or not, and replaces it with `idle` once keyring sign-in succeeds: 16–52 ms later with a
 * valid token, but 1064 ms later when the hourly token had expired and agy refreshed it and called its backend first
 * (`split_paste_skill` fixture), and longer on a slow network. Signed out, it stays for as long as agy waits for a
 * sign-in, so a real sign-out still reads as needs you once this grace passes.
 */
export const antigravityAuthGraceMs = 5000;

const reportState = (line: RecordedReport) =>
  line.line._tag === 'Report' ? parseProgramStatusReport(line.line.payload) : null;

const firstIdleIndex = (lines: readonly RecordedReport[]) =>
  lines.findIndex((line) => reportState(line)?.state === 'idle');

/** Ready at the first recorded `idle` report (agy drops input until then). Latched: lines are append-only. */
export function antigravityReadiness(lines: readonly RecordedReport[]): Readiness {
  const index = firstIdleIndex(lines);
  return { readyAt: index === -1 ? null : (lines[index]?.receivedAt ?? null) };
}

/**
 * The program-status lines with agy's startup sign-in blip removed. A `blocked` report of kind `auth` that comes
 * before the first `idle` is dropped when any later line exists; when it is the last line it is kept only once the
 * live capture has read past `receivedAt + antigravityAuthGraceMs` with no pending loss, and until then dropped with that deadline as
 * `recheckAt`. A non-live incarnation (no capture) drops it with no `recheckAt`: its process is gone, so nothing waits
 * on it. Every other line, and every line from the first `idle` on, passes unchanged.
 */
export function withoutStartupAuthBlip(
  lines: readonly RecordedReport[],
  capture: ProgramStatusCaptureView,
): { readonly lines: readonly RecordedReport[]; readonly recheckAt?: string } {
  const readyIndex = firstIdleIndex(lines);
  const preReadyEnd = readyIndex === -1 ? lines.length : readyIndex;
  const kept: RecordedReport[] = [];
  let recheckAt: string | undefined;
  lines.forEach((line, index) => {
    const report = reportState(line);
    const blip = index < preReadyEnd && report?.state === 'blocked' && report.kind === 'auth';
    if (!blip) {
      kept.push(line);
      return;
    }
    if (index < lines.length - 1 || capture.capturedAt === null) return;
    const deadline = Date.parse(line.receivedAt) + antigravityAuthGraceMs;
    // With reports lost, the `idle` that ends the blip may be among them: keep holding, as Codex's readiness does.
    if (capture.pendingLoss === 0 && Date.parse(capture.capturedAt) >= deadline) {
      kept.push(line);
      return;
    }
    recheckAt = new Date(deadline).toISOString();
  });
  return recheckAt === undefined ? { lines: kept } : { lines: kept, recheckAt };
}

const observe = (sources: IncarnationSources): ObservationResult => {
  const readiness = antigravityReadiness(sources.programStatus);
  const filtered = withoutStartupAuthBlip(sources.programStatus, sources.capture);
  const result = reportObservations(filtered.lines, {
    readiness,
    classifyWorking: () => 'eligible',
  });
  return filtered.recheckAt === undefined ? result : { ...result, recheckAt: filtered.recheckAt };
};

/**
 * The worktree path as the filesystem spells it (symlinks resolved, on-disk case), so `cwd`, `PWD` and the trusted
 * workspace entry are one string and agy shows no trust prompt. `fs.promises.realpath` is the native call; the JS
 * `realpathSync` keeps a non-canonical case on macOS. A path that cannot be resolved is used as given, and the PTY
 * layer reports the spawn failure as it does for every harness.
 */
export const canonicalWorkingDirectory = Effect.fn('harnesses.antigravityWorkingDirectory')(
  function* (cwd: string) {
    return yield* Effect.tryPromise({ try: () => realpath(cwd), catch: (cause) => cause }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning('Antigravity working directory could not be canonicalized').pipe(
          Effect.annotateLogs({ cwd, cause: describeOperationalCause(cause) }),
          Effect.as(cwd),
        ),
      ),
    );
  },
);

export const antigravityTerminalDriver: TerminalDriver = {
  launch: (session, context) =>
    Effect.gen(function* () {
      const cwd = yield* canonicalWorkingDirectory(session.cwd);
      yield* Effect.logInfo('Antigravity harness launch envelope prepared').pipe(
        Effect.annotateLogs({
          agentSessionId: session.id,
          cwd,
          ...(cwd === session.cwd ? {} : { requestedCwd: session.cwd }),
          resume: context.resume._tag,
          model: context.model,
          effort: context.effort,
        }),
      );
      return {
        command: 'agy',
        args: [
          // Session-only (`agy --help`: never saved), so no Antigravity configuration changes.
          '--settings',
          JSON.stringify({ trustedWorkspaces: [cwd] }),
          '--log-file',
          agyLogPath(context.folder),
          ...(context.resume._tag === 'Resume'
            ? ['--conversation', nativeValue(context.resume.native)]
            : []),
          ...(context.model ? ['--model', context.model] : []),
          ...(context.effort ? ['--effort', context.effort] : []),
        ],
        cwd,
        launchMode: 'user_shell' as const,
        envOverrides: { PWD: cwd, AGY_CLI_OSC7501: 'on' },
        envForProcess: context.envForProcess,
        programStatus: { recordPath: context.folder.programStatusPath },
      };
    }),
  observe: () => ({ poll: Effect.succeed({ changed: false, unreadable: [], observe }) }),
  readiness: (lines) => antigravityReadiness(lines),
  // No `ignoreReport`: admission requires readiness, which already orders it after the blip.
};
