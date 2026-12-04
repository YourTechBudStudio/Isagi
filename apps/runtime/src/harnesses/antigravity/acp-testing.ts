/**
 * Test support: a scripted in-memory ACP peer behind an `AcpLineTransport`. Tests register per-method handlers that
 * answer our requests (and may emit notifications first, as agy does when replaying a load); every line we write is
 * kept for assertions.
 */
import { Cause, Effect, Queue, Stream } from 'effect';

import type { AcpLineTransport } from './acp-process.js';
import { parseAcpLine } from './acp-rpc.js';

export interface FakeAcpRequest {
  readonly id: number;
  readonly method: string;
  readonly params: Readonly<Record<string, unknown>>;
}

export type FakeAcpHandler = (request: FakeAcpRequest, peer: FakeAcpPeer) => Effect.Effect<void>;

export interface FakeAcpPeer {
  readonly transport: AcpLineTransport;
  /** Every message we wrote, decoded, in order. */
  readonly written: Readonly<Record<string, unknown>>[];
  /** Our requests so far, in order. */
  readonly requests: () => readonly FakeAcpRequest[];
  readonly on: (method: string, handler: FakeAcpHandler) => void;
  readonly send: (message: Readonly<Record<string, unknown>>) => Effect.Effect<void>;
  readonly sendRaw: (line: string) => Effect.Effect<void>;
  readonly reply: (id: number | string, result: unknown) => Effect.Effect<void>;
  readonly fail: (
    id: number | string,
    code: number,
    message: string,
    data?: unknown,
  ) => Effect.Effect<void>;
  readonly update: (
    sessionId: string,
    update: Readonly<Record<string, unknown>>,
  ) => Effect.Effect<void>;
  /** Ends stdout, as a process exit would. */
  readonly close: Effect.Effect<void>;
}

export const makeFakeAcpPeer = Effect.gen(function* () {
  const outgoing = yield* Queue.unbounded<string, Cause.Done>();
  const handlers = new Map<string, FakeAcpHandler>();
  const written: Readonly<Record<string, unknown>>[] = [];

  const sendRaw = (line: string) => Effect.asVoid(Queue.offer(outgoing, line));
  const send = (message: Readonly<Record<string, unknown>>) =>
    sendRaw(JSON.stringify({ jsonrpc: '2.0', ...message }));

  const peer: FakeAcpPeer = {
    transport: {
      lines: Stream.fromQueue(outgoing),
      write: (line) =>
        Effect.suspend(() => {
          const message = parseAcpLine(line);
          if (message === undefined) return Effect.void;
          written.push(message);
          const { id, method } = message;
          if (typeof method !== 'string' || typeof id !== 'number') return Effect.void;
          const handler = handlers.get(method);
          const params = (message.params ?? {}) as Record<string, unknown>;
          // Answer on a separate fiber, as a real peer answers asynchronously.
          return handler === undefined
            ? Effect.void
            : Effect.asVoid(Effect.forkDetach(handler({ id, method, params }, peer)));
        }),
    },
    written,
    requests: () =>
      written.flatMap((message) =>
        typeof message.id === 'number' && typeof message.method === 'string'
          ? [
              {
                id: message.id,
                method: message.method,
                params: (message.params ?? {}) as Record<string, unknown>,
              },
            ]
          : [],
      ),
    on: (method, handler) => {
      handlers.set(method, handler);
    },
    send,
    sendRaw,
    reply: (id, result) => send({ id, result }),
    fail: (id, code, message, data) =>
      send({ id, error: data === undefined ? { code, message } : { code, message, data } }),
    update: (sessionId, update) =>
      send({ method: 'session/update', params: { sessionId, update } }),
    close: Effect.asVoid(Queue.end(outgoing)),
  };
  return peer;
});
