/** How anything dragged with a finger carries on after letting go, along one axis. */

/** A glide's time constant. */
export const GLIDE_MS = 325;
const STOP_PX_PER_MS = 0.03;
/** Only the finger's last moments count: a drag that paused before lifting does not glide. */
const VELOCITY_WINDOW_MS = 80;
const MAX_PX_PER_MS = 4;

export interface DragSample {
  readonly y: number;
  readonly at: number;
}

/** The finger's speed as it lifted, in px/ms; positive is a finger that moved up (or left). */
export function releaseVelocity(samples: readonly DragSample[], releasedAt: number): number {
  const recent = samples.filter((sample) => releasedAt - sample.at <= VELOCITY_WINDOW_MS);
  const first = recent[0];
  const last = recent.at(-1);
  if (!first || !last || last.at <= first.at) return 0;
  const velocity = (first.y - last.y) / (last.at - first.at);
  return Math.max(-MAX_PX_PER_MS, Math.min(MAX_PX_PER_MS, velocity));
}

/** One frame of a glide: how far it travels, and its speed afterwards (`0` once it is over). */
export function glide(
  velocity: number,
  elapsedMs: number,
  glideMs: number,
): { readonly pixels: number; readonly velocity: number } {
  const next = velocity * Math.exp(-elapsedMs / glideMs);
  return {
    pixels: (velocity - next) * glideMs,
    velocity: Math.abs(next) < STOP_PX_PER_MS ? 0 : next,
  };
}
