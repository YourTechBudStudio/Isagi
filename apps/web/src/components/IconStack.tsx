import { useReducedMotion } from 'motion/react';
import { useLayoutEffect, useRef, type CSSProperties } from 'react';

import { CRAFT_SETTLE } from '../lib/motion.js';
import { TOOL_LABELS, type StackItem } from '../lib/workspace/surface-presentation.js';
import type { AttentionState } from '../lib/workspace/types.js';
import { AttentionDot } from './AttentionDot.js';
import {
  attentionBadgeCutout,
  cardMotion,
  poseTransform,
  STACK_MAX,
  stackPose,
  type StackPose,
} from './icon-stack-geometry.js';
import { EmptyToolTile, ToolIconTile, type TileDepth } from './ToolIcons.js';

/** How far the cards layer reaches past the slot, so the fan never leaves the mask's box. */
const LAYER_BLEED = 8;

const SLOT_CLASS = {
  /** Room for the Diagonal Fan's up-and-right peek beside a row's label. */
  stack: 'w-6.5 h-6',
  /** A lone tile, as in a pane header. */
  tile: 'size-5',
} as const;

/**
 * A surface's (or a collapsed worktree's) tools as up to three stacked tiles:
 * the most recently used in front, the rest fanning up and to the right behind
 * it. Cards are keyed by pane id, so promoting a pane moves the same card to the
 * front with the Crisp Spring Settle instead of remounting it. The first render
 * never animates; neither does a static stack (`animated={false}`) or a user who
 * prefers reduced motion — those snap straight to the resting poses.
 *
 * With `showAttentionBadge`, a non-idle `attention` pins a corner badge to the
 * bottom right and cuts a ring-shaped hole out of the cards beneath it.
 */
export function IconStack({
  items,
  attention = 'idle',
  showAttentionBadge = false,
  animated = true,
  size = 'stack',
  className = '',
}: {
  readonly items: readonly StackItem[];
  readonly attention?: AttentionState | undefined;
  readonly showAttentionBadge?: boolean;
  readonly animated?: boolean;
  readonly size?: keyof typeof SLOT_CLASS;
  readonly className?: string;
}) {
  const visible = items.slice(0, STACK_MAX);
  const badged = showAttentionBadge && attention !== 'idle';
  const label =
    visible.length === 0 ? 'No sessions' : visible.map((item) => TOOL_LABELS[item.tool]).join(', ');

  const cards = useRef(new Map<number, HTMLSpanElement>());
  const previousOrder = useRef<readonly number[] | null>(null);
  const reducedMotion = useReducedMotion() ?? false;
  const orderKey = visible.map((item) => item.id).join(',');

  useLayoutEffect(() => {
    const next = orderKey === '' ? [] : orderKey.split(',').map(Number);
    const previous = previousOrder.current;
    previousOrder.current = next;
    if (previous === null || !animated || reducedMotion) {
      return;
    }
    for (const id of next) {
      const element = cards.current.get(id);
      const motion = cardMotion(id, previous, next);
      if (!element || !motion || typeof element.animate !== 'function') {
        continue;
      }
      for (const running of element.getAnimations()) {
        running.cancel();
      }
      // No fill: the card's own style already holds the resting pose, so the
      // animation hands over to it exactly when it ends.
      element.animate([...motion.keyframes], {
        duration: motion.durationMs,
        easing: CRAFT_SETTLE.easing,
      });
    }
  }, [orderKey, animated, reducedMotion]);

  const cutout = badged ? attentionBadgeCutout(LAYER_BLEED) : undefined;
  const layerStyle: CSSProperties = {
    inset: -LAYER_BLEED,
    ...(cutout && {
      maskImage: cutout,
      WebkitMaskImage: cutout,
      maskRepeat: 'no-repeat',
      WebkitMaskRepeat: 'no-repeat',
    }),
  };

  return (
    <span
      data-icon-stack={visible.length}
      className={`relative inline-flex flex-none ${SLOT_CLASS[size]} ${className}`}
    >
      {/* The badge is a sibling, not a child: inside an `img` role its own label would be lost. */}
      <span
        role="img"
        aria-label={label}
        data-stack-cards
        className="pointer-events-none absolute"
        style={layerStyle}
      >
        {visible.length === 0 ? (
          <EmptyToolTile className="absolute top-1/2 left-1/2 -mt-2.5 -ml-2.5" />
        ) : (
          visible.map((item, depth) => {
            const pose = stackPose(depth, visible.length);
            return (
              <ToolIconTile
                key={item.id}
                ref={(element) => {
                  if (element) cards.current.set(item.id, element);
                  else cards.current.delete(item.id);
                }}
                tool={item.tool}
                depth={depth as TileDepth}
                decorative
                className="absolute top-1/2 left-1/2 -mt-2.5 -ml-2.5"
                style={cardStyle(pose)}
              />
            );
          })
        )}
      </span>
      {showAttentionBadge ? <AttentionDot state={attention} variant="badge" /> : null}
    </span>
  );
}

function cardStyle(pose: StackPose): CSSProperties {
  return { transform: poseTransform(pose), zIndex: pose.z };
}
