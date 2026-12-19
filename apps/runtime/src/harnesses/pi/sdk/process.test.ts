import assert from 'node:assert/strict';
import process from 'node:process';
import test from 'node:test';

import { ToolFault } from '@yourtechbudstudio/fluidcast-harness';
import { Effect, Stream } from 'effect';

import { createLfLineSplitter, openPiRpcProcess } from './process.js';
import { createPiRpcClient } from './rpc.js';

test('createLfLineSplitter preserves U+2028 and U+2029 intact and strips only a single trailing CR', () => {
  const splitter = createLfLineSplitter();
  const payload = JSON.stringify({ text: 'line1\u2028line2\u2029line3' });
  const lines = splitter.push(`${payload}\r\nsecond\nthird\r\r\n`);
  assert.deepEqual(lines, [payload, 'second', 'third\r']);
  assert.deepEqual(JSON.parse(lines[0]!), { text: 'line1\u2028line2\u2029line3' });
});

test('createLfLineSplitter handles multi-byte UTF-8 split across chunk boundaries and flush', () => {
  const splitter = createLfLineSplitter();
  const raw = Buffer.from('{"emoji":"🚀\u2028ok"}\n{"tail":true}', 'utf8');
  // Split right inside the 4-byte emoji sequence
  const cut = raw.indexOf(0xf0) + 2;
  const part1 = splitter.push(raw.subarray(0, cut));
  assert.deepEqual(part1, []);
  const part2 = splitter.push(raw.subarray(cut));
  assert.deepEqual(part2, ['{"emoji":"🚀\u2028ok"}']);
  assert.deepEqual(splitter.flush(), ['{"tail":true}']);
});

test('createLfLineSplitter throws ToolFault(PiFrameTooLarge) when frame exceeds maxBytes', () => {
  const splitter = createLfLineSplitter(16);
  assert.throws(
    () => splitter.push('0123456789abcdefX\n'),
    (error: unknown) => error instanceof ToolFault && error.reason === 'PiFrameTooLarge',
  );
});

test('createPiRpcClient correlates requests, streams events, times out, and fails pending on process exit', async () => {
  const { mkdtempSync, rmSync, writeFileSync, chmodSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');

  const dir = mkdtempSync(join(tmpdir(), 'isagi-pi-rpc-proc-'));
  const fakePi = join(dir, 'fake-pi');
  writeFileSync(
    fakePi,
    `#!${process.execPath}
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.type === 'get_state') {
      process.stdout.write(JSON.stringify({ type: 'agent_start', note: 'x\\u2028y' }) + '\\n');
      process.stdout.write(JSON.stringify({ id: msg.id, type: 'response', command: 'get_state', success: true, data: { sessionId: 's1' } }) + '\\n');
    } else if (msg.type === 'bad_cmd') {
      process.stdout.write(JSON.stringify({ id: msg.id, type: 'response', command: 'bad_cmd', success: false, error: 'nope' }) + '\\n');
    } else if (msg.type === 'slow_cmd') {
      setTimeout(() => {
        process.stdout.write(JSON.stringify({ id: msg.id, type: 'response', command: 'slow_cmd', success: true, data: { late: true } }) + '\\n');
      }, 120);
    } else if (msg.type === 'hang_then_exit') {
      setTimeout(() => process.exit(0), 30);
    }
  }
});
`,
    'utf8',
  );
  chmodSync(fakePi, 0o755);

  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const proc = yield* openPiRpcProcess({
            executable: fakePi,
            cwd: dir,
            environment: process.env,
            exitWaitMs: 500,
          });
          const client = yield* createPiRpcClient(proc, { defaultTimeoutMs: 2_000 });

          const state = yield* client.request<{ readonly sessionId: string }>('get_state');
          assert.equal(state.sessionId, 's1');

          const firstEvent = yield* client.events.pipe(Stream.take(1), Stream.runCollect);
          assert.equal(firstEvent.length, 1);
          assert.equal(firstEvent[0]?.type, 'agent_start');
          assert.equal(firstEvent[0]?.note, 'x\u2028y');

          const badError = yield* Effect.flip(client.request('bad_cmd'));
          assert.ok(badError instanceof ToolFault);
          assert.ok(badError.reason.includes('nope'));

          // Timeout followed by late response ignored cleanly
          const timeoutError = yield* Effect.flip(client.request('slow_cmd', undefined, 40));
          assert.ok(timeoutError instanceof ToolFault);
          assert.equal(timeoutError.reason, 'PiRpcTimeout(slow_cmd)');
          yield* Effect.sleep('140 millis');
          const afterLate = yield* client.request<{ readonly sessionId: string }>('get_state');
          assert.equal(afterLate.sessionId, 's1');

          const exitError = yield* Effect.flip(client.request('hang_then_exit'));
          assert.ok(exitError instanceof ToolFault);
          assert.equal(exitError.reason, 'PiExited');
        }),
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PiFrameTooLarge fails pending RPC requests', async () => {
  const { mkdtempSync, rmSync, writeFileSync, chmodSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');

  const dir = mkdtempSync(join(tmpdir(), 'isagi-pi-rpc-oversize-'));
  const fakePi = join(dir, 'fake-pi-big');
  writeFileSync(
    fakePi,
    `#!${process.execPath}
process.stdin.on('data', () => {
  process.stdout.write(JSON.stringify({ huge: 'x'.repeat(200) }) + '\\n');
});
`,
    'utf8',
  );
  chmodSync(fakePi, 0o755);

  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const proc = yield* openPiRpcProcess({
            executable: fakePi,
            cwd: dir,
            environment: process.env,
            exitWaitMs: 500,
            maxFrameBytes: 64,
          });
          const client = yield* createPiRpcClient(proc, { defaultTimeoutMs: 2_000 });
          const err = yield* Effect.flip(client.request('get_state'));
          assert.ok(err instanceof ToolFault);
          assert.equal(err.reason, 'PiFrameTooLarge');
        }),
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
