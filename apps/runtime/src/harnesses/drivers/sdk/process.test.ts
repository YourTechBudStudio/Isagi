import assert from 'node:assert/strict';
import process from 'node:process';
import test from 'node:test';

import { Deferred, Effect, Exit, Scope } from 'effect';

import { openDetachedProcess } from './process.js';

function readAllStdout(stdout: NodeJS.ReadableStream): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stdout.on('data', (chunk: Buffer | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'));
    });
    stdout.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    stdout.on('error', reject);
  });
}

test('openDetachedProcess pipes stdin/stdout and exits cleanly on stdin EOF', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const proc = yield* openDetachedProcess({
          command: process.execPath,
          args: [
            '-e',
            'let s=""; process.stdin.on("data", c => s += c); process.stdin.on("end", () => { process.stdout.write("echo:" + s); });',
          ],
          environment: process.env,
          exitWaitMs: 1_000,
        });
        const stdoutPromise = readAllStdout(proc.stdout);
        yield* proc.writeStdin('hello');
        yield* proc.endStdin;
        const exit = yield* Deferred.await(proc.exit);
        assert.equal(exit.code, 0);
        assert.equal(exit.signal, null);
        assert.equal(proc.isExited(), true);
        assert.equal(yield* Effect.promise(() => stdoutPromise), 'echo:hello');
      }),
    ),
  );
});

test('openDetachedProcess terminates a non-exiting child with SIGTERM on scope close', async () => {
  const scope = Effect.runSync(Scope.make());
  const proc = await Effect.runPromise(
    openDetachedProcess({
      command: process.execPath,
      args: ['-e', 'process.stdin.resume(); setInterval(() => {}, 10_000);'],
      environment: process.env,
      exitWaitMs: 100,
    }).pipe(Scope.provide(scope)),
  );
  assert.equal(proc.isExited(), false);

  await Effect.runPromise(Scope.close(scope, Exit.void));
  const exit = await Effect.runPromise(Deferred.await(proc.exit));
  assert.equal(proc.isExited(), true);
  assert.equal(exit.signal, 'SIGTERM');
});

test('openDetachedProcess caps stderrTail at 8 KiB', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const proc = yield* openDetachedProcess({
          command: process.execPath,
          args: [
            '-e',
            'process.stderr.write("A".repeat(12_000) + "TAIL_MARKER"); process.exit(0);',
          ],
          environment: process.env,
        });
        const exit = yield* Deferred.await(proc.exit);
        assert.equal(exit.code, 0);
        const tail = proc.stderrTail();
        assert.ok(Buffer.byteLength(tail, 'utf8') <= 8 * 1024);
        assert.ok(tail.endsWith('TAIL_MARKER'));
      }),
    ),
  );
});

test('openDetachedProcess maps spawn failure to HarnessAdapterError', async () => {
  const result = await Effect.runPromise(
    Effect.scoped(
      openDetachedProcess({
        command: '/nonexistent/isagi-missing-binary-for-test',
        args: [],
        environment: process.env,
        spawnErrorFaultReason: 'OpenCodeStartup',
      }),
    ).pipe(Effect.result),
  );
  assert.equal(result._tag, 'Failure');
  assert.equal(result.failure.code, 'unsupported_harness');
  assert.match(result.failure.message, /OpenCodeStartup/);
});
