import { useReducedMotion } from 'motion/react';
import { useCallback, useEffect, useRef, useState, type PointerEvent } from 'react';

import { terminalTouchCopy } from '../../../copy/index.js';
import type { TerminalArrow } from '../../../lib/workspace/terminal-presentation/terminal-keys.js';
import { stepJoystick, type JoystickEvent, type JoystickState } from './joystick-rules.js';

const NUB_TRAVEL_PX = 11;
/** The lit arrow stays a moment after a tap, or it would never be seen. */
const LIT_MS = 120;

/**
 * Arrows and Enter under one thumb. The rules are in `joystick-rules.ts`; this draws it, keeps the
 * repeat timer, and takes the gesture away whenever the thumb can no longer mean it: the pointer is
 * cancelled, the page hides, the pane stops being active, or a key is refused.
 */
export function Joystick({
  active,
  onArrow,
  onEnter,
}: {
  readonly active: boolean;
  /** Returns whether the key was taken; a refused one stops the repeat. */
  readonly onArrow: (direction: TerminalArrow) => boolean;
  readonly onEnter: () => void;
}) {
  const reducedMotion = useReducedMotion() ?? false;
  const padRef = useRef<HTMLDivElement>(null);
  const nubRef = useRef<HTMLSpanElement>(null);
  const stateRef = useRef<JoystickState>(null);
  const repeatRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const handlersRef = useRef({ onArrow, onEnter });
  handlersRef.current = { onArrow, onEnter };
  const [held, setHeld] = useState(false);
  const [lit, setLit] = useState<TerminalArrow | null>(null);

  const dispatch = useCallback((event: JoystickEvent) => {
    const step = stepJoystick(stateRef.current, event);
    stateRef.current = step.state;
    const clearRepeat = () => {
      if (repeatRef.current !== null) clearTimeout(repeatRef.current);
      repeatRef.current = null;
    };
    let refused = false;
    for (const effect of step.effects) {
      switch (effect.type) {
        case 'arrow':
          setLit(effect.direction);
          refused = !handlersRef.current.onArrow(effect.direction);
          if (!refused) navigator.vibrate?.(4);
          break;
        case 'enter':
          handlersRef.current.onEnter();
          navigator.vibrate?.(12);
          break;
        case 'stop-repeat':
          clearRepeat();
          break;
        case 'schedule-repeat':
          clearRepeat();
          if (!refused)
            repeatRef.current = setTimeout(() => dispatch({ type: 'repeat' }), effect.ms);
      }
    }
    if (refused && stateRef.current !== null) return dispatch({ type: 'cancel' });
    setHeld(stateRef.current !== null);
    if (stateRef.current === null && nubRef.current) nubRef.current.style.transform = '';
    if (stateRef.current?.direction == null) {
      const shown = step.effects.some((effect) => effect.type === 'arrow');
      if (shown) setTimeout(() => stateRef.current?.direction == null && setLit(null), LIT_MS);
      else setLit(null);
    }
  }, []);

  useEffect(() => {
    if (!active) dispatch({ type: 'cancel' });
  }, [active, dispatch]);
  useEffect(() => {
    const cancel = () => dispatch({ type: 'cancel' });
    document.addEventListener('visibilitychange', cancel);
    window.addEventListener('pagehide', cancel);
    window.addEventListener('blur', cancel);
    return () => {
      cancel();
      document.removeEventListener('visibilitychange', cancel);
      window.removeEventListener('pagehide', cancel);
      window.removeEventListener('blur', cancel);
    };
  }, [dispatch]);

  const pointerRef = useRef<number | null>(null);
  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    const pad = padRef.current;
    if (!pad || !active || pointerRef.current !== null || event.button !== 0) return;
    pointerRef.current = event.pointerId;
    pad.setPointerCapture(event.pointerId);
    const rect = pad.getBoundingClientRect();
    dispatch({
      type: 'press',
      at: event.timeStamp,
      point: { x: event.clientX, y: event.clientY },
      centre: { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 },
    });
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const touch = stateRef.current;
    if (event.pointerId !== pointerRef.current || touch === null) return;
    const dx = event.clientX - touch.start.x;
    const dy = event.clientY - touch.start.y;
    const reach = Math.min(1, NUB_TRAVEL_PX / (Math.hypot(dx, dy) || 1));
    if (nubRef.current)
      nubRef.current.style.transform = `translate(${dx * reach}px, ${dy * reach}px)`;
    dispatch({ type: 'move', point: { x: event.clientX, y: event.clientY } });
  };
  const end = (event: PointerEvent<HTMLDivElement>, type: 'release' | 'cancel') => {
    if (event.pointerId !== pointerRef.current) return;
    pointerRef.current = null;
    dispatch(type === 'release' ? { type, at: event.timeStamp } : { type });
  };

  return (
    <div
      ref={padRef}
      role="group"
      aria-label={terminalTouchCopy.joystick}
      data-joystick={held ? 'held' : 'idle'}
      data-direction={lit ?? undefined}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(event) => end(event, 'release')}
      onPointerCancel={(event) => end(event, 'cancel')}
      onLostPointerCapture={(event) => end(event, 'cancel')}
      onContextMenu={(event) => event.preventDefault()}
      className={`relative size-13 flex-none origin-[85%_85%] touch-none rounded-full outline outline-1 -outline-offset-1 transition-[scale,background-color] duration-280 ease-expo motion-reduce:transition-none ${
        held ? 'z-1 scale-150 bg-overlay shadow-lift outline-line' : 'bg-tint/7 outline-line/70'
      }`}
    >
      {ARROWS.map(([direction, angle]) => (
        <span
          key={direction}
          aria-hidden
          style={{ transform: `rotate(${angle}deg) translateY(-19px)` }}
          className={`absolute top-1/2 left-1/2 z-1 -mt-0.75 -ml-1 h-1.25 w-2 transition-colors duration-micro [clip-path:polygon(50%_0,100%_100%,0_100%)] ${
            lit === direction ? 'bg-blue' : 'bg-fg-subtle'
          }`}
        />
      ))}
      <span
        ref={nubRef}
        aria-hidden
        className={`absolute inset-3.75 rounded-full border border-(--tile-border) bg-(--tile-bg) shadow-(--tile-shadow) ${
          held || reducedMotion ? '' : 'transition-transform duration-[420ms] ease-craft'
        }`}
      />
    </div>
  );
}

const ARROWS = [
  ['up', 0],
  ['right', 90],
  ['down', 180],
  ['left', 270],
] as const satisfies readonly (readonly [TerminalArrow, number])[];
