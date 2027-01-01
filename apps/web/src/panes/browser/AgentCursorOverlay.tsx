import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { useState } from 'react';

import type { BrowserAgentCursorButton } from '@isagi/shared/contracts';

import type { BrowserStreamAgentCursorMessage } from '../../lib/browser/stream-client.js';
import { EASE_EXPO, uiTransition } from '../../lib/motion.js';

const GLIDE_S = 0.32;
/** When the glide has all but landed: expo-out covers most of its distance early. */
const LANDS_S = GLIDE_S * 0.55;
const WAKE_PX = 28;
/** Undoes the scale of a page that is drawn through a transform, as a phone does. */
const COUNTER_SCALE = 'var(--agent-cursor-scale, 1)';

const INK = 'var(--agent-cursor-ink)';
const RIM = 'var(--agent-cursor-rim)';
const WAKE = 'var(--agent-cursor-wake)';

interface Point {
  readonly x: number;
  readonly y: number;
}

interface Size {
  readonly width: number;
  readonly height: number;
}

/**
 * The agent's pointer, drawn over the stream inside the canvas's own box. It keeps one size however far the page is
 * scaled down, and carries no accent: the page underneath can be any color, and the pane already says who is in control.
 */
export function AgentCursorOverlay({
  cursor,
  viewport,
  box,
}: {
  /** `null` while no agent is driving. */
  readonly cursor: BrowserStreamAgentCursorMessage | null;
  /** The page's size, which the cursor's position is measured in. */
  readonly viewport: Size | null;
  /** The size the page is drawn at. */
  readonly box: Size | null;
}) {
  const shown =
    cursor?.visible && viewport && viewport.width > 0 && viewport.height > 0 && box !== null;
  return (
    <AnimatePresence>
      {shown ? (
        <AgentCursor
          key="cursor"
          cursor={cursor}
          toBox={(point) => ({
            x: (point.x / viewport.width) * box.width,
            y: (point.y / viewport.height) * box.height,
          })}
        />
      ) : null}
    </AnimatePresence>
  );
}

function AgentCursor({
  cursor,
  toBox,
}: {
  readonly cursor: BrowserStreamAgentCursorMessage;
  readonly toBox: (point: Point) => Point;
}) {
  const reduced = useReducedMotion() === true;
  // A cursor that first appears with a press shows that press; one joined halfway does not replay an old one.
  const [track, setTrack] = useState(() => ({
    at: { x: cursor.x, y: cursor.y },
    from: null as Point | null,
    moves: 0,
    clickSeq: cursor.clickSeq,
    click: cursor.action === 'down' ? clickOf(cursor) : null,
  }));
  const moved = cursor.x !== track.at.x || cursor.y !== track.at.y;
  const clicked = cursor.clickSeq !== track.clickSeq;
  if (moved || clicked) {
    setTrack({
      at: { x: cursor.x, y: cursor.y },
      from: moved ? track.at : track.from,
      moves: track.moves + (moved ? 1 : 0),
      clickSeq: cursor.clickSeq,
      click: clicked ? clickOf(cursor) : track.click,
    });
  }

  const to = toBox(track.at);
  const { click } = track;
  return (
    <motion.div
      aria-hidden="true"
      data-browser-agent-cursor
      className="pointer-events-none absolute inset-0 z-10 overflow-hidden"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={reduced ? { duration: 0 } : uiTransition}
    >
      {!reduced && track.from ? (
        <Wake key={`wake-${track.moves}`} from={toBox(track.from)} to={to} />
      ) : null}
      {!reduced && click ? (
        <ClickMark key={`click-${click.seq}`} button={click.button} at={toBox(click.at)} />
      ) : null}
      <motion.div
        data-browser-agent-cursor-tip
        className="absolute top-0 left-0"
        initial={false}
        animate={{ x: to.x, y: to.y }}
        transition={reduced ? { duration: 0 } : { duration: GLIDE_S, ease: EASE_EXPO }}
      >
        <motion.div
          // Presses down as it lands, the way a finger would.
          key={click?.seq ?? 'unpressed'}
          className="origin-top-left"
          initial={{ scale: 1 }}
          animate={reduced || !click ? { scale: 1 } : { scale: [1, 1, 0.78, 1] }}
          transition={{ duration: 0.5, times: [0, 0.34, 0.5, 1], ease: 'easeOut' }}
        >
          <div className="origin-top-left" style={{ scale: COUNTER_SCALE }}>
            <InkArrow />
          </div>
        </motion.div>
      </motion.div>
    </motion.div>
  );
}

const clickOf = (cursor: BrowserStreamAgentCursorMessage) => ({
  seq: cursor.clickSeq,
  button: cursor.button ?? ('left' as const),
  at: { x: cursor.x, y: cursor.y },
});

const ARROW = 'M3.2 3.2 L19.4 9.3 L12 12 L9.3 19.4 Z';

/** A plain swept dart: no tail, softly rounded corners, tip exactly on the point. */
function InkArrow() {
  return (
    <svg
      width="24"
      height="24"
      viewBox="0 0 24 24"
      className="-mt-0.5 -ml-0.5 block overflow-visible"
      style={{ filter: 'drop-shadow(0 3px 5px var(--agent-cursor-shadow))' }}
    >
      <path
        d={ARROW}
        style={{ fill: INK, stroke: RIM }}
        strokeWidth="3.6"
        strokeLinejoin="round"
        paintOrder="stroke"
      />
      <path d={ARROW} style={{ fill: INK, stroke: INK }} strokeWidth="1.2" strokeLinejoin="round" />
    </svg>
  );
}

/** A hint of direction behind the cursor as it lands: short and faint, never the whole path. */
function Wake({ from, to }: { readonly from: Point; readonly to: Point }) {
  const length = Math.hypot(to.x - from.x, to.y - from.y);
  if (length < WAKE_PX * 2) return null;
  const angle = Math.atan2(to.y - from.y, to.x - from.x);
  return (
    <span
      className="absolute"
      style={{
        left: to.x - WAKE_PX,
        top: to.y - 1,
        width: WAKE_PX,
        height: 2,
        transformOrigin: '100% 50%',
        scale: COUNTER_SCALE,
        transform: `rotate(${angle}rad)`,
      }}
    >
      <motion.span
        className="block size-full origin-right"
        style={{
          background: `linear-gradient(to right, transparent, ${WAKE})`,
          clipPath: 'polygon(0 50%, 100% 0, 100% 100%)',
        }}
        initial={{ opacity: 0, scaleX: 1 }}
        animate={{ opacity: [0, 0.3, 0], scaleX: [1, 1, 0] }}
        transition={{ duration: 0.34, delay: 0.06, times: [0, 0.25, 1], ease: 'easeOut' }}
      />
    </span>
  );
}

/** One thin ring, or two for a right click, so the count tells them apart and not a color. */
function ClickMark({
  button,
  at,
}: {
  readonly button: BrowserAgentCursorButton;
  readonly at: Point;
}) {
  const sizes = button === 'right' ? [30, 54] : [38];
  const marks = sizes.map((size, index) => (
    <motion.span
      key={size}
      data-browser-agent-click={button}
      className="absolute rounded-full"
      style={{
        left: -size / 2,
        top: -size / 2,
        width: size,
        height: size,
        border: `1.5px solid ${INK}`,
        boxShadow: `0 0 0 1px ${RIM}, inset 0 0 0 1px ${RIM}`,
      }}
      initial={{ opacity: 0, scale: 0.25 }}
      animate={{ opacity: [0, 0.9, 0], scale: [0.25, 0.8, 1] }}
      transition={{
        duration: 0.6,
        delay: LANDS_S + index * 0.07,
        ease: 'easeOut',
        times: [0, 0.35, 1],
      }}
    />
  ));
  return (
    <span className="absolute" style={{ left: at.x, top: at.y, scale: COUNTER_SCALE }}>
      {marks}
    </span>
  );
}
