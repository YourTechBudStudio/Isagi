/**
 * Two page-wide connection facts. A phone that slept, or moved from Wi-Fi to mobile data, comes back
 * with sockets that look open and will never carry another byte; the browser says nothing about it.
 *
 * `pageReturnAtom` says the page came back from a real absence. The runtime-events connection then
 * asks the runtime a question, and if its socket cannot answer it publishes on `connectionLostAtom`.
 * Every other long-lived client (terminals, chats, browser streams, open command logs) treats that
 * as its own connection having closed and follows the reconnect path it already has.
 */
import { Atom } from 'effect/reactivity';

import { makeChannel, sessionObject, type Channel } from './channel.js';

/**
 * How long the page must have been hidden before its connections are checked. Shorter than the
 * runtime's own 15–20 s release of a silent client, long enough that switching tabs or answering a
 * notification costs nothing.
 */
export const REAL_ABSENCE_MS = 10_000;

/** Wall-clock times, because monotonic clocks may stop while a phone sleeps. */
export interface PageReturn {
  readonly leftAt: number;
  readonly returnedAt: number;
}

/** The last return from a real absence: hidden for `REAL_ABSENCE_MS`, or the network came back. */
export const pageReturnAtom = Atom.make<PageReturn | null>(null).pipe(Atom.keepAlive);

/** Every connection opened before this wall-clock time is to be treated as closed. */
export interface ConnectionLost {
  readonly openedBefore: number;
}

export const connectionLostAtom: Atom.Atom<Channel<ConnectionLost>> = sessionObject(() =>
  makeChannel<ConnectionLost>(),
);
