/// <reference types="node" />
/**
 * One `codex app-server --listen stdio://` process as a line transport, scoped.
 * Spawns in a detached process group (ADR 0012) so desktop whole-group `SIGTERM` never terminates
 * it before scope finalizers run, closes stdin on release, and sends `-pid` `SIGTERM` (swallowing
 * `ESRCH`) if it does not exit within `exitWait`. Never `SIGKILL`.
 */
import { spawn as spawnChild, type ChildProcess } from 'node:child_process';
import process from 'node:process';
import { createInterface } from 'node:readline';

import { Data, Effect, Stream, type Scope } from 'effect';

/** JSON-RPC lines in and out of one app-server process. */
export interface Transport {
  /** Stdout, one line at a time. Ends when stdout ends: the process exited or crashed. */
  readonly lines: Stream.Stream<string>;
  /** Writes one line to stdin. Lost silently once the process is gone (`lines` then ends). */
  readonly write: (line: string) => Effect.Effect<void>;
}

/** An app-server process for as long as the scope lives. */
export type OpenTransport = Effect.Effect<Transport, SpawnFailed, Scope.Scope>;

/** The app-server process could not be started (e.g. `codex` is not on `PATH`). */
export class SpawnFailed extends Data.TaggedError('SpawnFailed') {}

export interface ProcessOptions {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  /** The whole process environment: it replaces the parent's. */
  readonly environment: Readonly<Record<string, string | undefined>>;
  /** How long the release waits for an exit after closing stdin before sending SIGTERM. */
  readonly exitWait: number;
}

const exited = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null;

const waitForExitAfterClosingStdin = (child: ChildProcess) =>
  Effect.callback<void>((resume) => {
    if (exited(child)) return resume(Effect.void);
    const onExit = () => resume(Effect.void);
    child.once('exit', onExit);
    child.stdin?.end();
    return Effect.sync(() => {
      child.off('exit', onExit);
    });
  });

function terminateGroup(child: ChildProcess): void {
  if (exited(child)) return;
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
 * Closes stdin, which makes the app-server stop its running commands and exit, then waits up to
 * `exitWait` milliseconds for the exit; after that, `-pid` SIGTERM and no further wait. Never SIGKILL.
 */
const stop = (child: ChildProcess, exitWait: number) =>
  waitForExitAfterClosingStdin(child).pipe(
    Effect.timeout(exitWait),
    Effect.catch(() => Effect.sync(() => terminateGroup(child))),
  );

/** Starts a detached process and owns it for the scope. */
export const openProcess = (options: ProcessOptions): OpenTransport =>
  Effect.acquireRelease(
    Effect.callback<ChildProcess, SpawnFailed>((resume) => {
      const child = spawnChild(options.command, [...options.args], {
        env: options.environment,
        stdio: ['pipe', 'pipe', 'ignore'],
        detached: process.platform !== 'win32',
      });
      // Later errors (a write after exit) surface as the end of stdout instead.
      child.stdin?.on('error', () => {});
      child.once('spawn', () => resume(Effect.succeed(child)));
      child.once('error', () => resume(Effect.fail(new SpawnFailed())));
    }),
    (child) => stop(child, options.exitWait),
  ).pipe(
    Effect.map((child): Transport => ({
      lines: Stream.fromAsyncIterable(
        createInterface({ input: child.stdout!, crlfDelay: Infinity }),
        () => undefined,
      ).pipe(Stream.ignore),
      write: (line) =>
        Effect.sync(() => {
          if (child.stdin?.writable === true) child.stdin.write(`${line}\n`);
        }),
    })),
  );

/** A Codex app-server over stdio, by default the user's installed `codex` found on `PATH`. */
export const openAppServer = (
  environment: Readonly<Record<string, string | undefined>>,
  executable = 'codex',
): OpenTransport =>
  openProcess({
    command: executable,
    args: ['app-server', '--listen', 'stdio://'],
    environment,
    exitWait: 3000,
  });
