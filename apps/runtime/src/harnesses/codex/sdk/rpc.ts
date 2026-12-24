/**
 * JSON-RPC over an app-server transport: requests with IDs, notifications, and interactive
 * server requests (falling back to `declineReply` for unhandled request methods).
 * The app-server's framing has no `jsonrpc` field. Internal.
 */
import { Cause, Data, Deferred, Effect, Queue, Stream, type Scope } from 'effect';

import type { OpenTransport, Transport } from './process.js';
import type { Notification } from './protocol.js';

/** The server answered a request with an error; `message` is Codex's own text, or empty. */
export class RpcFailure extends Data.TaggedError('RpcFailure')<{
  readonly method: string;
  readonly code: number | undefined;
  readonly message: string;
  readonly data: unknown;
}> {}

/** The process ended before answering. */
export class RpcClosed extends Data.TaggedError('RpcClosed') {}

export type ServerRequestReply =
  | { readonly result: unknown }
  | { readonly error: { readonly code: number; readonly message: string } };

export interface ServerRequest {
  readonly id: string | number;
  readonly method: string;
  readonly params: unknown;
  readonly respond: (reply: ServerRequestReply) => Effect.Effect<void>;
}

export interface Rpc {
  readonly request: (
    method: string,
    params: unknown,
  ) => Effect.Effect<unknown, RpcFailure | RpcClosed>;
  readonly notify: (method: string) => Effect.Effect<void>;
  /** Every server notification in order; ends when the process ends. One consumer. */
  readonly notifications: Stream.Stream<Notification>;
}

/** Why unhandled requests are declined. */
const unattended = 'Isagi declined this Codex server request.';

/**
 * Default reply to a server request when no interactive handler claims it.
 */
export const declineReply = (method: string): ServerRequestReply => {
  switch (method) {
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval':
      return { result: { decision: 'decline' } };
    case 'item/tool/requestUserInput':
      return { result: { answers: {} } };
    case 'mcpServer/elicitation/request':
      return { result: { action: 'decline', content: null, ['_meta']: null } };
    case 'item/tool/call':
      return {
        result: { contentItems: [{ type: 'inputText', text: unattended }], success: false },
      };
    case 'applyPatchApproval':
    case 'execCommandApproval':
      return { result: { decision: { denied: { rejection: unattended } } } };
    default:
      return { error: { code: -32603, message: unattended } };
  }
};

type Incoming = Readonly<Record<string, unknown>>;

const parse = (line: string): Incoming | undefined => {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Incoming)
      : undefined;
  } catch {
    return undefined;
  }
};

export interface MakeRpcOptions {
  /**
   * Optional interactive server-request handler. Return `true` if claimed (the handler will call
   * `req.respond(...)` asynchronously), or `false` to fall back to `declineReply`.
   */
  readonly onServerRequest?: (req: ServerRequest) => Effect.Effect<boolean>;
}

/** A JSON-RPC client over `transport` for the scope: its reader runs until the transport ends. */
export const makeRpc = (
  transport: Transport,
  options?: MakeRpcOptions,
): Effect.Effect<Rpc, never, Scope.Scope> =>
  Effect.gen(function* () {
    const pending = new Map<
      number,
      {
        readonly method: string;
        readonly reply: Deferred.Deferred<unknown, RpcFailure | RpcClosed>;
      }
    >();
    let nextId = 0;
    let closed = false;
    const notifications = yield* Queue.unbounded<Notification, Cause.Done>();
    const send = (message: unknown) => transport.write(JSON.stringify(message));

    const onMessage = (message: Incoming): Effect.Effect<void> => {
      const method = message['method'];
      const id = message['id'];
      if (typeof method === 'string') {
        if (id === undefined)
          return Queue.offer(notifications, { method, params: message['params'] }).pipe(
            Effect.asVoid,
          );
        const reqId = typeof id === 'string' || typeof id === 'number' ? id : String(id);
        if (options?.onServerRequest) {
          let replied = false;
          const respond = (reply: ServerRequestReply) =>
            Effect.suspend(() => {
              if (replied) return Effect.void;
              replied = true;
              return send({ id: reqId, ...reply });
            });
          return options
            .onServerRequest({ id: reqId, method, params: message['params'], respond })
            .pipe(
              Effect.flatMap((claimed) =>
                claimed
                  ? Effect.void
                  : send({ id: reqId, ...declineReply(method) }).pipe(
                      Effect.andThen(Effect.logWarning('Codex SDK worker server request declined')),
                      Effect.annotateLogs({ method }),
                    ),
              ),
            );
        }
        return send({ id: reqId, ...declineReply(method) }).pipe(
          Effect.andThen(Effect.logWarning('Codex SDK worker server request declined')),
          Effect.annotateLogs({ method }),
        );
      }
      const waiting = typeof id === 'number' ? pending.get(id) : undefined;
      if (waiting === undefined) return Effect.void;
      pending.delete(id as number);
      const error = message['error'];
      if (typeof error === 'object' && error !== null) {
        const { code, message: text, data } = error as Readonly<Record<string, unknown>>;
        return Deferred.fail(
          waiting.reply,
          new RpcFailure({
            method: waiting.method,
            code: typeof code === 'number' ? code : undefined,
            message: typeof text === 'string' ? text : '',
            data,
          }),
        ).pipe(Effect.asVoid);
      }
      return Deferred.succeed(waiting.reply, message['result']).pipe(Effect.asVoid);
    };

    yield* transport.lines.pipe(
      Stream.runForEach((line) => {
        const message = parse(line);
        return message === undefined ? Effect.void : onMessage(message);
      }),
      Effect.ensuring(
        Effect.gen(function* () {
          closed = true;
          for (const { reply } of pending.values()) yield* Deferred.fail(reply, new RpcClosed());
          pending.clear();
          yield* Queue.end(notifications);
        }),
      ),
      Effect.forkScoped,
    );

    const request = (method: string, params: unknown) =>
      Effect.gen(function* () {
        if (closed) return yield* new RpcClosed();
        const id = ++nextId;
        const reply = yield* Deferred.make<unknown, RpcFailure | RpcClosed>();
        pending.set(id, { method, reply });
        yield* send({ id, method, params });
        return yield* Deferred.await(reply);
      });

    return {
      request,
      notify: (method) => send({ method }),
      notifications: Stream.fromQueue(notifications),
    };
  });

/** The `codexErrorInfo` an error response carries in its `data`, if any. */
const errorInfoOf = (data: unknown): unknown => {
  if (typeof data !== 'object' || data === null) return undefined;
  const record = data as Readonly<Record<string, unknown>>;
  if ('codexErrorInfo' in record) return record['codexErrorInfo'];
  const error = record['error'];
  return typeof error === 'object' && error !== null
    ? (error as Readonly<Record<string, unknown>>)['codexErrorInfo']
    : undefined;
};

/** A `turn/start` or `turn/steer` refused because the running turn cannot be steered. */
export const isNotSteerable = (error: RpcFailure | RpcClosed): boolean => {
  if (error._tag !== 'RpcFailure') return false;
  const info = errorInfoOf(error.data);
  if (typeof info === 'object' && info !== null && 'activeTurnNotSteerable' in info) {
    return true;
  }
  return error.code === -32603 && error.message.includes('ActiveTurnNotSteerable');
};

/** Opens the conversation: `initialize` (with `experimentalApi: true`), then `initialized`. */
export const initialize = (rpc: Rpc) =>
  rpc
    .request('initialize', {
      clientInfo: { name: 'isagi', title: 'Isagi', version: '0.0.0' },
      capabilities: { experimentalApi: true, requestAttestation: false },
    })
    .pipe(Effect.andThen(rpc.notify('initialized')));

/** One short-lived read: a fresh app-server, `initialize`, then `read`; the process closes after. */
export const shortLived = <A, E>(open: OpenTransport, read: (rpc: Rpc) => Effect.Effect<A, E>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const rpc = yield* makeRpc(yield* open);
      yield* initialize(rpc);
      return yield* read(rpc);
    }),
  );

/**
 * What a failed short-lived read may log: Codex's message for a refused request (protocol text and
 * IDs), else only the error's tag. A decode error's message can echo the payload, so it is never
 * logged.
 */
export const failureAnnotations = (error: { readonly _tag: string }) => ({
  error: error._tag,
  ...(error instanceof RpcFailure
    ? { method: error.method, code: error.code, message: error.message }
    : {}),
});
