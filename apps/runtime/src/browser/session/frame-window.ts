/**
 * Adaptive per-viewer frame window for browser JPEG streaming.
 *
 * Adapted from T3 Code's `PreviewFrameWindow.ts` (MIT License, Copyright (c) T3 Tools).
 *
 * Measures link latency using a 0-byte binary probe ahead of a frame on an idle link, then
 * distinguishes fast links (which may pipeline up to `MAX_FRAMES_IN_FLIGHT` unacked frames) from
 * slow links (strictly 1 frame in flight with a 1-slot superseding queue).
 */

export const MAX_FRAMES_IN_FLIGHT = 6;
export const STALE_AFTER_MS = 2_000;
export const SCREENCAST_ACK_INTERVAL_MS = 33;
export const FRAMES_TO_SWITCH = 2;
export const MAX_SOCKET_BUFFER_BYTES = 8 * 1024 * 1024;
export const LATENCY_PROBE = new Uint8Array(0);

export interface FrameWindow {
  /** True when nothing is in flight: send a 0-byte latency probe ahead of the next frame. */
  readonly idle: () => boolean;
  /** True when the link is currently classified as fast (transfer time <= frame interval). */
  readonly fast: () => boolean;
  /** Whether another frame can be written right now without exceeding the in-flight window. */
  readonly canSend: (now: number) => boolean;
  /** Record that a probe (`probe: true`) or JPEG frame (`probe: false`) was sent at `now`. */
  readonly sent: (now: number, probe: boolean) => void;
  /** Process the oldest in-flight message's ack at `now`; returns `'probe'`, `'frame'`, or `undefined`. */
  readonly acked: (now: number) => 'probe' | 'frame' | undefined;
}

export function makeFrameWindow(): FrameWindow {
  let lastAckAt = Number.NEGATIVE_INFINITY;
  let latency = Number.POSITIVE_INFINITY;
  let fast = false;
  let contrary = 0;
  const inFlight: Array<{ readonly sentAt: number; readonly probe: boolean }> = [];

  const forgetStale = (now: number) => {
    if (now - lastAckAt <= STALE_AFTER_MS) return;
    latency = Number.POSITIVE_INFINITY;
    fast = false;
    contrary = 0;
  };

  return {
    idle: () => inFlight.length === 0,
    fast: () => fast,
    canSend: (now: number) => {
      forgetStale(now);
      if (inFlight.length === 0) return true;
      return fast && inFlight.filter((sent) => !sent.probe).length < MAX_FRAMES_IN_FLIGHT;
    },
    sent: (now: number, probe: boolean) => {
      inFlight.push({ sentAt: now, probe });
    },
    acked: (now: number) => {
      const acked = inFlight.shift();
      if (acked === undefined) return undefined;
      forgetStale(now);
      lastAckAt = now;
      const roundTrip = now - acked.sentAt;
      if (acked.probe) {
        latency = roundTrip;
        return 'probe';
      }
      if (!Number.isFinite(latency)) return 'frame';
      if (roundTrip - latency <= SCREENCAST_ACK_INTERVAL_MS === fast) {
        contrary = 0;
      } else if (++contrary >= FRAMES_TO_SWITCH) {
        fast = !fast;
        contrary = 0;
      }
      return 'frame';
    },
  };
}
