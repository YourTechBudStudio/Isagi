import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Deferred, Effect, Exit, Fiber, Queue, Scope, Stream } from 'effect';
import type * as nodePty from 'node-pty';

import { testTerminalQueries } from '../testing.js';
import type { LaunchBackendSessionInput, PtyOutputMessage, PtyProcessEvent } from '../types.js';
import { NodePtyBackend, nodePtyLaunchCommand, spawnNodePty } from './node-pty.js';

test('node-pty backend preserves structured command arguments', () => {
  assert.deepEqual(nodePtyLaunchCommand('pi', ['-e', '/tmp/ext.ts', '--session', 'abc$(nope)']), {
    command: 'pi',
    args: ['-e', '/tmp/ext.ts', '--session', 'abc$(nope)'],
  });
});

test('node-pty backend launch boundary passes structured args to spawn', () => {
  const calls: Array<{
    readonly command: string;
    readonly args: readonly string[];
    readonly options: nodePty.IPtyForkOptions;
  }> = [];
  const fakePty = {
    pid: 123,
    process: 'pi',
    handleFlowControl: false,
    onData: () => ({ dispose: () => {} }),
    onExit: () => ({ dispose: () => {} }),
    write: () => {},
    resize: () => {},
    clear: () => {},
    pause: () => {},
    resume: () => {},
    kill: () => {},
  } as unknown as nodePty.IPty;

  const spawned = spawnNodePty(
    {
      ptyProcessId: 1,
      command: 'pi',
      args: ['-e', '/tmp/ext.ts', '--session', 'abc$(nope)'],
      cwd: '/repo/isagi',
      env: { PATH: '/bin' },
      cols: 80,
      rows: 24,
      logPath: null,
      terminalQueries: testTerminalQueries(),
      programStatus: null,
    },
    ((command, args, options) => {
      calls.push({ command, args: Array.isArray(args) ? args : [args], options });
      return fakePty;
    }) as typeof nodePty.spawn,
  );

  assert.equal(spawned, fakePty);
  assert.deepEqual(calls, [
    {
      command: 'pi',
      args: ['-e', '/tmp/ext.ts', '--session', 'abc$(nope)'],
      options: {
        name: 'xterm-256color',
        cols: 80,
        rows: 24,
        cwd: '/repo/isagi',
        env: { PATH: '/bin' },
      },
    },
  ]);
});

// Absence and signalling are different facts. A caller that binds a stop cause
// to termination may only do so on an affirmative kill, so the adapter must never
// report success for a ref it never had a live handle for.

test('node-pty terminate reports absence rather than a kill it did not perform', async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const backend = yield* NodePtyBackend;
      assert.ok(backend.terminate);
      return yield* backend.terminate({
        ref: { schemaVersion: 1, backend: 'node_pty', ptyProcessId: 4_242, pid: null },
        gracefulTimeoutMs: 10,
      });
    }).pipe(Effect.provide(NodePtyBackend.layer)),
  );

  assert.deepEqual(result, { terminated: false });
});

test('node-pty kill reports absence rather than a kill it did not perform', async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const backend = yield* NodePtyBackend;
      return yield* backend.kill({
        schemaVersion: 1,
        backend: 'node_pty',
        ptyProcessId: 4_243,
        pid: null,
      });
    }).pipe(Effect.provide(NodePtyBackend.layer)),
  );

  assert.deepEqual(result, { terminated: false });
});

test('node-pty terminate affirms a kill when it signalled a live handle', async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const backend = yield* NodePtyBackend;
      assert.ok(backend.terminate);
      const { ref } = yield* backend.launch({
        ptyProcessId: 4_244,
        command: '/bin/sh',
        args: ['-c', 'sleep 30'],
        cwd: process.cwd(),
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
        cols: 80,
        rows: 24,
        logPath: null,
        terminalQueries: testTerminalQueries(),
        programStatus: null,
      });
      const terminated = yield* backend.terminate({ ref, gracefulTimeoutMs: 20 });
      // The handle is gone afterwards, so a second attempt is honest absence.
      const again = yield* backend.terminate({ ref, gracefulTimeoutMs: 20 });
      return { terminated, again, inspection: yield* backend.inspect(ref) };
    }).pipe(Effect.provide(NodePtyBackend.layer)),
  );

  assert.deepEqual(result.terminated, { terminated: true });
  assert.deepEqual(result.again, { terminated: false });
  assert.deepEqual(result.inspection, { status: 'missing' });
});

test('node-pty terminate ends its grace as soon as the process tree honours SIGTERM', async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const backend = yield* NodePtyBackend;
      assert.ok(backend.terminate);
      const { ref } = yield* backend.launch({
        ptyProcessId: 4_247,
        command: '/bin/sh',
        args: ['-c', 'sleep 30 & wait'],
        cwd: process.cwd(),
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
        cols: 80,
        rows: 24,
        logPath: null,
        terminalQueries: testTerminalQueries(),
        programStatus: null,
      });
      const startedAt = Date.now();
      const terminated = yield* backend.terminate({ ref, gracefulTimeoutMs: 10_000 });
      return { terminated, elapsedMs: Date.now() - startedAt };
    }).pipe(Effect.provide(NodePtyBackend.layer)),
  );

  assert.deepEqual(result.terminated, { terminated: true });
  // The ceiling was 10 s; a tree that stopped at once is released well before it.
  assert.ok(result.elapsedMs < 3_000, `terminate took ${result.elapsedMs} ms`);
});

test('node-pty terminate escalates immediately to SIGKILL when the escalate latch completes', async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const backend = yield* NodePtyBackend;
      const { ref } = yield* backend.launch({
        ptyProcessId: 4_248,
        command: '/bin/sh',
        args: ['-c', 'trap "" TERM; sleep 30'],
        cwd: process.cwd(),
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
        cols: 80,
        rows: 24,
        logPath: null,
        terminalQueries: testTerminalQueries(),
        programStatus: null,
      });
      const escalate = yield* Deferred.make<void>();
      const startedAt = Date.now();
      const fiber = yield* Effect.forkChild(
        backend.terminate({ ref, gracefulTimeoutMs: 30_000, escalate }),
      );
      yield* Effect.sleep('50 millis');
      yield* Deferred.succeed(escalate, undefined);
      const terminated = yield* Fiber.join(fiber);
      return { terminated, elapsedMs: Date.now() - startedAt };
    }).pipe(Effect.provide(NodePtyBackend.layer)),
  );

  assert.deepEqual(result.terminated, { terminated: true });
  assert.ok(result.elapsedMs < 2_000, `escalated terminate took ${result.elapsedMs} ms`);
});

// The adapter's callbacks only enqueue: every later fact about a launched process
// arrives on its `events` stream, and live output on the attachment's queue.

function shellLaunch(
  ptyProcessId: number,
  script: string,
  logPath: string | null = null,
): LaunchBackendSessionInput {
  return {
    ptyProcessId,
    command: '/bin/sh',
    args: ['-c', script],
    cwd: process.cwd(),
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
    cols: 80,
    rows: 24,
    logPath,
    terminalQueries: testTerminalQueries(),
    programStatus: null,
  };
}

const collectEvents = (events: Stream.Stream<PtyProcessEvent>) =>
  Stream.runCollect(events).pipe(Effect.timeout('10 seconds'));

test('a node-pty process that exits reports Exited on its events stream, which then ends', async () => {
  const events = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const backend = yield* NodePtyBackend;
        const launched = yield* backend.launch(shellLaunch(4_245, 'exit 3'));
        return yield* collectEvents(launched.events);
      }).pipe(Effect.provide(NodePtyBackend.layer)),
    ),
  );

  assert.deepEqual(events.at(-1), { _tag: 'Exited', exitCode: 3, signal: null });
  assert.equal(events.filter((event) => event._tag === 'Exited').length, 1);
});

test('a killed node-pty process ends its events stream without an Exited', async () => {
  const events = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const backend = yield* NodePtyBackend;
        const launched = yield* backend.launch(shellLaunch(4_246, 'sleep 30'));
        assert.deepEqual(yield* backend.kill(launched.ref), { terminated: true });
        return yield* collectEvents(launched.events);
      }).pipe(Effect.provide(NodePtyBackend.layer)),
    ),
  );

  // The kill owns this incarnation's terminal fact; the stream still ends so its supervisor can finish.
  assert.deepEqual(
    events.filter((event) => event._tag === 'Exited'),
    [],
  );
});

test('a node-pty attachment replays nothing twice, receives live output and exit, and detaches with its scope', async () => {
  const root = mkdtempSync(join(tmpdir(), 'isagi-node-pty-attach-'));
  const logPath = join(root, 'process.ptylog');
  try {
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const backend = yield* NodePtyBackend;
          const launched = yield* backend.launch(
            shellLaunch(
              4_247,
              'printf before; read line; printf "after:%s" "$line"; exit 0',
              logPath,
            ),
          );
          // Wait until the pre-attach output is in the log.
          yield* Effect.sleep('20 millis').pipe(
            Effect.repeat({
              until: () => existsSync(logPath) && readFileSync(logPath, 'utf8').includes('before'),
            }),
            Effect.timeout('10 seconds'),
          );
          const output = yield* Queue.unbounded<PtyOutputMessage>();
          const scope = yield* Scope.make();
          const attachment = yield* backend
            .attach({ ref: launched.ref, cols: 80, rows: 24, output })
            .pipe(Scope.provide(scope));
          const replayBytes = attachment.replayBytes;
          yield* attachment.write('x\n');
          const messages = yield* Stream.fromQueue(output).pipe(
            Stream.takeUntil((message) => message.type === 'exit'),
            Stream.runCollect,
            Effect.timeout('10 seconds'),
          );
          yield* Scope.close(scope, Exit.void);
          // Detached: the queue gets nothing more, even from a later write attempt's echo.
          const afterDetach = yield* Queue.size(output);
          return { replayBytes, messages, afterDetach };
        }).pipe(Effect.provide(NodePtyBackend.layer)),
      ),
    );

    assert.equal(result.replayBytes, Buffer.byteLength('before'));
    const live = result.messages
      .flatMap((message) => (message.type === 'output' ? [message.data] : []))
      .join('');
    assert.doesNotMatch(live, /before/);
    assert.match(live, /after:x/);
    assert.deepEqual(result.messages.at(-1), { type: 'exit', exitCode: 0, signal: null });
    assert.equal(result.afterDetach, 0);
    assert.equal(statSync(logPath).size >= Buffer.byteLength('beforeafter:x'), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
