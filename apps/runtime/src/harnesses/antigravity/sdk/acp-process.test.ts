/**
 * The `agy acp` process wrapper over real child processes: tiny `node` scripts stand in for agy, so the stdin-close
 * exit, the `SIGTERM` fallback and spawn failure run against the operating system, not a fake.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Effect, Exit, Stream } from 'effect';

import { expectNoProcessMatching } from '../../../../test/test-support.js';
import { AcpSpawnFailed, openAcpProcess, type AcpProcess } from './acp-process.js';

/** Echoes each stdin line and exits when stdin ends, as agy does when its client closes stdin. */
const echoScript = `
const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('line', (line) => process.stdout.write('echo:' + line + '\\n'));
rl.on('close', () => process.exit(0));
`;

/** Ignores stdin closing and keeps running: only a signal stops it. */
const stubbornScript = `
process.stdin.resume();
process.stdin.on('end', () => {});
process.stdout.write('ready\\n');
setInterval(() => {}, 1000);
`;

const withScripts = async (run: (dir: string) => Promise<void>) => {
  const dir = mkdtempSync(join(tmpdir(), 'isagi-acp-process-'));
  writeFileSync(join(dir, 'echo.cjs'), echoScript);
  writeFileSync(join(dir, 'stubborn.cjs'), stubbornScript);
  try {
    await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const launch = (script: string) => ({ command: process.execPath, args: [script] });

test('lines round-trip, and scope release closes stdin so the process exits on its own', () =>
  withScripts(async (dir) => {
    const script = join(dir, 'echo.cjs');
    let opened: AcpProcess | undefined;
    const started = Date.now();
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          opened = yield* openAcpProcess({
            environment: process.env,
            cwd: dir,
            launch: launch(script),
            exitWaitMs: 5000,
          });
          yield* opened.write('{"jsonrpc":"2.0","id":1}');
          const first = yield* opened.lines.pipe(Stream.take(1), Stream.runCollect);
          assert.deepEqual(first, ['echo:{"jsonrpc":"2.0","id":1}']);
        }),
      ),
    );
    // Released well before the 5 s wait: the exit came from closing stdin, not from SIGTERM.
    assert.ok(Date.now() - started < 4000);
    const exit = await Effect.runPromise(opened!.exit);
    assert.deepEqual(exit, { exitCode: 0, signal: null });
    await Effect.runPromise(expectNoProcessMatching(script));
  }));

test('a process that ignores stdin closing gets SIGTERM after the exit wait, never SIGKILL', () =>
  withScripts(async (dir) => {
    const script = join(dir, 'stubborn.cjs');
    let opened: AcpProcess | undefined;
    let readyAt = 0;
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          opened = yield* openAcpProcess({
            environment: process.env,
            launch: launch(script),
            exitWaitMs: 200,
          });
          yield* opened.lines.pipe(Stream.take(1), Stream.runDrain);
          readyAt = Date.now();
        }),
      ),
    );
    assert.ok(Date.now() - readyAt >= 190, 'release waited for the exit before signalling');
    const exit = await Effect.runPromise(opened!.exit);
    assert.deepEqual(exit, { exitCode: null, signal: 'SIGTERM' });
    await Effect.runPromise(expectNoProcessMatching(script));
  }));

test('a write after the process has exited is dropped without failing', () =>
  withScripts(async (dir) => {
    const script = join(dir, 'quick.cjs');
    writeFileSync(script, 'process.exit(3);');
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const opened = yield* openAcpProcess({
            environment: process.env,
            launch: launch(script),
          });
          assert.deepEqual(yield* opened.exit, { exitCode: 3, signal: null });
          yield* opened.write('after exit');
          assert.deepEqual(yield* Stream.runCollect(opened.lines), []);
        }),
      ),
    );
  }));

test('a missing executable fails with AcpSpawnFailed carrying ENOENT', async () => {
  const exit = await Effect.runPromiseExit(
    Effect.scoped(
      openAcpProcess({
        environment: process.env,
        launch: { command: '/nonexistent/isagi-test-agy', args: ['acp'] },
      }),
    ),
  );
  assert.ok(Exit.isFailure(exit));
  const reason = exit.cause.reasons[0];
  const error = reason?._tag === 'Fail' ? reason.error : null;
  assert.ok(error instanceof AcpSpawnFailed);
  assert.equal(error.systemErrorCode, 'ENOENT');
});
