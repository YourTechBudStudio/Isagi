/** The ACP JSON-RPC client over a scripted in-memory peer. */
import assert from 'node:assert/strict';
import test from 'node:test';

import { Deferred, Effect, Exit, Fiber, type Scope } from 'effect';

import { makeFiberProbe, makeLogCapture } from '../../../../test/test-support.js';
import {
  AcpRpcClosed,
  AcpRpcFailure,
  classifyAcpMessage,
  makeAcpRpc,
  type AcpNotification,
  type AcpRpcHandlers,
  type AcpServerReply,
} from './acp-rpc.js';
import { makeFakeAcpPeer } from './acp-testing.js';

const noHandlers: AcpRpcHandlers = {
  onNotification: () => Effect.void,
  onServerRequest: () => Effect.succeed({ result: null }),
};

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
  Effect.runPromise(Effect.scoped(effect));

const failureOf = <E>(exit: Exit.Exit<unknown, E>): E => {
  assert.ok(Exit.isFailure(exit), 'expected a failure');
  const reason = exit.cause.reasons[0];
  assert.equal(reason?._tag, 'Fail');
  return (reason as { readonly error: E }).error;
};

test('requests correlate by ID when answers arrive out of order, and every message carries jsonrpc 2.0', () =>
  run(
    Effect.gen(function* () {
      const peer = yield* makeFakeAcpPeer;
      const rpc = yield* makeAcpRpc(peer.transport, noHandlers);
      const first = yield* Effect.forkChild(rpc.request('first', { n: 1 }));
      const second = yield* Effect.forkChild(rpc.request('second', { n: 2 }));
      yield* Effect.yieldNow;
      const [a, b] = peer.requests();
      assert.deepEqual([a?.method, b?.method], ['first', 'second']);
      yield* peer.reply(b!.id, 'two');
      yield* peer.reply(a!.id, 'one');
      assert.equal(yield* Fiber.join(first), 'one');
      assert.equal(yield* Fiber.join(second), 'two');
      assert.ok(peer.written.every((message) => message.jsonrpc === '2.0'));
    }),
  ));

test('an error response fails with AcpRpcFailure keeping code, message, method and data', () =>
  run(
    Effect.gen(function* () {
      const peer = yield* makeFakeAcpPeer;
      peer.on('session/load', (request) =>
        peer.fail(request.id, -32002, 'Session not found: x', { detail: 1 }),
      );
      const rpc = yield* makeAcpRpc(peer.transport, noHandlers);
      const error = failureOf(yield* Effect.exit(rpc.request('session/load', {})));
      assert.ok(error instanceof AcpRpcFailure);
      assert.deepEqual(
        { method: error.method, code: error.code, message: error.message, data: error.data },
        {
          method: 'session/load',
          code: -32002,
          message: 'Session not found: x',
          data: { detail: 1 },
        },
      );
    }),
  ));

test('peer requests reach the handler and are answered with the same ID, numeric or string', () =>
  run(
    Effect.gen(function* () {
      const peer = yield* makeFakeAcpPeer;
      const seen: string[] = [];
      yield* makeAcpRpc(peer.transport, {
        ...noHandlers,
        onServerRequest: (request) =>
          Effect.sync(() => {
            seen.push(`${request.method}:${String(request.id)}`);
            return { result: { outcome: { outcome: 'cancelled' } } } satisfies AcpServerReply;
          }),
      });
      yield* peer.send({ id: 7, method: 'session/request_permission', params: {} });
      yield* peer.send({ id: 'ask-1', method: 'elicitation/create', params: {} });
      yield* Effect.sleep(20);
      assert.deepEqual(seen, ['session/request_permission:7', 'elicitation/create:ask-1']);
      const answers = peer.written.filter((message) => !('method' in message));
      assert.deepEqual(
        answers.map((message) => [message.id, message.jsonrpc]),
        [
          [7, '2.0'],
          ['ask-1', '2.0'],
        ],
      );
      assert.deepEqual(answers[0]?.result, { outcome: { outcome: 'cancelled' } });
    }),
  ));

test('a failing or dying peer-request handler is answered with -32603 instead of leaving the peer waiting', async () => {
  const logs = makeLogCapture();
  await run(
    Effect.gen(function* () {
      const peer = yield* makeFakeAcpPeer;
      yield* makeAcpRpc(peer.transport, {
        ...noHandlers,
        onServerRequest: () => Effect.die(new Error('handler bug')),
      });
      yield* peer.send({ id: 3, method: 'future/request', params: {} });
      yield* Effect.sleep(20);
      const answer = peer.written.find((message) => message.id === 3);
      assert.equal((answer?.error as { code?: number } | undefined)?.code, -32603);
    }).pipe(Effect.provide(logs.layer)),
  );
  assert.deepEqual(
    logs.lines.map((line) => [line.message, line.annotations.method]),
    [['Antigravity ACP peer request handler failed', 'future/request']],
  );
});

test('a slow peer-request answer does not stall responses or notifications behind it', () =>
  run(
    Effect.gen(function* () {
      const peer = yield* makeFakeAcpPeer;
      const release = yield* Deferred.make<void>();
      const notifications: AcpNotification[] = [];
      const rpc = yield* makeAcpRpc(peer.transport, {
        onNotification: (notification) => Effect.sync(() => notifications.push(notification)),
        onServerRequest: () => Deferred.await(release).pipe(Effect.as({ result: null })),
      });
      peer.on('session/prompt', (request) =>
        peer
          .send({ id: 99, method: 'session/request_permission', params: {} })
          .pipe(
            Effect.andThen(peer.send({ method: 'session/update', params: { n: 1 } })),
            Effect.andThen(peer.reply(request.id, { stopReason: 'end_turn' })),
          ),
      );
      assert.deepEqual(yield* rpc.request('session/prompt', {}), { stopReason: 'end_turn' });
      assert.equal(notifications.length, 1);
      assert.equal(
        peer.written.some((message) => message.id === 99),
        false,
      );
      yield* Deferred.succeed(release, undefined);
      yield* Effect.sleep(10);
      assert.ok(peer.written.some((message) => message.id === 99));
    }),
  ));

test('malformed lines are skipped and the reader keeps going; notifications arrive in order', () =>
  run(
    Effect.gen(function* () {
      const peer = yield* makeFakeAcpPeer;
      const notifications: string[] = [];
      const rpc = yield* makeAcpRpc(peer.transport, {
        ...noHandlers,
        onNotification: (notification) =>
          Effect.sync(() => notifications.push(notification.method)),
      });
      peer.on('ping', (request) =>
        Effect.gen(function* () {
          yield* peer.sendRaw('not json');
          yield* peer.sendRaw('[1,2]');
          yield* peer.sendRaw('{"jsonrpc":"2.0","id":{"bad":true},"result":1}');
          yield* peer.sendRaw('{"jsonrpc":"2.0","partial":');
          yield* peer.send({ method: 'a' });
          yield* peer.reply(12345, 'unknown id is ignored');
          yield* peer.send({ method: 'b' });
          yield* peer.reply(request.id, 'pong');
        }),
      );
      assert.equal(yield* rpc.request('ping', {}), 'pong');
      assert.deepEqual(notifications, ['a', 'b']);
    }),
  ));

test('closing the transport fails pending and later requests with AcpRpcClosed and completes closed', () =>
  run(
    Effect.gen(function* () {
      const peer = yield* makeFakeAcpPeer;
      const rpc = yield* makeAcpRpc(peer.transport, noHandlers);
      const pending = yield* Effect.forkChild(Effect.exit(rpc.request('session/prompt', {})));
      yield* Effect.yieldNow;
      yield* peer.close;
      yield* rpc.closed;
      const error = failureOf(yield* Fiber.join(pending));
      assert.ok(error instanceof AcpRpcClosed);
      assert.equal(error.method, 'session/prompt');
      const later = failureOf(yield* Effect.exit(rpc.request('initialize', {})));
      assert.ok(later instanceof AcpRpcClosed);
    }),
  ));

test('scope close stops the reader and peer-request fibers', async () => {
  const probe = makeFiberProbe();
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const peer = yield* makeFakeAcpPeer;
        yield* makeAcpRpc(peer.transport, {
          ...noHandlers,
          onServerRequest: () => Effect.never,
        });
        yield* peer.send({ id: 1, method: 'session/request_permission', params: {} });
        yield* Effect.sleep(10);
      }),
    ).pipe(Effect.provide(probe.layer)),
  );
  assert.equal(probe.counts.active, 0);
});

test('classify: requests, notifications and responses follow JSON-RPC rules', () => {
  assert.equal(classifyAcpMessage({ method: 'x', id: 1 })._tag, 'Request');
  assert.equal(classifyAcpMessage({ method: 'x', id: 's' })._tag, 'Request');
  assert.equal(classifyAcpMessage({ method: 'x' })._tag, 'Notification');
  assert.equal(classifyAcpMessage({ method: 'x', id: null })._tag, 'Notification');
  assert.equal(classifyAcpMessage({ method: 'x', id: {} })._tag, 'Invalid');
  assert.equal(classifyAcpMessage({ id: 1, result: null })._tag, 'Response');
  assert.equal(classifyAcpMessage({ result: 1 })._tag, 'Invalid');
});

test('begin completes once the request is written, with the wait for its answer; a closed client refuses', () =>
  run(
    Effect.gen(function* () {
      const peer = yield* makeFakeAcpPeer;
      const rpc = yield* makeAcpRpc(peer.transport, noHandlers);
      const first = yield* rpc.begin('first', {});
      const second = yield* rpc.begin('second', {});
      // Both are written, in order, before either is answered.
      assert.deepEqual(
        peer.requests().map((request) => request.method),
        ['first', 'second'],
      );
      const [a, b] = peer.requests();
      yield* peer.reply(b!.id, 'two');
      yield* peer.reply(a!.id, 'one');
      assert.equal(yield* second, 'two');
      assert.equal(yield* first, 'one');
      yield* peer.close;
      yield* rpc.closed;
      assert.ok(failureOf(yield* Effect.exit(rpc.begin('late', {}))) instanceof AcpRpcClosed);
    }),
  ));
