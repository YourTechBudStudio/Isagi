export interface VerticalSplitterProps {
  readonly label: string;
  readonly title?: string | undefined;
  /** The controlled height in pixels, and its range. */
  readonly value: number;
  readonly min: number;
  readonly max: number;
  /** Which way the sized area grows from the handle: `up` sizes what is below it, `down` above. */
  readonly grows: 'up' | 'down';
  /** The height that puts the handle under a pointer at this `clientY`. */
  readonly valueAt: (clientY: number) => number;
  /** Asks for a height; the owner clamps it. */
  readonly onChange: (value: number) => void;
  /** Double-click, where the owner has a default to return to. */
  readonly onReset?: (() => void) | undefined;
  readonly className: string;
  readonly gripClassName: string;
}

/**
 * A horizontal handle that resizes the area above or below it by drag or keyboard: arrows move the
 * handle (Shift for a larger step), Home and End send it to its highest and lowest position. It
 * holds no state and never re-renders on its own press or release, so a double-click always lands on
 * the same element; style the drag with `:active`, which pointer capture keeps on.
 */
export function VerticalSplitter({
  label,
  title,
  value,
  min,
  max,
  grows,
  valueAt,
  onChange,
  onReset,
  className,
  gripClassName,
}: VerticalSplitterProps) {
  const up = grows === 'up' ? 1 : -1;
  return (
    <div
      role="slider"
      tabIndex={0}
      aria-label={label}
      title={title}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={Math.round(value)}
      aria-orientation="vertical"
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          onChange(valueAt(event.clientY));
        }
      }}
      onDoubleClick={onReset}
      onKeyDown={(event) => {
        const step = event.shiftKey ? 64 : 16;
        if (event.key === 'ArrowUp') onChange(value + up * step);
        else if (event.key === 'ArrowDown') onChange(value - up * step);
        else if (event.key === 'Home') onChange(grows === 'up' ? max : min);
        else if (event.key === 'End') onChange(grows === 'up' ? min : max);
        else return;
        event.preventDefault();
      }}
      className={className}
    >
      <span aria-hidden className={gripClassName} />
    </div>
  );
}
