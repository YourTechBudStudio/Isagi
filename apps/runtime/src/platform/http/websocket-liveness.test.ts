import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { connect, type Socket } from 'node:net';
import { describe, test } from 'node:test';

import websocket from '@fastify/websocket';
import { Effect, Fiber } from 'effect';
import { TestClock } from 'effect/testing';
import Fastify from 'fastify';

import {
  LivenessTimingsRef,
  superviseLiveness,
  type LivenessTimings,
} from './websocket-liveness.js';
import { acquireBinaryWsConnection, acquireWsConnection } from './websocket.js';

class FakeClient extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  pings = 0;
  answers = true;
  terminated = false;
  ping() {
    this.pings++;
    if (this.answers) this.emit('pong');
  }
  terminate() {
    this.terminated = true;
    this.readyState = 3;
  }
}

/** Runs `body` against a supervised client on the test clock, with the production timings. */
const supervised = (
  body: (client: FakeClient, pass: (seconds: number) => Effect.Effect<void>) => Effect.Effect<void>,
  largeMessages = false,
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = new FakeClient();
        yield* superviseLiveness(client, { onDead: () => {}, largeMessages });
        yield* Effect.yieldNow;
        // One check at a time, as a real clock gives the client a chance to be heard between them.
        yield* body(client, (seconds) =>
          Effect.forEach(Array.from({ length: seconds / 5 }), () => TestClock.adjust('5 seconds'), {
            discard: true,
          }),
        );
      }),
    ).pipe(Effect.provide(TestClock.layer())),
  );

describe('the liveness rule', () => {
  test('keeps a client that answers', () =>
    supervised((client, pass) =>
      Effect.gen(function* () {
        yield* pass(300);
        assert.equal(client.terminated, false);
        assert.ok(client.pings >= 60);
      }),
    ));

  test('releases a silent client within 20 seconds', () =>
    supervised((client, pass) =>
      Effect.gen(function* () {
        yield* pass(60);
        client.answers = false;
        yield* pass(10);
        assert.equal(client.terminated, false);
        yield* pass(10);
        assert.equal(client.terminated, true);
      }),
    ));

  test('counts any message, and a shrinking queue, as life; a growing queue is not', () =>
    supervised((client, pass) =>
      Effect.gen(function* () {
        client.answers = false;
        for (let round = 0; round < 6; round++) {
          yield* pass(10);
          client.emit('message');
        }
        client.bufferedAmount = 1_000_000;
        for (let round = 0; round < 6; round++) {
          yield* pass(10);
          client.bufferedAmount -= 1_000;
        }
        yield* pass(5);
        assert.equal(client.terminated, false);
        client.bufferedAmount += 5_000;
        yield* pass(15);
        assert.equal(client.terminated, true);
      }),
    ));

  test('allows longer for a large message in flight, but not for ever', () =>
    supervised(
      (client, pass) =>
        Effect.gen(function* () {
          client.answers = false;
          client.bufferedAmount = 5_000_000;
          yield* pass(50);
          assert.equal(client.terminated, false);
          yield* pass(20);
          assert.equal(client.terminated, true);
        }),
      true,
    ));

  test('allows longer until the client is heard again after a large message has left', () =>
    supervised(
      (client, pass) =>
        Effect.gen(function* () {
          client.answers = false;
          client.bufferedAmount = 5_000_000;
          yield* pass(5);
          client.bufferedAmount = 0;
          yield* pass(50);
          assert.equal(client.terminated, false);
          client.emit('message');
          yield* pass(20);
          assert.equal(client.terminated, true);
        }),
      true,
    ));
});

describe('liveness on a real socket', () => {
  type RouteSocket = Parameters<typeof acquireWsConnection>[0] &
    Parameters<typeof acquireBinaryWsConnection>[0];
  const quick: LivenessTimings = { interval: 100, missedChecks: 3, missedChecksWhileSending: 100 };

  /** A raw client, so the test decides when bytes are read and whether pings are answered. */
  async function rawClient(port: number): Promise<Socket> {
    const socket = connect(port, '127.0.0.1');
    await once(socket, 'connect');
    socket.write(
      'GET /socket HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n' +
        'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
    );
    await once(socket, 'data');
    return socket;
  }

  async function withRoute(
    run: (socket: RouteSocket) => Effect.Effect<void>,
    body: (port: number, ended: () => boolean) => Promise<void>,
  ) {
    const fastify = Fastify({ logger: false });
    await fastify.register(websocket, { options: { perMessageDeflate: false } });
    const fibers: Fiber.Fiber<void>[] = [];
    let ended = false;
    fastify.get('/socket', { websocket: true }, (socket) => {
      fibers.push(
        Effect.runFork(
          run(socket).pipe(
            Effect.ensuring(Effect.sync(() => (ended = true))),
            Effect.provideService(LivenessTimingsRef, quick),
          ),
        ),
      );
    });
    await fastify.listen({ host: '127.0.0.1', port: 0 });
    const address = fastify.server.address() as { readonly port: number };
    try {
      await body(address.port, () => ended);
    } finally {
      await Promise.all(fibers.map((fiber) => Effect.runPromise(Fiber.interrupt(fiber))));
      await fastify.close();
    }
  }

  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  test('a vanished client ends its connection; a browser-like client keeps it', async () => {
    const hold = (socket: RouteSocket) =>
      Effect.scoped(Effect.flatMap(acquireWsConnection(socket), (ws) => ws.closed));
    await withRoute(hold, async (port, ended) => {
      const silent = await rawClient(port);
      await wait(700);
      assert.equal(ended(), true);
      silent.destroy();
    });
    await withRoute(hold, async (port, ended) => {
      const client = new WebSocket(`ws://127.0.0.1:${port}/socket`);
      await new Promise((resolve) => client.addEventListener('open', resolve));
      await wait(900);
      assert.equal(ended(), false);
      client.close();
    });
  });

  test('a slow client receiving one very large frame is kept', async () => {
    const frame = new Uint8Array(24 * 1024 * 1024);
    await withRoute(
      (socket) =>
        Effect.scoped(
          Effect.gen(function* () {
            const ws = yield* acquireBinaryWsConnection(socket);
            yield* ws.sendBinary(frame, { compress: false });
            yield* ws.closed;
          }),
        ),
      async (port, ended) => {
        const client = await rawClient(port);
        let received = 0;
        client.pause();
        client.on('data', (chunk) => {
          received += chunk.length;
        });
        // Nearly a second and a half in small sips: far past three checks of 100 ms.
        for (let sip = 0; sip < 12; sip++) {
          client.resume();
          await wait(1);
          client.pause();
          await wait(120);
        }
        assert.equal(ended(), false, `dropped after ${received} bytes`);
        assert.ok(
          received < frame.length,
          'the frame must still be in flight for this to mean anything',
        );
        client.destroy();
      },
    );
  });
});
