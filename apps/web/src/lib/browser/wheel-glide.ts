/**
 * Turns the steps of a mouse wheel into motion. A wheel reports a whole notch at once, about 100 px, and the runtime's
 * Chromium applies injected scrolling at once, so a page would jump per notch, some fifteen times a second. Desktop
 * browsers hide this by animating each notch; here the notch is paid out over the next refreshes instead.
 */

/** Time in which two thirds of what is left is paid out. */
const GLIDE_MS = 35;
const REFRESH_MS = 1_000 / 60;
/** Less than this is not worth another message. */
const REMAINDER_PX = 2;

export interface WheelDelta {
  readonly x: number;
  readonly y: number;
}

export interface WheelGlide {
  readonly add: (delta: WheelDelta, glides: boolean) => void;
  /** What to scroll in the refresh at `now`, or `null` when nothing is left. */
  readonly step: (now: number) => WheelDelta | null;
  /** Everything left, at once, for input that must land after it. */
  readonly finish: () => WheelDelta | null;
  readonly pending: () => boolean;
}

export function createWheelGlide(): WheelGlide {
  let direct = { x: 0, y: 0 };
  let gliding = { x: 0, y: 0 };
  let lastStepAt: number | null = null;

  const pending = () => direct.x !== 0 || direct.y !== 0 || gliding.x !== 0 || gliding.y !== 0;
  const pay = (glide: WheelDelta): WheelDelta | null => {
    const paid = { x: direct.x + glide.x, y: direct.y + glide.y };
    direct = { x: 0, y: 0 };
    gliding = { x: gliding.x - glide.x, y: gliding.y - glide.y };
    return paid.x === 0 && paid.y === 0 ? null : paid;
  };

  return {
    add: (delta, glides) => {
      const into = glides ? gliding : direct;
      into.x += delta.x;
      into.y += delta.y;
    },
    step: (now) => {
      const elapsed = lastStepAt === null ? REFRESH_MS : Math.max(1, now - lastStepAt);
      const share = 1 - Math.exp(-elapsed / GLIDE_MS);
      const part = (left: number) =>
        Math.abs(left) <= REMAINDER_PX
          ? left
          : Math.sign(left) * Math.max(1, Math.round(Math.abs(left) * share));
      const paid = pay({ x: part(gliding.x), y: part(gliding.y) });
      lastStepAt = pending() ? now : null;
      return paid;
    },
    finish: () => {
      lastStepAt = null;
      return pay(gliding);
    },
    pending,
  };
}

/** Whether an event is a notch of a mouse wheel rather than the fine steps of a trackpad. */
export function isWheelNotch(event: {
  readonly deltaMode: number;
  readonly deltaX: number;
  readonly deltaY: number;
  /** Non-standard: 120 a notch for a wheel, and three times the delta for a trackpad. */
  readonly wheelDeltaX?: number;
  readonly wheelDeltaY?: number;
}): boolean {
  if (event.deltaMode !== 0) return true;
  const isNotch = (delta: number, wheelDelta = 0) =>
    wheelDelta !== 0 && wheelDelta % 120 === 0 && Math.abs(wheelDelta) !== Math.abs(delta) * 3;
  return isNotch(event.deltaY, event.wheelDeltaY) || isNotch(event.deltaX, event.wheelDeltaX);
}
