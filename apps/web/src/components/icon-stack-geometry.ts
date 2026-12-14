import { CRAFT_SETTLE } from '../lib/motion.js';

/**
 * Pure geometry and choreography for `IconStack`: where each card rests in the
 * Diagonal Fan, and the keyframes a card runs when the stack's order changes.
 * Also where the corner badge cuts its ring out of the cards.
 * Kept free of React and the DOM so the poses and the swap can be tested.
 */

export interface StackPose {
  readonly x: number;
  readonly y: number;
  readonly scale: number;
  readonly rotate: number;
  readonly z: number;
}

/** Most cards a stack shows; the rest stay off the stack with no count badge. */
export const STACK_MAX = 3;

const CENTERED: StackPose = { x: 0, y: 0, scale: 1, rotate: 0, z: 3 };

/** Front card leans left, back cards fan up and to the right. */
const FAN: readonly [StackPose, StackPose, StackPose] = [
  { x: -2, y: 1.5, scale: 1, rotate: -3, z: 3 },
  { x: 2, y: -1, scale: 0.9, rotate: 6, z: 2 },
  { x: 5, y: -3.5, scale: 0.8, rotate: 13, z: 1 },
];

/** The resting pose of the card at `depth` in a stack of `total` cards. */
export function stackPose(depth: number, total: number): StackPose {
  if (total <= 1) {
    return CENTERED;
  }
  return FAN[Math.min(depth, FAN.length - 1)]!;
}

export function poseTransform(pose: Omit<StackPose, 'z'>): string {
  return `translate(${pose.x}px, ${pose.y}px) scale(${pose.scale}) rotate(${pose.rotate}deg)`;
}

export type CardRole = 'promoted' | 'demoted' | 'entering' | 'reseated';

export interface CardMotion {
  readonly role: CardRole;
  readonly keyframes: readonly Keyframe[];
  readonly durationMs: number;
}

/**
 * The motion for one card moving from `previous` order to `next` order, or
 * `null` when it already rests where it was. The promoted card (new front)
 * lifts, overshoots by ~7% and settles back through ~1.5% under; the card it
 * displaced dips gently into its new depth; every other card that moved, or
 * newly joined, glides to its pose.
 */
export function cardMotion(
  id: number,
  previous: readonly number[],
  next: readonly number[],
): CardMotion | null {
  const depth = next.indexOf(id);
  if (depth < 0) {
    return null;
  }
  const target = stackPose(depth, next.length);
  const oldDepth = previous.indexOf(id);
  const fromPose =
    oldDepth < 0
      ? { x: target.x + 4, y: target.y - 5, scale: 0.72, rotate: target.rotate + 8 }
      : stackPose(oldDepth, previous.length);
  if (oldDepth >= 0 && poseTransform(fromPose) === poseTransform(target)) {
    return null;
  }

  const topChanged = previous[0] !== undefined && previous[0] !== next[0];
  const { durationMs } = CRAFT_SETTLE;

  if (topChanged && depth === 0 && oldDepth >= 0) {
    const peak = {
      x: target.x - 4,
      y: target.y - 5.5,
      scale: 1.07,
      rotate: target.rotate - 4,
    };
    const settle = {
      x: target.x + 0.8,
      y: target.y + 1,
      scale: 0.985,
      rotate: target.rotate + 1.2,
    };
    return {
      role: 'promoted',
      durationMs,
      keyframes: [
        { transform: poseTransform(fromPose), offset: 0 },
        { transform: poseTransform(peak), offset: 0.36 },
        { transform: poseTransform(settle), offset: 0.72 },
        { transform: poseTransform(target), offset: 1 },
      ],
    };
  }

  if (topChanged && id === previous[0]) {
    const dip = {
      x: target.x + 2,
      y: target.y - 1.5,
      scale: target.scale * 0.96,
      rotate: target.rotate + 2.5,
    };
    return {
      role: 'demoted',
      durationMs: Math.round(durationMs * CRAFT_SETTLE.demotedScale),
      keyframes: [
        { transform: poseTransform(fromPose), offset: 0 },
        { transform: poseTransform(dip), offset: 0.58 },
        { transform: poseTransform(target), offset: 1 },
      ],
    };
  }

  return {
    role: oldDepth < 0 ? 'entering' : 'reseated',
    durationMs: Math.round(durationMs * CRAFT_SETTLE.reseatScale),
    keyframes: [{ transform: poseTransform(fromPose) }, { transform: poseTransform(target) }],
  };
}

/**
 * The cutout ring under a corner badge: a transparent hole one ring-width wider
 * than the dot, centred where the badge lands (1px past the corner, 3.5px
 * radius). It is a real hole rather than a painted ring, so it reads correctly
 * over translucent headers, hover washes and the selected lift alike. Apply it
 * to the badged layer only, never to the badge.
 */
export function attentionBadgeCutout(inset = 0): string {
  const center = `calc(100% - ${inset + 2.5}px)`;
  return `radial-gradient(circle at ${center} ${center}, transparent 4.75px, black 5.25px)`;
}

/** Inline CSS mask properties applying {@link attentionBadgeCutout} to a badged layer. */
export function attentionBadgeMaskStyle(inset = 0) {
  const cutout = attentionBadgeCutout(inset);
  return {
    maskImage: cutout,
    WebkitMaskImage: cutout,
    maskRepeat: 'no-repeat',
    WebkitMaskRepeat: 'no-repeat',
  } as const;
}
