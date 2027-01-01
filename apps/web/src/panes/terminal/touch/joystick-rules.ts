/**
 * What a thumb on the joystick means, without any drawing or timers of its own. The component feeds
 * in pointer events and the repeat timer's ticks, and performs the effects it gets back.
 *
 * Arrows are forgiving, Enter is not: Enter can approve a command, so it needs a short press on the
 * middle that never moved and never sent an arrow.
 */
import type { TerminalArrow } from '../../../lib/workspace/terminal-presentation/terminal-keys.js';

/** How far from where the thumb landed a push becomes a direction. */
const PUSH_PX = 14;
/** More travel than this is no longer a press. */
const PRESS_SLOP_PX = 8;
/** Pushing this far repeats faster. */
const FAR_PX = 52;
/** A press that starts this far from the centre is on an edge, and means that arrow. */
const MIDDLE_RADIUS_PX = 13;
/** A press held longer is a thumb resting, not an Enter. */
const PRESS_MAX_MS = 500;

export const REPEAT_DELAY_MS = 340;
export const REPEAT_MS = 130;
export const REPEAT_FAR_MS = 65;

interface Point {
  readonly x: number;
  readonly y: number;
}

export interface JoystickTouch {
  readonly start: Point;
  /** Where the thumb landed relative to the joystick's centre. */
  readonly fromCentre: Point;
  readonly startedAt: number;
  readonly direction: TerminalArrow | null;
  readonly moved: boolean;
  readonly far: boolean;
  readonly stepped: boolean;
}

export type JoystickState = JoystickTouch | null;

export type JoystickEvent =
  | { readonly type: 'press'; readonly at: number; readonly point: Point; readonly centre: Point }
  | { readonly type: 'move'; readonly point: Point }
  | { readonly type: 'repeat' }
  | { readonly type: 'release'; readonly at: number }
  /** The gesture was taken away: pointer cancelled, page hidden, pane changed, connection lost. */
  | { readonly type: 'cancel' };

export type JoystickEffect =
  | { readonly type: 'arrow'; readonly direction: TerminalArrow }
  | { readonly type: 'enter' }
  /** Replaces any repeat already scheduled. */
  | { readonly type: 'schedule-repeat'; readonly ms: number }
  | { readonly type: 'stop-repeat' };

export interface JoystickStep {
  readonly state: JoystickState;
  readonly effects: readonly JoystickEffect[];
}

export function stepJoystick(state: JoystickState, event: JoystickEvent): JoystickStep {
  if (event.type === 'press') {
    // A second finger never takes over from the first.
    if (state !== null) return { state, effects: [] };
    return {
      state: {
        start: event.point,
        fromCentre: { x: event.point.x - event.centre.x, y: event.point.y - event.centre.y },
        startedAt: event.at,
        direction: null,
        moved: false,
        far: false,
        stepped: false,
      },
      effects: [],
    };
  }
  if (state === null) return { state, effects: [] };

  switch (event.type) {
    case 'move': {
      const dx = event.point.x - state.start.x;
      const dy = event.point.y - state.start.y;
      const distance = Math.hypot(dx, dy);
      const direction = distance < PUSH_PX ? null : directionOf(dx, dy);
      const next: JoystickTouch = {
        ...state,
        direction,
        moved: state.moved || distance > PRESS_SLOP_PX,
        far: distance > FAR_PX,
        stepped: state.stepped || direction !== null,
      };
      if (direction === state.direction) return { state: next, effects: [] };
      return {
        state: next,
        effects:
          direction === null
            ? [{ type: 'stop-repeat' }]
            : [
                { type: 'arrow', direction },
                { type: 'schedule-repeat', ms: REPEAT_DELAY_MS },
              ],
      };
    }
    case 'repeat':
      if (state.direction === null) return { state, effects: [] };
      return {
        state,
        effects: [
          { type: 'arrow', direction: state.direction },
          { type: 'schedule-repeat', ms: state.far ? REPEAT_FAR_MS : REPEAT_MS },
        ],
      };
    case 'cancel':
      return { state: null, effects: [{ type: 'stop-repeat' }] };
    case 'release': {
      const effects: JoystickEffect[] = [{ type: 'stop-repeat' }];
      if (!state.stepped && !state.moved) {
        const { x, y } = state.fromCentre;
        if (Math.hypot(x, y) > MIDDLE_RADIUS_PX) {
          effects.push({ type: 'arrow', direction: directionOf(x, y) });
        } else if (event.at - state.startedAt <= PRESS_MAX_MS) {
          effects.push({ type: 'enter' });
        }
      }
      return { state: null, effects };
    }
  }
}

function directionOf(dx: number, dy: number): TerminalArrow {
  if (Math.abs(dx) > Math.abs(dy)) return dx > 0 ? 'right' : 'left';
  return dy > 0 ? 'down' : 'up';
}
