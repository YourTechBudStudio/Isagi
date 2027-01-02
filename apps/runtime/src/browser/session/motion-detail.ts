/**
 * How sharp a page is while it changes, where sixty frames a second and an early answer to input matter more than pixels
 * nobody can focus on yet. A page at rest is always brought to its full size by a still.
 */

export interface MotionDetail {
  readonly maxPixels: number;
  readonly quality: number;
  /** Chromium captures one of every this many frames. */
  readonly everyNthFrame: 1 | 2;
}

/**
 * The first is what a viewer on a good local network can receive and decode sixty times a second: 2560x1600. The rest are
 * for links that cannot carry it: they give up pixels, then half the frames, and only then a page that is still readable.
 */
export const MOTION_DETAILS = [
  { maxPixels: 4_096_000, quality: 70, everyNthFrame: 1 },
  { maxPixels: 2_048_000, quality: 60, everyNthFrame: 1 },
  { maxPixels: 2_048_000, quality: 50, everyNthFrame: 2 },
  { maxPixels: 1_024_000, quality: 50, everyNthFrame: 2 },
] as const satisfies readonly MotionDetail[];

/** Index into `MOTION_DETAILS`; higher is coarser. */
export type MotionDetailLevel = 0 | 1 | 2 | 3;

export const COARSEST_MOTION_DETAIL: MotionDetailLevel = 3;
/** A pause this long ends one stretch of motion. */
const MOTION_GAP_MS = 200;
/** The start of a stretch may queue behind a full-size still, which says nothing about the frames themselves. */
const UNCOUNTED_FRAMES = 20;
const SAMPLE_FRAMES = 30;
const DROPS_TO_COARSEN = 6;
const DROPS_TO_REFINE = 1;
const FIRST_REFINE_AFTER_MS = 5_000;
const LAST_REFINE_AFTER_MS = 60_000;

export interface MotionDetailTracker {
  /** Counts one captured frame, and whether it replaced one that never left. Returns the level to use from here. */
  readonly frame: (now: number, replacedUnsent: boolean) => MotionDetailLevel;
}

/** Chooses one viewer's level from how many of its frames had to be dropped. */
export function makeMotionDetailTracker(): MotionDetailTracker {
  let level: MotionDetailLevel = 0;
  let lastFrameAt = Number.NEGATIVE_INFINITY;
  let skipped = 0;
  let counted = 0;
  let dropped = 0;
  let changedAt = Number.NEGATIVE_INFINITY;
  let refining = false;
  let refineAfter = FIRST_REFINE_AFTER_MS;

  const change = (now: number, next: MotionDetailLevel) => {
    level = next;
    changedAt = now;
    skipped = 0;
  };

  return {
    frame: (now, replacedUnsent) => {
      if (now - lastFrameAt > MOTION_GAP_MS) {
        skipped = 0;
        counted = 0;
        dropped = 0;
      }
      lastFrameAt = now;
      if (skipped < UNCOUNTED_FRAMES) {
        skipped += 1;
        return level;
      }
      counted += 1;
      if (replacedUnsent) dropped += 1;
      if (counted < SAMPLE_FRAMES) return level;

      const drops = dropped;
      counted = 0;
      dropped = 0;
      if (drops >= DROPS_TO_COARSEN) {
        // A finer level that failed at once is tried less and less often.
        if (refining) refineAfter = Math.min(refineAfter * 2, LAST_REFINE_AFTER_MS);
        refining = false;
        if (level < COARSEST_MOTION_DETAIL) change(now, (level + 1) as MotionDetailLevel);
      } else if (refining) {
        refining = false;
        refineAfter = FIRST_REFINE_AFTER_MS;
      } else if (level > 0 && drops <= DROPS_TO_REFINE && now - changedAt >= refineAfter) {
        refining = true;
        change(now, (level - 1) as MotionDetailLevel);
      }
      return level;
    },
  };
}
