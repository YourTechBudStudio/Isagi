import { readFile } from 'node:fs/promises';
import process from 'node:process';

import { Context, Duration, Effect, Layer } from 'effect';

import { execCommand } from '../../platform/process/index.js';
import { BrowserHostSetupRequired, BrowserLaunchFailed, truncateDiagnostic } from '../errors.js';

const ROOT_SANDBOX_SIGNATURE = /Running as root without --no-sandbox/i;
const NO_SANDBOX_SIGNATURE = /No usable sandbox!|Operation not permitted|userns/i;
const MISSING_LIB_STDERR_PATTERN = /error while loading shared libraries:\s*([^\s:]+)/gi;
const LDD_NOT_FOUND_PATTERN = /^\s*([^\s=>]+)\s*=>\s*not found\b/gim;
const PROBE_TIMEOUT_MS = 5_000;

export interface HostDiagnosticsProbeShape {
  readonly platform: NodeJS.Platform;
  readonly geteuid: () => number | null;
  readonly runCommand: (
    command: string,
    args: readonly string[],
    timeoutMs: number,
  ) => Effect.Effect<{ readonly stdout: string; readonly stderr: string } | null>;
  readonly readTextFile: (path: string) => Effect.Effect<string | null>;
}

export class HostDiagnosticsProbe extends Context.Service<
  HostDiagnosticsProbe,
  HostDiagnosticsProbeShape
>()('isagi/runtime/browser/HostDiagnosticsProbe') {
  static readonly layer = Layer.succeed(
    HostDiagnosticsProbe,
    HostDiagnosticsProbe.of({
      platform: process.platform,
      geteuid: () => (typeof process.geteuid === 'function' ? process.geteuid() : null),
      runCommand: (command, args, timeoutMs) =>
        execCommand(command, args, { timeout: Duration.millis(timeoutMs) }).pipe(
          Effect.map((result) => ({ stdout: result.stdout, stderr: result.stderr })),
          Effect.catchTag('ExecFailed', (error) =>
            Effect.succeed({ stdout: error.stdout, stderr: error.stderr }),
          ),
        ),
      readTextFile: (path) =>
        Effect.tryPromise({
          try: () => readFile(path, 'utf8'),
          catch: () => null,
        }).pipe(Effect.catch(() => Effect.succeed(null))),
    }),
  );
}

function parseMissingLibrariesFromOutput(output: string): string[] {
  const libs = new Set<string>();
  for (const match of output.matchAll(MISSING_LIB_STDERR_PATTERN)) {
    const lib = match[1]?.trim();
    if (lib) libs.add(lib);
  }
  for (const match of output.matchAll(LDD_NOT_FOUND_PATTERN)) {
    const lib = match[1]?.trim();
    if (lib) libs.add(lib);
  }
  return [...libs].sort();
}

const probeMissingLibraries = Effect.fnUntraced(function* (
  probe: HostDiagnosticsProbeShape,
  executablePath: string,
  stderr: string,
) {
  const libs = new Set<string>(parseMissingLibrariesFromOutput(stderr));

  const versionResult = yield* probe.runCommand(executablePath, ['--version'], PROBE_TIMEOUT_MS);
  if (versionResult) {
    for (const lib of parseMissingLibrariesFromOutput(
      `${versionResult.stdout}\n${versionResult.stderr}`,
    )) {
      libs.add(lib);
    }
  }

  const lddResult = yield* probe.runCommand('ldd', [executablePath], PROBE_TIMEOUT_MS);
  if (lddResult) {
    for (const lib of parseMissingLibrariesFromOutput(`${lddResult.stdout}\n${lddResult.stderr}`)) {
      libs.add(lib);
    }
  }

  return [...libs].sort();
});

/**
 * Classifies a Chromium launch failure in the strict precedence order of program design §4.1:
 *   1. Root without sandbox (`root_sandbox_unsupported`)
 *   2. Missing shared libraries on Linux (`missing_libraries`) — checked BEFORE AppArmor userns
 *   3. Sandbox blocked (`sandbox_blocked`), with optional AppArmor userns corroboration
 *   4. Generic launch failure (`launch_failed`)
 */
export const diagnoseChromiumLaunchFailure = Effect.fnUntraced(function* (input: {
  readonly probe: HostDiagnosticsProbeShape;
  readonly executablePath: string;
  readonly stderr: string;
  readonly fallbackMessage?: string | undefined;
}): Effect.fn.Return<BrowserHostSetupRequired | BrowserLaunchFailed> {
  const { probe, executablePath, stderr, fallbackMessage } = input;
  const diagnosticText = stderr.trim().length > 0 ? stderr : (fallbackMessage ?? '');

  // 1. Root sandbox check
  const euid = probe.geteuid();
  if (ROOT_SANDBOX_SIGNATURE.test(stderr) || (NO_SANDBOX_SIGNATURE.test(stderr) && euid === 0)) {
    return new BrowserHostSetupRequired({
      reason: 'root_sandbox_unsupported',
      missingLibraries: [],
      diagnostic: truncateDiagnostic(diagnosticText),
    });
  }

  // 2. Missing shared libraries FIRST on Linux (before AppArmor userns)
  if (probe.platform === 'linux') {
    const missing = yield* probeMissingLibraries(probe, executablePath, stderr);
    if (missing.length > 0) {
      return new BrowserHostSetupRequired({
        reason: 'missing_libraries',
        missingLibraries: missing,
        diagnostic: truncateDiagnostic(diagnosticText),
      });
    }
  }

  // 3. Sandbox blocked (AppArmor userns is corroborating context only, never standalone)
  if (NO_SANDBOX_SIGNATURE.test(stderr)) {
    let enriched = diagnosticText;
    if (probe.platform === 'linux') {
      const apparmor = yield* probe.readTextFile(
        '/proc/sys/kernel/apparmor_restrict_unprivileged_userns',
      );
      if (apparmor?.trim() === '1') {
        enriched =
          `${diagnosticText}\n[corroboration: apparmor_restrict_unprivileged_userns=1]`.trim();
      }
    }
    return new BrowserHostSetupRequired({
      reason: 'sandbox_blocked',
      missingLibraries: [],
      diagnostic: truncateDiagnostic(enriched),
    });
  }

  // 4. Fallback
  return new BrowserLaunchFailed({
    reason: 'launch_failed',
    diagnostic: truncateDiagnostic(diagnosticText),
    status: 503,
  });
});
