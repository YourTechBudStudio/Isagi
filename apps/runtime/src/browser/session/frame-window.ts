/**
 * Decides when one viewer can take another frame of the browser stream.
 *
 * A viewer acknowledges each frame once it has received and decoded it, so the time to an acknowledgement covers the
 * network and the viewer's own work. Frames overlap on the way, as they must for sixty a second to survive a trip longer
 * than one frame. How many is learned: one more while the window is what holds frames back, one fewer when they take
 * longer than a frame that travelled alone, because then they are only queueing and making the picture older.
 */

/** Enough for sixty frames a second over a round trip of a quarter second. */
export const MAX_FRAMES_IN_FLIGHT = 16;
/** How much later than a frame that travelled alone one may arrive before it counts as having queued. */
export const MAX_QUEUE_DELAY_MS = 40;
/** A viewer this far behind in its socket is cut off. */
export const MAX_SOCKET_BUFFER_BYTES = 8 * 1024 * 1024;
/** Above this, unsent frames would only pile up on the way to the cut-off, so the next one waits. */
export const MAX_UNSENT_FRAME_BYTES = 2 * 1024 * 1024;

export interface FrameWindow {
  /** `unsentBytes` is what the socket has accepted and not yet handed to the network. */
  readonly canSend: (unsentBytes: number) => boolean;
  readonly sent: (now: number) => void;
  /** Records that the oldest frame in flight arrived. An acknowledgement nothing waits for is ignored. */
  readonly acked: (now: number) => void;
}

export function makeFrameWindow(): FrameWindow {
  const inFlight: Array<{ readonly sentAt: number; readonly alone: boolean }> = [];
  let size = 1;
  /** Whether a frame was refused for the window's size since the last acknowledgement. */
  let limiting = false;
  let roundTripAlone = Number.POSITIVE_INFINITY;
  let shrunkAt = Number.NEGATIVE_INFINITY;

  return {
    canSend: (unsentBytes) => {
      if (inFlight.length === 0) return true;
      if (inFlight.length >= size) {
        limiting = true;
        return false;
      }
      return unsentBytes <= MAX_UNSENT_FRAME_BYTES;
    },
    sent: (now) => {
      inFlight.push({ sentAt: now, alone: inFlight.length === 0 });
    },
    acked: (now) => {
      const frame = inFlight.shift();
      if (frame === undefined) return;
      const roundTrip = now - frame.sentAt;
      // Measured afresh whenever possible: frames change size, and links change speed.
      roundTripAlone = frame.alone ? roundTrip : Math.min(roundTripAlone, roundTrip);

      if (roundTrip > roundTripAlone + MAX_QUEUE_DELAY_MS) {
        // Frames sent before the last cut say nothing about the smaller window.
        if (frame.sentAt >= shrunkAt) {
          size = Math.max(1, size - 1);
          shrunkAt = now;
        }
      } else if (limiting) {
        size = Math.min(MAX_FRAMES_IN_FLIGHT, size + 1);
      }
      limiting = false;
    },
  };
}
