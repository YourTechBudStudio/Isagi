/**
 * Frames that may wait for a later refresh. Frames sent a steady 16 ms apart arrive in bunches, and painting each on
 * arrival shows two in one refresh and none in the next. One in hand covers the gap; more would only add delay.
 */
const MAX_WAITING_FRAMES = 2;
/** When a frame was left waiting at every one of this many refreshes, the wait covers no gap and is given back. */
const REFRESHES_TO_CATCH_UP = 60;

export interface FramePresenter<Frame> {
  readonly push: (frame: Frame) => void;
  readonly dispose: () => void;
}

/** Hands over at most one frame per display refresh, oldest first. Frames that cannot wait are discarded. */
export function createFramePresenter<Frame>(
  present: (frame: Frame) => void,
  discard: (frame: Frame) => void,
): FramePresenter<Frame> {
  const waiting: Frame[] = [];
  let request: number | null = null;
  let refreshesBehind = 0;

  const tick = () => {
    request = null;
    let frame = waiting.shift();
    if (frame === undefined) {
      refreshesBehind = 0;
      return;
    }
    refreshesBehind = waiting.length > 0 ? refreshesBehind + 1 : 0;
    if (refreshesBehind >= REFRESHES_TO_CATCH_UP) {
      refreshesBehind = 0;
      discard(frame);
      frame = waiting.shift()!;
    }
    // Asked for before painting, and once more after the last frame, so a frame that arrives during this refresh waits
    // for the next one.
    request = requestAnimationFrame(tick);
    present(frame);
  };

  return {
    push: (frame) => {
      waiting.push(frame);
      while (waiting.length > MAX_WAITING_FRAMES) discard(waiting.shift()!);
      request ??= requestAnimationFrame(tick);
    },
    dispose: () => {
      if (request !== null) cancelAnimationFrame(request);
      request = null;
      for (const frame of waiting.splice(0)) discard(frame);
    },
  };
}
