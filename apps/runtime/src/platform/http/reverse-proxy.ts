/**
 * One hijacked exchange forwarded to a local backend (Code Server, Chromium's debug port), as plain HTTP or as an
 * upgrade. The caller has already admitted the request, chosen the path and built the upstream headers; this module
 * owns only the lifecycle of the two connections.
 */

import http from 'node:http';
import type { Socket } from 'node:net';

import { Effect } from 'effect';
import type { FastifyReply, FastifyRequest } from 'fastify';

/**
 * How a forward ended. `unreachable` means the upstream connection failed before anything was written to the client,
 * so the client is still owed an answer; every other ending (a normal finish, a disconnect on either side,
 * interruption) has already released what it had to.
 */
export type ForwardEnding =
  | { readonly _tag: 'finished' }
  | { readonly _tag: 'unreachable'; readonly cause: unknown };

const finished: ForwardEnding = { _tag: 'finished' };

interface Forward {
  readonly request: FastifyRequest;
  readonly reply: FastifyReply;
  /** The upstream path and query. */
  readonly path: string;
  readonly upstream:
    | { readonly socketPath: string }
    | { readonly host: string; readonly port: number };
  /** The upstream request's raw headers, already stripped of what the backend must not see. */
  readonly headers: readonly string[];
}

/**
 * Connection-level headers that describe one leg, not the message. Node frames each leg itself.
 */
const hopByHopHeaders = new Set(['connection', 'keep-alive', 'transfer-encoding']);

function endToEndHeaders(rawHeaders: readonly string[]): string[] {
  const kept: string[] = [];
  for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
    const name = rawHeaders[index]!;
    if (!hopByHopHeaders.has(name.toLowerCase())) kept.push(name, rawHeaders[index + 1]!);
  }
  return kept;
}

/**
 * A plain HTTP forward over the shared keep-alive agent.
 *
 * Lifecycle rule: the client-side listener (`reply.raw` `close`) is attached before the upstream request exists, and
 * every event that can end the forward calls the one idempotent `end`, as does interruption through the callback's
 * finalizer. A `close` after `reply.raw` finished normally releases nothing, so the client's keep-alive connection and
 * the agent's upstream socket stay usable. Any other ending destroys the upstream request and, unless the client is
 * still owed an answer, `reply.raw`.
 */
export function forwardHttp(
  input: Forward & {
    readonly agent: http.Agent;
    /** Rewrites the upstream's end-to-end response headers before the client sees them. */
    readonly responseHeaders?: (rawHeaders: readonly string[]) => string[];
  },
): Effect.Effect<ForwardEnding> {
  return Effect.callback<ForwardEnding>((resume) => {
    const { request, reply } = input;
    const response = reply.raw;
    let ended = false;
    let upstream: http.ClientRequest | undefined;

    const end = (ending: ForwardEnding | 'aborted') => {
      if (ended) return;
      ended = true;
      response.removeListener('close', onClientClose);
      if (ending !== finished) {
        upstream?.destroy();
        if (ending === 'aborted') response.destroy();
      }
      resume(Effect.succeed(ending === 'aborted' ? finished : ending));
    };
    const onClientClose = () => end(response.writableFinished ? finished : 'aborted');
    response.on('close', onClientClose);
    // The client may have gone while the caller was still preparing the forward, and `close` does not repeat.
    if (response.destroyed) {
      end('aborted');
      return;
    }

    try {
      upstream = http.request({
        ...input.upstream,
        method: request.raw.method,
        path: input.path,
        headers: endToEndHeaders(input.headers),
        agent: input.agent,
      });
    } catch (cause) {
      end({ _tag: 'unreachable', cause });
      return;
    }
    upstream.on('error', (cause) =>
      end(response.headersSent ? 'aborted' : { _tag: 'unreachable', cause }),
    );
    upstream.on('response', (upstreamResponse) => {
      // An upstream that dies mid-body leaves the client with a truncated response it cannot tell from a whole one,
      // so the forward ends as aborted and the client connection goes with it.
      upstreamResponse.on('close', () => {
        if (!upstreamResponse.complete) end('aborted');
      });
      response.writeHead(
        upstreamResponse.statusCode ?? 502,
        upstreamResponse.statusMessage,
        input.responseHeaders?.(endToEndHeaders(upstreamResponse.rawHeaders)) ??
          endToEndHeaders(upstreamResponse.rawHeaders),
      );
      upstreamResponse.pipe(response);
    });
    request.raw.pipe(upstream);

    return Effect.sync(() => end('aborted'));
  });
}

/**
 * An upgrade forwarded on a fresh connection (`agent: false`), with the request line verbatim and the headers as
 * the caller presents them; after the upstream's `101`, the two sockets are piped together.
 *
 * Lifecycle rule: the client socket's `close` and `error` listeners are attached before the upstream request exists,
 * and cover the pending, refused and established phases alike. Until a `101`, the client's `end` counts too: the HTTP
 * server allows half-open sockets, and nothing else ends a detached upgrade socket whose peer went away. After a
 * `101`, the pipe carries a half-close upstream like any other byte, and its close ends the exchange. Every
 * ending destroys everything still open, because neither socket is reusable once the exchange is over, except
 * `unreachable`, which leaves the client socket for the caller's answer.
 *
 * The listeners stay attached after the ending (`end` ignores repeats): the HTTP server stops handling `error` on a
 * socket it handed to an `upgrade` listener, so a late reset with no listener would crash the process.
 *
 * `@fastify/websocket` also stashes the client's `head` buffer (bytes read past the request headers) under a private
 * symbol. It is ignored: an RFC 6455 client waits for the `101` before sending, so the buffer is empty.
 */
export function forwardUpgrade(input: Forward): Effect.Effect<ForwardEnding> {
  return Effect.callback<ForwardEnding>((resume) => {
    const { request, reply } = input;
    const client: Socket = request.raw.socket;
    let ended = false;
    let written = false;
    let upstream: http.ClientRequest | undefined;
    let upstreamSocket: Socket | undefined;

    const end = (ending: ForwardEnding) => {
      if (ended) return;
      ended = true;
      upstream?.destroy();
      upstreamSocket?.destroy();
      if (ending._tag !== 'unreachable') client.destroy();
      resume(Effect.succeed(ending));
    };
    const onClientGone = () => end(finished);
    client.on('close', onClientGone);
    client.on('error', onClientGone);
    client.on('end', onClientGone);
    // The client may have gone while the caller was still preparing the forward, and none of these events repeat.
    if (client.destroyed || client.readableEnded) {
      end(finished);
      return;
    }

    try {
      upstream = http.request({
        ...input.upstream,
        method: request.raw.method,
        path: input.path,
        headers: [...input.headers],
        agent: false,
      });
    } catch (cause) {
      end({ _tag: 'unreachable', cause });
      return;
    }
    upstream.on('error', (cause) => end(written ? finished : { _tag: 'unreachable', cause }));
    upstream.on('upgrade', (upstreamResponse, socket, upstreamHead) => {
      upstreamSocket = socket;
      if (ended) {
        socket.destroy();
        return;
      }
      written = true;
      client.removeListener('end', onClientGone);
      let head = `HTTP/1.1 101 Switching Protocols\r\n`;
      const raw = upstreamResponse.rawHeaders;
      for (let index = 0; index + 1 < raw.length; index += 2)
        head += `${raw[index]}: ${raw[index + 1]}\r\n`;
      client.write(`${head}\r\n`);
      if (upstreamHead.length > 0) client.write(upstreamHead);
      for (const side of [client, socket]) {
        side.setNoDelay(true);
        side.setTimeout(0);
      }
      socket.on('close', () => end(finished));
      socket.on('error', () => end(finished));
      socket.pipe(client);
      client.pipe(socket);
    });
    upstream.on('response', (upstreamResponse) => {
      // The upstream declined the upgrade: its answer passes through, and the client socket closes once it is sent.
      written = true;
      upstreamResponse.on('close', () => {
        if (!upstreamResponse.complete) end(finished);
      });
      reply.raw.on('finish', () => end(finished));
      reply.raw.writeHead(
        upstreamResponse.statusCode ?? 502,
        upstreamResponse.statusMessage,
        upstreamResponse.rawHeaders,
      );
      upstreamResponse.pipe(reply.raw);
    });
    upstream.end();

    return Effect.sync(() => end(finished));
  });
}
