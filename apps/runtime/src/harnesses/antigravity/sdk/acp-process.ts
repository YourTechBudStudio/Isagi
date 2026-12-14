/**
 * One `agy acp` process as a line transport, owned by the caller's scope. `node:child_process` directly rather than
 * `platform/process`: `spawnProcessGroup` ignores stdin and `SIGKILL`s on release, and ACP needs stdin and must never
 * be `SIGKILL`ed (that orphans the commands agy runs). Modeled on Fluidcast Codex's app-server process.
 *
 * agy is launched with no `--app-data-dir`, so it shares the conversation store of the user's `agy` TUI, and with no
 * configuration changes (ADR 0007).
 */
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import process from 'node:process';
import { createInterface } from 'node:readline';

import { Data, Deferred, Effect, Option, Stream, type Scope } from 'effect';

/** The process could not be started (for example `agy` is not on `PATH`: `systemErrorCode` `ENOENT`). */
export class AcpSpawnFailed extends Data.TaggedError('AcpSpawnFailed')<{
  readonly command: string;
  readonly systemErrorCode: string | null;
  readonly cause: unknown;
}> {
  override get message() {
    return `Could not start ${this.command}${this.systemErrorCode ? ` (${this.systemErrorCode})` : ''}`;
  }
}

/** How the process ended: the only diagnostics kept from it (stderr is discarded, as it can echo payloads). */
export interface AcpProcessExit {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
}

/** An ACP peer's stdout lines and stdin writes. The seam that tests and the JSON-RPC client meet. */
export interface AcpLineTransport {
  /** Each stdout line once, in order; ends when stdout closes. Consume it once. */
  readonly lines: Stream.Stream<string>;
  /** Writes one line; a no-op once stdin is closed. */
  readonly write: (line: string) => Effect.Effect<void>;
}

export interface AcpProcess extends AcpLineTransport {
  /** Completes once the process has exited. */
  readonly exit: Effect.Effect<AcpProcessExit>;
}

/** What to run. Defaults to the user's installed `agy` on `PATH`, as `agy acp`. */
export interface AcpLaunch {
  readonly command: string;
  readonly args: readonly string[];
}

export const defaultAcpLaunch: AcpLaunch = { command: 'agy', args: ['acp'] };

export interface AcpProcessOptions {
  /** The child's complete environment (not merged over `process.env`). */
  readonly environment: NodeJS.ProcessEnv;
  /** The process working directory; sessions still pass their own `cwd`. Defaults to the runtime's. */
  readonly cwd?: string | undefined;
  readonly launch?: AcpLaunch | undefined;
  /** How long scope release waits for an exit after closing stdin before `SIGTERM`. Default 3 s. */
  readonly exitWaitMs?: number | undefined;
}

export const acpExitWaitMs = 3000;

function terminateGroup(child: ChildProcess): void {
  const pid = child.pid;
  if (process.platform !== 'win32' && pid !== undefined && pid > 0) {
    try {
      process.kill(-pid, 'SIGTERM');
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
    }
  }
  try {
    child.kill('SIGTERM');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
    throw error;
  }
}

/**
 * Closes stdin, which asks agy to stop, then waits up to `exitWaitMs` for the exit; after that, `-pid` `SIGTERM`
 * (swallowing `ESRCH`) and no further wait. Never `SIGKILL`.
 */
const stop = (child: ChildProcess, exited: Deferred.Deferred<AcpProcessExit>, exitWaitMs: number) =>
  Effect.gen(function* () {
    if (yield* Deferred.isDone(exited)) return;
    child.stdin?.end();
    const exit = yield* Effect.timeoutOption(Deferred.await(exited), exitWaitMs);
    if (Option.isNone(exit)) terminateGroup(child);
  });

const start = (options: AcpProcessOptions, launch: AcpLaunch) =>
  Effect.callback<
    { child: ChildProcess; exited: Deferred.Deferred<AcpProcessExit> },
    AcpSpawnFailed
  >((resume) => {
    const exited = Deferred.makeUnsafe<AcpProcessExit>();
    let child: ChildProcess;
    try {
      child = spawn(launch.command, [...launch.args], {
        env: options.environment,
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        stdio: ['pipe', 'pipe', 'ignore'],
        detached: process.platform !== 'win32',
      });
    } catch (cause) {
      return resume(Effect.fail(spawnFailed(launch.command, cause)));
    }
    // A write after exit surfaces as the end of stdout instead.
    child.stdin?.on('error', () => {});
    child.once('exit', (exitCode, signal) =>
      Deferred.doneUnsafe(exited, Effect.succeed({ exitCode, signal })),
    );
    child.once('spawn', () => resume(Effect.succeed({ child, exited })));
    // `on`, not `once`: a second late error (a failed signal) must still find a listener, or it would crash.
    child.on('error', (cause) => {
      // Only a failure to start is reported this way; later errors end stdout.
      if (child.pid === undefined) resume(Effect.fail(spawnFailed(launch.command, cause)));
    });
  });

/** Starts `agy acp` (or `launch`) and owns it for the scope: release closes stdin, waits, then `SIGTERM`s. */
export const openAcpProcess = (
  options: AcpProcessOptions,
): Effect.Effect<AcpProcess, AcpSpawnFailed, Scope.Scope> => {
  const launch = options.launch ?? defaultAcpLaunch;
  return Effect.acquireRelease(start(options, launch), ({ child, exited }) =>
    stop(child, exited, options.exitWaitMs ?? acpExitWaitMs),
  ).pipe(
    Effect.map(({ child, exited }) => {
      // The iterator is taken now, not when `lines` is first pulled: readline's iterator buffers from creation, and
      // one requested after the interface closed (a process that exited before anyone read) would never end.
      const iterator = createInterface({ input: child.stdout!, crlfDelay: Infinity })[
        Symbol.asyncIterator
      ]();
      return { child, exited, iterator };
    }),
    Effect.map(({ child, exited, iterator }) => ({
      lines: Stream.fromAsyncIterable(
        { [Symbol.asyncIterator]: () => iterator },
        () => undefined,
      ).pipe(Stream.ignore),
      write: (line: string) =>
        Effect.sync(() => {
          if (child.stdin?.writable === true) child.stdin.write(`${line}\n`);
        }),
      exit: Deferred.await(exited),
    })),
  );
};

function spawnFailed(command: string, cause: unknown) {
  const code = (cause as { readonly code?: unknown } | null)?.code;
  return new AcpSpawnFailed({
    command,
    systemErrorCode: typeof code === 'string' && code.length > 0 ? code : null,
    cause,
  });
}
