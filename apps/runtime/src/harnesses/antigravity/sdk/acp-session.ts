/**
 * A controller-agnostic ACP session connection to `agy acp`: initialize, find, load, create and resume sessions,
 * switch modes and send prompts. It applies no policy: the caller chooses modes and answers the peer's requests.
 *
 * The connection owns the one notification reader. `session/update`s are routed as they arrive: while a
 * `session/load` is in flight, that session's updates (agy replays the whole history before answering) go to the
 * load's replay; every other update goes to `updates`, an unbounded queue filled from the start, so updates agy sends
 * just after answering `session/new` or `session/load` (`available_commands_update`, `usage_update`) are never lost
 * before a consumer subscribes.
 */
import { Cause, Data, Effect, Queue, Stream, type Scope } from 'effect';

import type { AcpLineTransport } from './acp-process.js';
import {
  AcpRpcFailure,
  internalErrorReply,
  makeAcpRpc,
  type AcpRpcError,
  type AcpServerReply,
  type AcpServerRequest,
} from './acp-rpc.js';
import {
  decodeInitializeResult,
  decodeModes,
  decodeOpenedSession,
  decodePromptResult,
  decodeSessionNotification,
  decodeSessionPage,
  type AcpInitializeResult,
  type AcpOpenedSession,
  type AcpPromptResult,
  type AcpSessionInfo,
  type AcpSessionNotification,
  type AcpSessionUpdate,
} from './acp-updates.js';

/** agy's JSON-RPC codes for a session ID it cannot load/resume (`session/load`, `session/resume`). */
export const acpSessionNotFoundCode = -32002;
export const acpSessionReadErrorCode = -32603;

/** The ACP protocol version Isagi speaks. agy 1.5 answers v1 shapes. */
export const acpProtocolVersion = 1;

/** `session/list` pages followed at most, so a misbehaving cursor cannot loop forever. */
export const acpSessionListPageCap = 20;

/** agy does not know the session: the authoritative not-found signal (`session/list` omits some loadable sessions). */
export class AcpSessionNotFound extends Data.TaggedError('AcpSessionNotFound')<{
  readonly sessionId: string;
}> {}

/** A response lacked what its method promises (a session ID). */
export class AcpUnexpectedResponse extends Data.TaggedError('AcpUnexpectedResponse')<{
  readonly method: string;
}> {}

/** The session does not offer the requested mode (or exposes no modes). */
export class AcpModeUnavailable extends Data.TaggedError('AcpModeUnavailable')<{
  readonly modeId: string;
  readonly available: readonly string[];
}> {}

export interface AcpClientInfo {
  readonly name: string;
  readonly title?: string;
  readonly version: string;
}

export const defaultAcpClientInfo: AcpClientInfo = {
  name: 'isagi',
  title: 'Isagi',
  version: '0.0.0',
};

export interface AcpConnectionOptions {
  /** Answers each request agy sends (permission prompts, elicitations, anything newer). */
  readonly onServerRequest: (request: AcpServerRequest) => Effect.Effect<AcpServerReply>;
}

export interface AcpLoadedSession {
  readonly session: AcpOpenedSession;
  /** The updates agy replayed for the session before answering `session/load`, in order. */
  readonly replay: readonly AcpSessionUpdate[];
}

export interface AcpConnection {
  readonly initialize: (
    clientInfo?: AcpClientInfo,
  ) => Effect.Effect<AcpInitializeResult, AcpRpcError>;
  /** The session's `session/list` entry (for its recorded `cwd`), following pages; undefined when not listed. */
  readonly findSession: (
    sessionId: string,
  ) => Effect.Effect<AcpSessionInfo | undefined, AcpRpcError>;
  readonly loadSession: (input: {
    readonly sessionId: string;
    readonly cwd: string;
  }) => Effect.Effect<AcpLoadedSession, AcpSessionNotFound | AcpUnexpectedResponse | AcpRpcError>;
  readonly newSession: (input: {
    readonly cwd: string;
  }) => Effect.Effect<AcpOpenedSession, AcpUnexpectedResponse | AcpRpcError>;
  /** Reopens a session without replaying its history. */
  readonly resumeSession: (input: {
    readonly sessionId: string;
    readonly cwd: string;
  }) => Effect.Effect<AcpOpenedSession, AcpSessionNotFound | AcpRpcError>;
  /** Branches a session after the turn containing `messageId` into a new active session. */
  readonly forkSession: (input: {
    readonly sessionId: string;
    readonly cwd: string;
    readonly messageId: string;
  }) => Effect.Effect<AcpOpenedSession, AcpSessionNotFound | AcpUnexpectedResponse | AcpRpcError>;
  readonly setMode: (
    session: AcpOpenedSession,
    modeId: string,
  ) => Effect.Effect<void, AcpModeUnavailable | AcpRpcError>;
  readonly setConfigOption: (input: {
    readonly sessionId: string;
    readonly configId: string;
    readonly value: string;
  }) => Effect.Effect<readonly unknown[], AcpRpcError>;
  /**
   * Sends one prompt and waits for its turn to end. Prompts are never serialized: agy steers a running turn with a
   * second `session/prompt`, answering the superseded one at once with `end_turn`.
   */
  readonly sendPrompt: (input: {
    readonly sessionId: string;
    readonly text: string;
    readonly images?: readonly { readonly data: string; readonly mimeType: string }[] | undefined;
  }) => Effect.Effect<AcpPromptResult, AcpRpcError>;
  /**
   * `sendPrompt` in two steps: completes once the prompt is written, with the wait for its turn's end. A caller that
   * steers (several prompts in flight) uses it to keep their writes in order.
   */
  readonly beginPrompt: (input: {
    readonly sessionId: string;
    readonly text: string;
    readonly images?: readonly { readonly data: string; readonly mimeType: string }[] | undefined;
  }) => Effect.Effect<Effect.Effect<AcpPromptResult, AcpRpcError>, AcpRpcError>;
  /** Asks agy to stop the session's running turn (`session/cancel` notification). */
  readonly cancel: (sessionId: string) => Effect.Effect<void>;
  /** Every `session/update` not captured by a load, in arrival order; ends when the process closes. Consume once. */
  readonly updates: Stream.Stream<AcpSessionNotification>;
  /**
   * How many updates have entered `updates` so far. An answer is routed after every update agy sent before it, so a
   * consumer that has taken this many updates has seen everything that preceded an answer it already holds.
   */
  readonly received: Effect.Effect<number>;
  /** Completes once the transport has closed. */
  readonly closed: Effect.Effect<void>;
}

/** A peer-request answer for connections that expect none: JSON-RPC's internal error, so nothing waits. */
export const refuseServerRequest = (_request: AcpServerRequest): Effect.Effect<AcpServerReply> =>
  Effect.succeed(internalErrorReply('Isagi does not answer this request on this connection.'));

const isNotFound = (error: AcpRpcError) =>
  error instanceof AcpRpcFailure &&
  (error.code === acpSessionNotFoundCode || error.code === acpSessionReadErrorCode);

export const makeAcpConnection = (
  transport: AcpLineTransport,
  options: AcpConnectionOptions,
): Effect.Effect<AcpConnection, never, Scope.Scope> =>
  Effect.gen(function* () {
    const live = yield* Queue.unbounded<AcpSessionNotification, Cause.Done>();
    /** Replay buffers of the loads in flight, by session ID. */
    const loading = new Map<string, AcpSessionUpdate[]>();
    let received = 0;

    const rpc = yield* makeAcpRpc(transport, {
      onServerRequest: options.onServerRequest,
      onNotification: (notification) => {
        if (notification.method !== 'session/update') {
          return Effect.logDebug('Antigravity ACP notification ignored').pipe(
            Effect.annotateLogs({ method: notification.method }),
          );
        }
        const decoded = decodeSessionNotification(notification.params);
        if (decoded === null) return Effect.void;
        const replay = loading.get(decoded.sessionId);
        if (replay !== undefined) {
          replay.push(decoded.update);
          return Effect.void;
        }
        received++;
        return Effect.asVoid(Queue.offer(live, decoded));
      },
    });
    // `closed` completes after the reader has routed every line, so the queue ends after its last update.
    yield* Effect.forkScoped(rpc.closed.pipe(Effect.andThen(Queue.end(live))));

    const notFound =
      (sessionId: string) =>
      <A>(effect: Effect.Effect<A, AcpRpcError>) =>
        effect.pipe(
          Effect.catchIf(isNotFound, () => Effect.fail(new AcpSessionNotFound({ sessionId }))),
        );

    const opened = (method: string, value: unknown, fallbackSessionId: string | null) => {
      const session = decodeOpenedSession(value, fallbackSessionId);
      return session === null
        ? Effect.fail(new AcpUnexpectedResponse({ method }))
        : Effect.succeed(session);
    };

    const findSession = (sessionId: string) =>
      Effect.gen(function* () {
        let cursor: string | null = null;
        for (let page = 0; page < acpSessionListPageCap; page++) {
          const result = decodeSessionPage(
            yield* rpc.request('session/list', cursor === null ? {} : { cursor }),
          );
          const found = result.sessions.find((session) => session.sessionId === sessionId);
          if (found !== undefined) return found;
          if (result.nextCursor === null || result.nextCursor === cursor) return undefined;
          cursor = result.nextCursor;
        }
        yield* Effect.logWarning('Antigravity session list page cap reached').pipe(
          Effect.annotateLogs({ sessionId, pageCap: acpSessionListPageCap }),
        );
        return undefined;
      });

    const loadSession = (input: { readonly sessionId: string; readonly cwd: string }) =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          const replay: AcpSessionUpdate[] = [];
          loading.set(input.sessionId, replay);
          return replay;
        }),
        (replay) =>
          rpc
            .request('session/load', {
              sessionId: input.sessionId,
              cwd: input.cwd,
              mcpServers: [],
            })
            .pipe(
              notFound(input.sessionId),
              Effect.flatMap((value) => opened('session/load', value, input.sessionId)),
              Effect.map((session) => ({ session, replay: [...replay] })),
            ),
        () => Effect.sync(() => loading.delete(input.sessionId)),
      );

    const beginPrompt = (input: {
      readonly sessionId: string;
      readonly text: string;
      readonly images?: readonly { readonly data: string; readonly mimeType: string }[] | undefined;
    }) => {
      const promptBlocks: Array<Readonly<Record<string, unknown>>> = [];
      for (const img of input.images ?? []) {
        promptBlocks.push({ type: 'image', data: img.data, mimeType: img.mimeType });
      }
      promptBlocks.push({ type: 'text', text: input.text });
      return rpc
        .begin('session/prompt', {
          sessionId: input.sessionId,
          prompt: promptBlocks,
        })
        .pipe(Effect.map((answer) => Effect.map(answer, decodePromptResult)));
    };

    return {
      initialize: (clientInfo = defaultAcpClientInfo) =>
        rpc
          .request('initialize', {
            protocolVersion: acpProtocolVersion,
            clientCapabilities: {
              fs: { readTextFile: false, writeTextFile: false },
              terminal: false,
              elicitation: { form: {} },
            },
            clientInfo,
          })
          .pipe(Effect.map(decodeInitializeResult)),
      findSession,
      loadSession,
      newSession: (input) =>
        rpc
          .request('session/new', { cwd: input.cwd, mcpServers: [] })
          .pipe(Effect.flatMap((value) => opened('session/new', value, null))),
      resumeSession: (input) =>
        rpc
          .request('session/resume', {
            sessionId: input.sessionId,
            cwd: input.cwd,
            mcpServers: [],
          })
          .pipe(
            notFound(input.sessionId),
            Effect.map((value) => {
              const decoded = decodeOpenedSession(value, input.sessionId);
              return decoded ?? { sessionId: input.sessionId, modes: decodeModes(value) };
            }),
          ),
      forkSession: (input) =>
        rpc
          .request('session/fork', {
            sessionId: input.sessionId,
            cwd: input.cwd,
            mcpServers: [],
            _meta: {
              jetbrains: {
                air: {
                  fork: {
                    messageId: input.messageId,
                  },
                },
              },
            },
          })
          .pipe(
            notFound(input.sessionId),
            Effect.flatMap((value) => opened('session/fork', value, null)),
          ),
      setMode: (session, modeId) => {
        const { route, available } = session.modes;
        if (route === null || !available.some((mode) => mode.id === modeId)) {
          return Effect.fail(
            new AcpModeUnavailable({ modeId, available: available.map((mode) => mode.id) }),
          );
        }
        const request =
          route._tag === 'SetMode'
            ? rpc.request('session/set_mode', { sessionId: session.sessionId, modeId })
            : rpc.request('session/set_config_option', {
                sessionId: session.sessionId,
                configId: route.configId,
                value: modeId,
              });
        return Effect.asVoid(request);
      },
      setConfigOption: (input) =>
        rpc
          .request('session/set_config_option', {
            sessionId: input.sessionId,
            configId: input.configId,
            value: input.value,
          })
          .pipe(
            Effect.map((res) => {
              const rec =
                typeof res === 'object' && res !== null
                  ? (res as Readonly<Record<string, unknown>>)
                  : {};
              return Array.isArray(rec['configOptions']) ? rec['configOptions'] : [];
            }),
          ),
      sendPrompt: (input) => Effect.flatten(beginPrompt(input)),
      beginPrompt,
      cancel: (sessionId) => rpc.notify('session/cancel', { sessionId }),
      updates: Stream.fromQueue(live),
      received: Effect.sync(() => received),
      closed: rpc.closed,
    } satisfies AcpConnection;
  });

/**
 * One scoped, short-lived ACP exchange: opens a transport, initializes, runs `use`, and closes the process when `use`
 * completes, fails or is interrupted. Peer requests are refused unless `onServerRequest` is given.
 */
export const shortLivedAcp = <A, E, R, OE, OR>(
  open: Effect.Effect<AcpLineTransport, OE, OR>,
  use: (connection: AcpConnection, initialized: AcpInitializeResult) => Effect.Effect<A, E, R>,
  options?: {
    readonly onServerRequest?: AcpConnectionOptions['onServerRequest'];
    readonly clientInfo?: AcpClientInfo;
  },
): Effect.Effect<A, E | OE | AcpRpcError, Exclude<R | OR, Scope.Scope>> =>
  Effect.scoped(
    Effect.gen(function* () {
      const transport = yield* open;
      const connection = yield* makeAcpConnection(transport, {
        onServerRequest: options?.onServerRequest ?? refuseServerRequest,
      });
      const initialized = yield* connection.initialize(options?.clientInfo);
      return yield* use(connection, initialized);
    }),
  );
