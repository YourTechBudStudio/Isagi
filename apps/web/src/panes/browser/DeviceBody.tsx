import type { CSSProperties } from 'react';

import type { DeviceFrame } from './device-hardware.js';

/** The shell behind the screen. It reaches past the screen's box, so the page keeps its size. */
export function DeviceBody({
  frame,
  scale,
}: {
  readonly frame: DeviceFrame;
  readonly scale: number;
}) {
  const { hardware, landscape, x, y } = frame;
  const px = (value: number) => value * scale;
  /** Centred in the bezel at one end: the top (left in landscape) or the bottom (right). */
  const atEnd = (end: 'start' | 'finish', long: number, short: number): CSSProperties => {
    const inset = px((hardware.end - short) / 2);
    const middle = `calc(50% - ${px(long) / 2}px)`;
    return landscape
      ? {
          width: px(short),
          height: px(long),
          top: middle,
          [end === 'start' ? 'left' : 'right']: inset,
        }
      : {
          width: px(long),
          height: px(short),
          left: middle,
          [end === 'start' ? 'top' : 'bottom']: inset,
        };
  };
  return (
    <div
      aria-hidden
      className="pointer-events-none absolute"
      style={{ inset: `${-px(y)}px ${-px(x)}px` }}
    >
      {hardware.buttons.map(([edge, from, length]) => {
        const depth = Math.max(2, px(4));
        const position: CSSProperties = landscape
          ? {
              left: px(from),
              width: px(length),
              height: depth,
              [edge === 'right' ? 'top' : 'bottom']: -depth,
            }
          : { top: px(from), height: px(length), width: depth, [edge]: -depth };
        return (
          <span key={`${edge}${from}`} className="absolute rounded-full bg-line" style={position} />
        );
      })}
      <div
        className="absolute inset-0 bg-linear-to-br from-overlay to-canvas shadow-lift ring-1 ring-line ring-inset"
        style={{ borderRadius: px(hardware.bodyRadius) }}
      />
      <span
        className="absolute rounded-full bg-scrim ring-1 ring-line/50"
        style={hardware.camera === 'slit' ? atEnd('start', 60, 5) : atEnd('start', 9, 9)}
      />
      {hardware.homeButton ? (
        <span
          className="absolute rounded-full bg-scrim/30 ring-1 ring-line"
          style={atEnd('finish', 46, 46)}
        />
      ) : null}
    </div>
  );
}
