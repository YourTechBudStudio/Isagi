import type { Transition } from 'motion/react';

/**
 * Shared motion vocabulary. Shell motion — panels, layout, expand/collapse,
 * palettes, highlights — uses this one easing curve and duration ladder so the
 * whole shell feels like one continuous surface: fast start, soft landing,
 * never a spring overshoot. Mirrors the `--ease-expo` / `--duration-*` design
 * tokens.
 *
 * The one bounded exception is the craft micro-spring below, reserved for
 * small tactile objects (icon tiles and their stacks). It never applies to a
 * modal, panel, drawer or layout transition.
 */
export const EASE_EXPO: [number, number, number, number] = [0.16, 1, 0.3, 1];

export const DURATION = {
  micro: 0.11,
  ui: 0.19,
  surface: 0.32,
  room: 0.6,
} as const;

/**
 * Fallback unmount deadline for a room-scale CSS collapse: two animation frames
 * of lead-in plus slack so the timer never beats `transitionend`.
 */
export const ROOM_COLLAPSE_SETTLE_MS = Math.round(DURATION.room * 1000) + 100;

/**
 * Project-level layout hold during a room-scale worktree switch. Derived from
 * {@link ROOM_COLLAPSE_SETTLE_MS} so the hold strictly outlives the collapse
 * unmount.
 */
export const ROOM_LAYOUT_HOLD_MS = ROOM_COLLAPSE_SETTLE_MS + 20;

/** Surface-scale move (expand/collapse, panel). */
export const surfaceTransition: Transition = { duration: DURATION.surface, ease: EASE_EXPO };

/** UI-scale move (highlight slide, crossfade). */
export const uiTransition: Transition = { duration: DURATION.ui, ease: EASE_EXPO };

/** Zen expand/collapse — a deliberate, room-scale morph of the canvas. */
export const zenTransition: Transition = { duration: 0.42, ease: EASE_EXPO };

/**
 * Crisp Spring Settle — the icon-stack focus swap. The promoted card lifts and
 * lands with a ~4% tactile settle; the demoted card dips gently into the back.
 * The overshoot lives in the keyframes, bounded and small; the curve itself is
 * a soft landing.
 */
export const CRAFT_SETTLE = {
  durationMs: 820,
  /** Demoted and re-seated cards finish slightly ahead of the promoted one. */
  demotedScale: 0.94,
  reseatScale: 0.85,
  easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
} as const;

/**
 * Bounded craft micro-spring easing for small tactile objects (icon tiles,
 * collapsed stack peeks, active surface icon tilt). Never applies to panels,
 * modals, drawers or layout transitions. Mirrors `--ease-craft` in `styles.css`.
 */
export const EASE_CRAFT: [number, number, number, number] = [0.22, 1.12, 0.36, 1];

/**
 * A collapsed worktree's icon stack: folds gently down and out on expand,
 * springs back in on collapse with a small bounded overshoot.
 */
export const worktreeStackFoldTransition: Transition = {
  scale: { duration: 0.42, ease: EASE_CRAFT },
  y: { duration: 0.42, ease: EASE_CRAFT },
  opacity: { duration: 0.26, ease: EASE_EXPO },
};
