import process from 'node:process';

import { runCli, splitJsonFlag, type RunCliOptions } from './main.js';

/**
 * The process boundary, and the only place the CLI reads `process`: run one invocation with this
 * process's streams, directory and environment, then set the exit status and let Node exit on its
 * own, so everything written to stdout (including streamed checkpoint file bytes) is flushed first.
 * Never `process.exit()`.
 *
 * After `serve` hands off, the runtime's own `runMain` owns signals and may call `process.exit`;
 * that is fine because `serve` streams nothing. Every other command wires a one-shot
 * `AbortController` on `SIGINT`/`SIGTERM` so Effect finalizers run cleanly and a second signal hits
 * Node's default termination immediately.
 */
export function runCliProcess(argv: readonly string[], options: RunCliOptions): void {
  const isServe = splitJsonFlag(argv).rest[0] === 'serve';
  const controller = isServe ? undefined : new AbortController();
  let receivedSignal: 'SIGINT' | 'SIGTERM' | undefined;

  const detachSignals = () => {
    if (!controller) return;
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
  };

  const onSigint = () => {
    detachSignals();
    receivedSignal = 'SIGINT';
    controller?.abort();
  };

  const onSigterm = () => {
    detachSignals();
    receivedSignal = 'SIGTERM';
    controller?.abort();
  };

  if (controller) {
    process.on('SIGINT', onSigint);
    process.on('SIGTERM', onSigterm);
  }

  runCli(
    argv,
    {
      stdin: process.stdin,
      stdout: process.stdout,
      stderr: process.stderr,
      cwd: process.cwd(),
      env: process.env,
      unsetEnv: (name) => {
        delete process.env[name];
      },
    },
    controller ? { ...options, signal: options.signal ?? controller.signal } : options,
  )
    .then(
      (code) => {
        process.exitCode =
          receivedSignal === 'SIGINT' ? 130 : receivedSignal === 'SIGTERM' ? 143 : code;
      },
      (error: unknown) => {
        process.stderr.write(
          `isagi: unexpected failure: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
        );
        process.exitCode = 1;
      },
    )
    .finally(() => {
      detachSignals();
    });
}
