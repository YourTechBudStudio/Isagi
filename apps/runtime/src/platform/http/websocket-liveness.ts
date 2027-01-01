import { Context, Duration, Effect } from 'effect';

/** The part of a `ws` socket the liveness check uses. */
export interface LivenessSocket {
  readonly readyState: number;
  /** Bytes accepted by `send` and not yet handed to the network. */
  readonly bufferedAmount: number;
  ping(): void;
  /** Destroys the connection without waiting for the client to answer a close. */
  terminate(): void;
  on(event: 'pong' | 'message', listener: () => void): unknown;
  off(event: 'pong' | 'message', listener: () => void): unknown;
}

export interface LivenessTimings {
  /** How often the client is checked and pinged. */
  readonly interval: Duration.Input;
  /** Checks in a row without a sign of life before the client is released. */
  readonly missedChecks: number;
  /** The same, while a large message may still be on its way to the client. */
  readonly missedChecksWhileSending: number;
}

/**
 * A vanished client is released 15 to 20 seconds after it was last heard from, or a little over a minute
 * while a large message is on its way. A reference, so route tests can shorten it.
 */
export const LivenessTimingsRef = Context.Reference<LivenessTimings>(
  'isagi/runtime/http/LivenessTimings',
  {
    defaultValue: () => ({
      interval: Duration.seconds(5),
      missedChecks: 3,
      missedChecksWhileSending: 12,
    }),
  },
);

const OPEN = 1;

/**
 * Pings a client for the life of the caller's scope and terminates its socket once it is gone: a phone that
 * slept, or a network that dropped, never sends a close. Browsers answer pings themselves, so no client
 * code is involved.
 *
 * A client is alive if, since the last check, it sent anything (a pong included) or its send queue shrank,
 * because a pong can wait behind output the client is still receiving. Checks are counted rather than timed:
 * a runtime that stalled or slept wakes to read what arrived before it can count another miss.
 *
 * `largeMessages` is for sockets that send single messages of several megabytes. The queue does not shrink
 * until such a message has left entirely, so a healthy slow client looks still while it receives one. Once it has left, its tail can
 * still sit in the network's own buffers, so the longer allowance lasts until the client is next heard.
 */
export const superviseLiveness = Effect.fnUntraced(function* (
  socket: LivenessSocket,
  options: { readonly onDead: () => void; readonly largeMessages?: boolean },
) {
  const timings = yield* LivenessTimingsRef;
  let heard = false;
  const onSign = () => {
    heard = true;
  };
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      socket.on('pong', onSign);
      socket.on('message', onSign);
    }),
    () =>
      Effect.sync(() => {
        socket.off('pong', onSign);
        socket.off('message', onSign);
      }),
  );

  const check = Effect.gen(function* () {
    let missed = 0;
    let queued = socket.bufferedAmount;
    let sending = false;
    if (socket.readyState === OPEN) socket.ping();
    while (socket.readyState === OPEN) {
      yield* Effect.sleep(timings.interval);
      if (socket.readyState !== OPEN) return;
      const waiting = socket.bufferedAmount;
      const alive = heard || waiting < queued;
      sending = waiting > 0 || (sending && !heard);
      heard = false;
      queued = waiting;
      missed = alive ? 0 : missed + 1;
      const allowed =
        options.largeMessages && sending ? timings.missedChecksWhileSending : timings.missedChecks;
      if (missed >= allowed) {
        yield* Effect.logInfo('WebSocket client stopped responding').pipe(
          Effect.annotateLogs({ missedChecks: missed, queuedBytes: waiting }),
        );
        socket.terminate();
        options.onDead();
        return;
      }
      socket.ping();
    }
  });
  yield* Effect.forkScoped(check);
});
