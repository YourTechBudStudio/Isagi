/**
 * Pi JSON-RPC request/response correlator and event stream (`program-design.md` §3.6).
 *
 * Sends monotonic `isagi-rpc-<n>` request IDs, correlates `type: 'response'` frames, routes all
 * non-response frames onto `events`, exposes `sendExtensionUiResponse`, and rejects all pending
 * requests with `ToolFault('PiExited')` when the Pi process exits.
 */
import { ToolFault } from '@yourtechbudstudio/fluidcast-harness';
import { Cause, Deferred, Effect, Exit, Fiber, Queue, type Scope, Stream } from 'effect';

import type { DetachedProcessExit } from '../../drivers/sdk/process.js';
import type { PiRpcProcessHandle } from './process.js';

export const PI_RPC_DEFAULT_TIMEOUT_MS = 15_000;

export type PiRpcEvent = Readonly<Record<string, unknown>> & {
  readonly type: string;
};

export type PiExtensionUiResponse =
  | { readonly type: 'extension_ui_response'; readonly id: string; readonly value: string }
  | { readonly type: 'extension_ui_response'; readonly id: string; readonly confirmed: boolean }
  | { readonly type: 'extension_ui_response'; readonly id: string; readonly cancelled: true };

export interface PiRpcClient {
  readonly request: <T = unknown>(
    command: string,
    params?: Readonly<Record<string, unknown>>,
    timeoutMs?: number | null,
  ) => Effect.Effect<T, ToolFault>;
  readonly sendExtensionUiResponse: (
    response: PiExtensionUiResponse,
  ) => Effect.Effect<void, ToolFault>;
  readonly events: Stream.Stream<PiRpcEvent, ToolFault>;
  readonly exit: Deferred.Deferred<DetachedProcessExit>;
  readonly isExited: () => boolean;
  readonly stderrTail: () => string;
}

interface PendingRequest {
  readonly command: string;
  readonly deferred: Deferred.Deferred<unknown, ToolFault>;
}

/**
 * Creates a Scope-owned `PiRpcClient` over `proc`. Starts one background reader fiber in the
 * current `Scope` that demultiplexes `response` frames from unsolicited RPC events.
 */
export function createPiRpcClient(
  proc: PiRpcProcessHandle,
  options?: { readonly defaultTimeoutMs?: number | undefined },
): Effect.Effect<PiRpcClient, never, Scope.Scope> {
  const defaultTimeoutMs = options?.defaultTimeoutMs ?? PI_RPC_DEFAULT_TIMEOUT_MS;

  return Effect.gen(function* () {
    let nextId = 0;
    let streamClosed = false;
    let terminalError: ToolFault | null = null;
    const pending = new Map<string, PendingRequest>();
    const eventQueue = yield* Queue.unbounded<PiRpcEvent, Cause.Done | ToolFault>();

    const failAllPending = (fault: ToolFault) => {
      if (terminalError === null) terminalError = fault;
      for (const [id, entry] of pending) {
        pending.delete(id);
        Deferred.doneUnsafe(entry.deferred, Exit.fail(fault));
      }
    };

    const closeEventsEnd = () => {
      if (streamClosed) return;
      streamClosed = true;
      Queue.endUnsafe(eventQueue);
    };

    const closeEventsFail = (fault: ToolFault) => {
      if (streamClosed) return;
      streamClosed = true;
      Queue.failCauseUnsafe(eventQueue, Cause.fail(fault));
    };

    const handleLine = (line: string): Effect.Effect<void> => {
      const trimmed = line.trim();
      if (trimmed.length === 0) return Effect.void;

      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return Effect.logDebug('Ignoring malformed JSON line from Pi RPC stdout').pipe(
          Effect.annotateLogs({ harness: 'pi' }),
        );
      }

      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return Effect.void;
      }
      const record = parsed as Record<string, unknown>;
      if (typeof record.type !== 'string') return Effect.void;

      if (record.type === 'response' && typeof record.id === 'string') {
        const entry = pending.get(record.id);
        if (!entry) return Effect.void;
        pending.delete(record.id);
        if (record.success === true) {
          Deferred.doneUnsafe(entry.deferred, Exit.succeed(record.data));
        } else {
          const message =
            typeof record.error === 'string' && record.error.trim().length > 0
              ? record.error.trim()
              : 'request failed';
          Deferred.doneUnsafe(
            entry.deferred,
            Exit.fail(new ToolFault({ reason: `PiRpcError(${entry.command}): ${message}` })),
          );
        }
        return Effect.void;
      }

      Queue.offerUnsafe(eventQueue, record as PiRpcEvent);
      return Effect.void;
    };

    const readerFiber = yield* Stream.runForEach(proc.lines, handleLine).pipe(
      Effect.matchCauseEffect({
        onFailure: (cause) =>
          Effect.sync(() => {
            const failure = Cause.findErrorOption(cause);
            const fault =
              failure._tag === 'Some' ? failure.value : new ToolFault({ reason: 'PiExited' });
            failAllPending(fault);
            closeEventsFail(fault);
          }),
        onSuccess: () =>
          Effect.sync(() => {
            failAllPending(new ToolFault({ reason: 'PiExited' }));
            closeEventsEnd();
          }),
      }),
      Effect.forkScoped,
    );

    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        failAllPending(new ToolFault({ reason: 'PiExited' }));
        closeEventsEnd();
        yield* Fiber.interrupt(readerFiber);
      }),
    );

    const request = <T = unknown>(
      command: string,
      params?: Readonly<Record<string, unknown>>,
      timeoutMs: number | null = defaultTimeoutMs,
    ): Effect.Effect<T, ToolFault> =>
      Effect.gen(function* () {
        if (terminalError !== null) {
          return yield* terminalError;
        }
        if (proc.isExited()) {
          return yield* new ToolFault({ reason: 'PiExited' });
        }

        nextId += 1;
        const id = `isagi-rpc-${nextId}`;
        const deferred = yield* Deferred.make<unknown, ToolFault>();
        pending.set(id, { command, deferred });

        return yield* Effect.gen(function* () {
          const payload = JSON.stringify({
            ...(params ?? {}),
            id,
            type: command,
          });

          const writeExit = yield* proc.writeLine(payload).pipe(Effect.exit);
          if (Exit.isFailure(writeExit)) {
            const failure = Cause.findErrorOption(writeExit.cause);
            return yield* failure._tag === 'Some'
              ? failure.value
              : new ToolFault({ reason: 'PiExited' });
          }

          const awaited = Deferred.await(deferred);
          const result =
            timeoutMs === null
              ? yield* awaited
              : yield* awaited.pipe(
                  Effect.timeout(timeoutMs),
                  Effect.catchTag('TimeoutError', () =>
                    Effect.fail(new ToolFault({ reason: `PiRpcTimeout(${command})` })),
                  ),
                );

          return result as T;
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              pending.delete(id);
            }),
          ),
        );
      });

    const sendExtensionUiResponse = (
      response: PiExtensionUiResponse,
    ): Effect.Effect<void, ToolFault> => {
      if (proc.isExited()) {
        return Effect.fail(new ToolFault({ reason: 'PiExited' }));
      }
      return proc.writeLine(JSON.stringify(response));
    };

    const events: Stream.Stream<PiRpcEvent, ToolFault> = Stream.fromQueue(eventQueue);

    return {
      request,
      sendExtensionUiResponse,
      events,
      exit: proc.exit,
      isExited: proc.isExited,
      stderrTail: proc.stderrTail,
    };
  });
}
