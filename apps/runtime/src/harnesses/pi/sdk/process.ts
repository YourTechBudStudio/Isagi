/**
 * Pi `--mode rpc` subprocess transport and strict LF-only byte-stream splitter (`program-design.md` §3.6).
 *
 * NEVER uses Node `readline` (which splits JSON strings on Unicode `U+2028`/`U+2029`).
 * Scans raw `Buffer` bytes exclusively for `0x0a` (`\n`), stripping at most one trailing `0x0d`
 * (`\r`), with a `16 MiB` frame guard (`ToolFault('PiFrameTooLarge')`).
 */
import { ToolFault } from '@yourtechbudstudio/fluidcast-harness';
import { Cause, type Deferred, Effect, Queue, type Scope, Stream } from 'effect';

import { openDetachedProcess, type DetachedProcessExit } from '../../drivers/sdk/process.js';
import type { HarnessAdapterError } from '../../types.js';

export const PI_MAX_FRAME_BYTES = 16 * 1024 * 1024;

export interface LfLineSplitter {
  /** Feeds a raw chunk and returns every complete LF-delimited UTF-8 line. Throws `ToolFault('PiFrameTooLarge')` on overflow. */
  readonly push: (chunk: Buffer | Uint8Array | string) => readonly string[];
  /** Flushes any remaining buffered bytes at EOF (if non-empty). */
  readonly flush: () => readonly string[];
}

/**
 * Pure byte-stream LF (`0x0a`) line splitter. Strips a single trailing CR (`0x0d`) before LF.
 * Preserves UTF-8 `U+2028`/`U+2029` and multi-byte sequences across chunk boundaries.
 */
export function createLfLineSplitter(maxBytes: number = PI_MAX_FRAME_BYTES): LfLineSplitter {
  let pending: Buffer[] = [];
  let pendingBytes = 0;

  const takeFrame = (extra?: Buffer): string => {
    let buf: Buffer;
    if (pending.length === 0) {
      buf = extra ?? Buffer.alloc(0);
    } else if (extra && extra.length > 0) {
      buf = Buffer.concat([...pending, extra], pendingBytes + extra.length);
    } else if (pending.length === 1) {
      buf = pending[0]!;
    } else {
      buf = Buffer.concat(pending, pendingBytes);
    }
    pending = [];
    pendingBytes = 0;

    if (buf.length > 0 && buf[buf.length - 1] === 0x0d) {
      buf = buf.subarray(0, buf.length - 1);
    }
    return buf.toString('utf8');
  };

  return {
    push(chunk) {
      const buf = Buffer.isBuffer(chunk)
        ? chunk
        : typeof chunk === 'string'
          ? Buffer.from(chunk, 'utf8')
          : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      if (buf.length === 0) return [];

      const lines: string[] = [];
      let start = 0;
      while (start < buf.length) {
        const nl = buf.indexOf(0x0a, start);
        if (nl === -1) {
          const slice = buf.subarray(start);
          if (pendingBytes + slice.length > maxBytes) {
            pending = [];
            pendingBytes = 0;
            throw new ToolFault({ reason: 'PiFrameTooLarge' });
          }
          pending.push(Buffer.from(slice));
          pendingBytes += slice.length;
          break;
        }
        const slice = buf.subarray(start, nl);
        if (pendingBytes + slice.length > maxBytes) {
          pending = [];
          pendingBytes = 0;
          throw new ToolFault({ reason: 'PiFrameTooLarge' });
        }
        lines.push(takeFrame(slice));
        start = nl + 1;
      }
      return lines;
    },
    flush() {
      if (pendingBytes === 0) return [];
      return [takeFrame()];
    },
  };
}

export interface PiRpcProcessHandle {
  readonly lines: Stream.Stream<string, ToolFault>;
  readonly writeLine: (jsonLine: string) => Effect.Effect<void, ToolFault>;
  readonly endStdin: Effect.Effect<void>;
  readonly exit: Deferred.Deferred<DetachedProcessExit>;
  readonly isExited: () => boolean;
  readonly stderrTail: () => string;
}

export interface OpenPiRpcProcessOptions {
  readonly executable: string;
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
  /** Resolved absolute `.jsonl` path on Resume (bypasses Pi's cross-cwd `promptConfirm` hang). */
  readonly sessionFilePath?: string | undefined;
  readonly exitWaitMs?: number | undefined;
  readonly maxFrameBytes?: number | undefined;
}

function buildPiChildEnv(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(environment)) {
    if (key.startsWith('ISAGI_HOOK_')) continue;
    if (value !== undefined) env[key] = value;
  }
  return env;
}

/**
 * Spawns `pi --mode rpc` (plus `--session <absPath>` on Resume) bound to the current Effect `Scope`.
 * Never passes `--no-session` or `-e isagi-session.ts`.
 */
export function openPiRpcProcess(
  options: OpenPiRpcProcessOptions,
): Effect.Effect<PiRpcProcessHandle, HarnessAdapterError, Scope.Scope> {
  const args = [
    '--mode',
    'rpc',
    ...(options.sessionFilePath ? ['--session', options.sessionFilePath] : []),
  ];

  return Effect.gen(function* () {
    const proc = yield* openDetachedProcess({
      command: options.executable,
      args,
      cwd: options.cwd,
      environment: buildPiChildEnv(options.environment),
      exitWaitMs: options.exitWaitMs,
      spawnErrorFaultReason: 'PiStartup',
    });

    const lineQueue = yield* Queue.unbounded<string, Cause.Done | ToolFault>();
    const splitter = createLfLineSplitter(options.maxFrameBytes ?? PI_MAX_FRAME_BYTES);
    let closed = false;

    const finishEnd = () => {
      if (closed) return;
      closed = true;
      Queue.endUnsafe(lineQueue);
    };

    const finishFail = (error: ToolFault) => {
      if (closed) return;
      closed = true;
      Queue.failCauseUnsafe(lineQueue, Cause.fail(error));
    };

    const onData = (chunk: Buffer | string) => {
      if (closed) return;
      try {
        const lines = splitter.push(chunk);
        for (const line of lines) {
          Queue.offerUnsafe(lineQueue, line);
        }
      } catch (error) {
        const fault =
          error instanceof ToolFault ? error : new ToolFault({ reason: 'PiFrameParseFailed' });
        finishFail(fault);
      }
    };

    const onEnd = () => {
      if (closed) return;
      try {
        for (const line of splitter.flush()) {
          Queue.offerUnsafe(lineQueue, line);
        }
      } catch {
        // Ignore flush errors on EOF.
      }
      finishEnd();
    };

    const onError = () => {
      finishEnd();
    };

    proc.stdout.on('data', onData);
    proc.stdout.once('end', onEnd);
    proc.stdout.once('close', onEnd);
    proc.stdout.once('error', onError);

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        proc.stdout.off('data', onData);
        proc.stdout.off('end', onEnd);
        proc.stdout.off('close', onEnd);
        proc.stdout.off('error', onError);
        finishEnd();
      }),
    );

    const lines: Stream.Stream<string, ToolFault> = Stream.fromQueue(lineQueue);

    const writeLine = (jsonLine: string): Effect.Effect<void, ToolFault> => {
      const payload = jsonLine.endsWith('\n') ? jsonLine : `${jsonLine}\n`;
      return proc.writeStdin(payload);
    };

    return {
      lines,
      writeLine,
      endStdin: proc.endStdin,
      exit: proc.exit,
      isExited: proc.isExited,
      stderrTail: proc.stderrTail,
    };
  });
}
