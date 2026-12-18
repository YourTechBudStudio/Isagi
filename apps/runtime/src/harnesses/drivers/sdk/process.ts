/**
 * Shared Scope-owned detached subprocess helper for SDK drivers and standalone CLI probes
 * (ADR 0011, ADR 0012).
 *
 * Spawns in a detached process group on POSIX (`detached: process.platform !== 'win32'`) so
 * desktop whole-group `SIGTERM` never tears down the child before Effect Scope finalizers run.
 * On Scope release, closes `stdin`, waits up to `exitWaitMs` for a clean exit, then sends
 * `SIGTERM` to `-pid` (falling back to `child.kill('SIGTERM')`, swallowing `ESRCH`). Never calls
 * `SIGKILL`.
 */
import { spawn as spawnChild, type ChildProcess } from 'node:child_process';
import process from 'node:process';
import type { Readable } from 'node:stream';

import { ToolFault } from '@yourtechbudstudio/fluidcast-harness';
import { Deferred, Effect, Exit, type Scope } from 'effect';

import { HarnessAdapterError } from '../../types.js';

const DEFAULT_EXIT_WAIT_MS = 3_000;
const STDERR_TAIL_MAX_BYTES = 8 * 1024;

export interface DetachedProcessExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

export interface DetachedProcessHandle {
  readonly stdout: Readable;
  readonly writeStdin: (chunk: string) => Effect.Effect<void, ToolFault>;
  readonly endStdin: Effect.Effect<void>;
  readonly exit: Deferred.Deferred<DetachedProcessExit>;
  readonly isExited: () => boolean;
  readonly stderrTail: () => string;
}

export interface OpenDetachedProcessOptions {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string | undefined;
  readonly environment: NodeJS.ProcessEnv;
  readonly exitWaitMs?: number | undefined;
  readonly spawnErrorFaultReason?: string | undefined;
}

function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/**
 * Sends `SIGTERM` to the detached process group (`-pid`) on POSIX, falling back to
 * `child.kill('SIGTERM')` and swallowing `ESRCH`. Never sends `SIGKILL` (ADR 0012).
 */
export function terminateProcessGroup(child: ChildProcess): void {
  if (hasExited(child)) return;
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

/** Bounded UTF-8 byte tail buffer (keeps at most `maxBytes` of recent output). */
function createBoundedTailBuffer(maxBytes: number) {
  let chunks: Buffer[] = [];
  let totalBytes = 0;

  return {
    append(chunk: Buffer | string): void {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      if (buf.length === 0) return;
      if (buf.length >= maxBytes) {
        chunks = [buf.subarray(buf.length - maxBytes)];
        totalBytes = maxBytes;
        return;
      }
      chunks.push(buf);
      totalBytes += buf.length;
      while (totalBytes > maxBytes && chunks.length > 0) {
        const excess = totalBytes - maxBytes;
        const first = chunks[0]!;
        if (first.length <= excess) {
          chunks.shift();
          totalBytes -= first.length;
        } else {
          chunks[0] = first.subarray(excess);
          totalBytes -= excess;
        }
      }
    },
    read(): string {
      if (chunks.length === 0) return '';
      return Buffer.concat(chunks, totalBytes).toString('utf8');
    },
  };
}

/** Spawns a detached child process bound to the current Effect `Scope`. */
export function openDetachedProcess(
  options: OpenDetachedProcessOptions,
): Effect.Effect<DetachedProcessHandle, HarnessAdapterError, Scope.Scope> {
  const exitWaitMs = options.exitWaitMs ?? DEFAULT_EXIT_WAIT_MS;

  return Effect.gen(function* () {
    const exitDeferred = yield* Deferred.make<DetachedProcessExit>();
    const stderrBuf = createBoundedTailBuffer(STDERR_TAIL_MAX_BYTES);
    let exited = false;

    const child = yield* Effect.acquireRelease(
      Effect.callback<ChildProcess, HarnessAdapterError>((resume) => {
        const proc = spawnChild(options.command, [...options.args], {
          ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
          env: options.environment,
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
        });

        let settled = false;
        // Swallow post-exit stdin errors (EPIPE/ERR_STREAM_DESTROYED); callers observe exit instead.
        proc.stdin?.on('error', () => {});
        proc.stderr?.on('data', (chunk: Buffer | string) => {
          stderrBuf.append(chunk);
        });
        proc.once('exit', (code, signal) => {
          exited = true;
          Deferred.doneUnsafe(exitDeferred, Exit.succeed({ code, signal }));
        });
        proc.once('spawn', () => {
          if (settled) return;
          settled = true;
          resume(Effect.succeed(proc));
        });
        // Persistent error listener so late errors after spawn never crash the runtime.
        proc.on('error', (error) => {
          if (settled) return;
          settled = true;
          const detail = options.spawnErrorFaultReason
            ? `${options.spawnErrorFaultReason}: ${error.message}`
            : `Failed to spawn ${options.command}: ${error.message}`;
          resume(Effect.fail(new HarnessAdapterError('unsupported_harness', detail, error)));
        });
      }),
      (proc) =>
        Effect.gen(function* () {
          if (exited || hasExited(proc)) return;
          try {
            proc.stdin?.end();
          } catch {
            // Ignore already-closed stdin during teardown.
          }
          yield* Deferred.await(exitDeferred).pipe(
            Effect.timeout(exitWaitMs),
            Effect.catch(() => Effect.sync(() => terminateProcessGroup(proc))),
          );
        }),
    );

    const stdout = child.stdout;
    if (stdout === null) {
      return yield* new HarnessAdapterError(
        'unsupported_harness',
        `Spawned process ${options.command} without a stdout pipe.`,
      );
    }

    const writeStdin = (chunk: string): Effect.Effect<void, ToolFault> =>
      Effect.callback<void, ToolFault>((resume) => {
        if (exited || hasExited(child) || !child.stdin?.writable) {
          resume(Effect.fail(new ToolFault({ reason: 'ProcessStdinClosed' })));
          return;
        }
        child.stdin.write(chunk, 'utf8', (error) => {
          if (error) {
            resume(Effect.fail(new ToolFault({ reason: 'ProcessStdinWriteFailed' })));
          } else {
            resume(Effect.void);
          }
        });
      });

    const endStdin: Effect.Effect<void> = Effect.sync(() => {
      try {
        if (child.stdin?.writable) child.stdin.end();
      } catch {
        // Ignore already-closed stdin.
      }
    });

    return {
      stdout,
      writeStdin,
      endStdin,
      exit: exitDeferred,
      isExited: () => exited || hasExited(child),
      stderrTail: () => stderrBuf.read(),
    };
  });
}
