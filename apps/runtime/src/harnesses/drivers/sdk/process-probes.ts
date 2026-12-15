import { existsSync } from 'node:fs';

import { Data, Effect } from 'effect';

import { describeOperationalCause } from '../../../platform/diagnostics/index.js';
import { execCommand } from '../../../platform/process/index.js';
import type { ResumableSessionsUnavailableReason } from './contract.js';

export class ResumableSessionsUnavailableError extends Data.TaggedError(
  'ResumableSessionsUnavailable',
)<{
  readonly reason: ResumableSessionsUnavailableReason;
  readonly diagnostic: string;
}> {}

export type OpenPathsProbeResult =
  | { readonly ok: true; readonly open: ReadonlySet<string> }
  | { readonly ok: false; readonly diagnostic: string };

/**
 * Checks whether a PID is currently alive using `process.kill(pid, 0)`.
 * Returns `true` for `EPERM` (alive, owned by another user) and `false` for `ESRCH` / invalid PIDs.
 */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

/**
 * Returns the subset of `paths` that are currently held open by at least one live OS process.
 * Uses Isagi's interruptible `execCommand` adapter so cancellation aborts the child process, and
 * surfaces spawn failures, timeouts, or non-1 exit codes as `{ ok: false, diagnostic }` rather
 * than falsely reporting locked files as idle.
 */
export const findOpenFilePaths = (paths: readonly string[]): Effect.Effect<OpenPathsProbeResult> =>
  Effect.gen(function* () {
    const existing = paths.filter((filePath) => existsSync(filePath));
    if (existing.length === 0) {
      return { ok: true, open: new Set<string>() } satisfies OpenPathsProbeResult;
    }

    const lsofBin = existsSync('/usr/sbin/lsof') ? '/usr/sbin/lsof' : 'lsof';
    const parseStdout = (stdout: string) => {
      const open = new Set<string>();
      for (const line of stdout.split('\n')) {
        if (line.startsWith('n') && line.length > 1) {
          open.add(line.slice(1));
        }
      }
      return open;
    };

    return yield* execCommand(lsofBin, ['-F', 'n', '--', ...existing], {
      timeout: '3 seconds',
      maxBuffer: 1024 * 1024,
    }).pipe(
      Effect.map((result): OpenPathsProbeResult => ({
        ok: true,
        open: parseStdout(result.stdout),
      })),
      Effect.catchTag('ExecFailed', (error) => {
        // lsof exits with code 1 when none of the target files are open (or some are closed);
        // any open matches are still printed on stdout. Exit codes > 1, spawn failures, or
        // timeouts mean the probe itself could not be trusted.
        if (error.failure.kind === 'exited' && error.failure.exitCode === 1) {
          return Effect.succeed<OpenPathsProbeResult>({
            ok: true,
            open: parseStdout(error.stdout),
          });
        }
        const diagnostic = describeOperationalCause(error);
        return Effect.logWarning('External session lock probe failed').pipe(
          Effect.annotateLogs({ probe: 'lsof', diagnostic }),
          Effect.as<OpenPathsProbeResult>({ ok: false, diagnostic }),
        );
      }),
    );
  });
