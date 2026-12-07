/**
 * JSON-RPC 2.0 over an ACP line transport: our requests with numeric IDs, the peer's notifications, and the peer's
 * own requests (permission prompts, elicitations), each handed to the caller's handler and always answered. Unlike
 * Codex's app-server, `agy acp` speaks standard framing: `"jsonrpc": "2.0"` on every message. Policy (what to answer)
 * belongs to the caller; this module only guarantees nothing waits forever.
 */
import { Cause, Data, Deferred, Effect, Stream, type Scope } from 'effect';

import { describeOperationalCause } from '../../../platform/diagnostics/index.js';
import type { AcpLineTransport } from './acp-process.js';

/** The peer answered a request with an error. `message` is agy's own protocol text, or empty. */
export class AcpRpcFailure extends Data.TaggedError('AcpRpcFailure')<{
  readonly method: string;
  readonly code: number | undefined;
  readonly message: string;
  readonly data: unknown;
}> {}

/** The transport closed before the peer answered, or a request was made after it closed. */
export class AcpRpcClosed extends Data.TaggedError('AcpRpcClosed')<{ readonly method: string }> {}

export type AcpRpcError = AcpRpcFailure | AcpRpcClosed;

export type JsonRpcId = number | string;

export interface AcpNotification {
  readonly method: string;
  readonly params: unknown;
}

/** A request the peer sent us. `id` is echoed back as received, string or number. */
export interface AcpServerRequest {
  readonly id: JsonRpcId;
  readonly method: string;
  readonly params: unknown;
}

export type AcpServerReply =
  | { readonly result: unknown }
  | {
      readonly error: { readonly code: number; readonly message: string; readonly data?: unknown };
    };

export interface AcpRpcHandlers {
  /** Called on the reader, in arrival order, before any later message is handled. Keep it to routing. */
  readonly onNotification: (notification: AcpNotification) => Effect.Effect<void>;
  /**
   * Answers one peer request. It runs on its own fiber so a slow answer never stalls the reader; a handler that
   * fails or dies is answered with JSON-RPC `-32603`.
   */
  readonly onServerRequest: (request: AcpServerRequest) => Effect.Effect<AcpServerReply>;
}

export interface AcpRpc {
  readonly request: (method: string, params: unknown) => Effect.Effect<unknown, AcpRpcError>;
  /**
   * Writes a request and completes once it is written, with the wait for its answer. Lets a caller order several
   * requests' writes while their answers are still out; interrupting the wait drops only that request.
   */
  readonly begin: (
    method: string,
    params: unknown,
  ) => Effect.Effect<Effect.Effect<unknown, AcpRpcError>, AcpRpcClosed>;
  readonly notify: (method: string, params: unknown) => Effect.Effect<void>;
  /** Completes once the transport has closed and every pending request has failed with `AcpRpcClosed`. */
  readonly closed: Effect.Effect<void>;
}

/** JSON-RPC's internal error, for a peer request nobody could answer. */
export const internalErrorReply = (message: string): AcpServerReply => ({
  error: { code: -32603, message },
});

/** One decoded line: a message object, or `undefined` for anything that is not JSON object text. */
export function parseAcpLine(line: string): Readonly<Record<string, unknown>> | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** The message's kind, by JSON-RPC's rules: `method` with `id` is a request, `method` alone a notification. */
export function classifyAcpMessage(message: Readonly<Record<string, unknown>>):
  | { readonly _tag: 'Notification'; readonly notification: AcpNotification }
  | { readonly _tag: 'Request'; readonly request: AcpServerRequest }
  | {
      readonly _tag: 'Response';
      readonly id: JsonRpcId;
      readonly outcome:
        | { readonly _tag: 'Result'; readonly result: unknown }
        | {
            readonly _tag: 'Error';
            readonly code: number | undefined;
            readonly message: string;
            readonly data: unknown;
          };
    }
  | { readonly _tag: 'Invalid' } {
  const { method, id } = message;
  const validId = typeof id === 'number' || typeof id === 'string';
  if (typeof method === 'string') {
    if (id === undefined || id === null) {
      return { _tag: 'Notification', notification: { method, params: message.params } };
    }
    return validId
      ? { _tag: 'Request', request: { id, method, params: message.params } }
      : { _tag: 'Invalid' };
  }
  if (!validId) return { _tag: 'Invalid' };
  const error = message.error;
  if (typeof error === 'object' && error !== null) {
    const { code, message: text, data } = error as Record<string, unknown>;
    return {
      _tag: 'Response',
      id,
      outcome: {
        _tag: 'Error',
        code: typeof code === 'number' ? code : undefined,
        message: typeof text === 'string' ? text : '',
        data,
      },
    };
  }
  return { _tag: 'Response', id, outcome: { _tag: 'Result', result: message.result } };
}

/** A JSON-RPC client over `transport` for the scope: its reader and any peer-request fibers end with the scope. */
export const makeAcpRpc = (
  transport: AcpLineTransport,
  handlers: AcpRpcHandlers,
): Effect.Effect<AcpRpc, never, Scope.Scope> =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const pending = new Map<
      number,
      { method: string; reply: Deferred.Deferred<unknown, AcpRpcError> }
    >();
    const closed = yield* Deferred.make<void>();
    let isClosed = false;
    let nextId = 0;

    const send = (message: Record<string, unknown>) =>
      transport.write(JSON.stringify({ jsonrpc: '2.0', ...message }));

    const answer = (request: AcpServerRequest) =>
      handlers.onServerRequest(request).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning('Antigravity ACP peer request handler failed').pipe(
            Effect.annotateLogs({
              method: request.method,
              cause: describeOperationalCause(Cause.squash(cause)),
            }),
            Effect.as(internalErrorReply('The client could not answer this request.')),
          ),
        ),
        Effect.flatMap((reply) => (isClosed ? Effect.void : send({ id: request.id, ...reply }))),
      );

    const onLine = (line: string): Effect.Effect<void> => {
      const message = parseAcpLine(line);
      if (message === undefined) return Effect.logDebug('Antigravity ACP line skipped: not JSON');
      const classified = classifyAcpMessage(message);
      switch (classified._tag) {
        case 'Invalid':
          return Effect.logDebug('Antigravity ACP message skipped: no valid id or method');
        case 'Notification':
          return handlers.onNotification(classified.notification);
        case 'Request':
          return Effect.asVoid(Effect.forkIn(answer(classified.request), scope));
        case 'Response': {
          const waiting =
            typeof classified.id === 'number' ? pending.get(classified.id) : undefined;
          if (waiting === undefined) return Effect.void;
          pending.delete(classified.id as number);
          const outcome = classified.outcome;
          return outcome._tag === 'Result'
            ? Effect.asVoid(Deferred.succeed(waiting.reply, outcome.result))
            : Effect.asVoid(
                Deferred.fail(
                  waiting.reply,
                  new AcpRpcFailure({
                    method: waiting.method,
                    code: outcome.code,
                    message: outcome.message,
                    data: outcome.data,
                  }),
                ),
              );
        }
      }
    };

    yield* transport.lines.pipe(
      Stream.runForEach(onLine),
      Effect.ensuring(
        Effect.gen(function* () {
          isClosed = true;
          for (const { method, reply } of pending.values()) {
            yield* Deferred.fail(reply, new AcpRpcClosed({ method }));
          }
          pending.clear();
          yield* Deferred.succeed(closed, undefined);
        }),
      ),
      Effect.forkScoped,
    );

    const begin = (method: string, params: unknown) =>
      Effect.suspend(() => {
        if (isClosed) return Effect.fail(new AcpRpcClosed({ method }));
        const id = ++nextId;
        const reply = Deferred.makeUnsafe<unknown, AcpRpcError>();
        pending.set(id, { method, reply });
        // An interrupted caller stops waiting; a late answer is then dropped as unknown.
        const forget = Effect.sync(() => pending.delete(id));
        return send({ id, method, params }).pipe(
          Effect.onInterrupt(() => forget),
          Effect.as(Deferred.await(reply).pipe(Effect.onInterrupt(() => forget))),
        );
      });

    return {
      request: (method, params) => Effect.flatten(begin(method, params)),
      begin,
      notify: (method, params) => (isClosed ? Effect.void : send({ method, params })),
      closed: Deferred.await(closed),
    } satisfies AcpRpc;
  });
