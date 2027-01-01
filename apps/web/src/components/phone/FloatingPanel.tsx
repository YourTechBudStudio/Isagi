import type { ButtonHTMLAttributes, ReactNode } from 'react';

/**
 * Keeps whatever has keyboard focus focused through a press inside the panels: pressing a control
 * must neither close an open keyboard nor open a closed one. A text field still takes focus.
 */
function keepKeyboardFocus(event: {
  readonly target: EventTarget;
  readonly preventDefault: () => void;
}) {
  if (!(event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement))
    event.preventDefault();
}

/**
 * A row of panels floating over the bottom of a pane, with an optional row that rises above them.
 * It knows nothing about what the pane is; the pane leaves `FLOATING_PANELS_RESERVE_PX` clear. Only
 * the panels themselves take touches, never the space between them.
 */
export function FloatingPanels({
  raised,
  children,
}: {
  readonly raised?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <div
      data-floating-panels
      className="pointer-events-none absolute inset-x-2 bottom-2 z-10 select-none"
      onMouseDown={keepKeyboardFocus}
    >
      {raised}
      <div className="flex justify-between gap-2">{children}</div>
    </div>
  );
}

const surface =
  'pointer-events-auto rounded-[18px] bg-overlay shadow-soft outline outline-1 -outline-offset-1 outline-line/60';

export function FloatingPanel({
  className = '',
  ...props
}: {
  readonly className?: string | undefined;
  readonly children: ReactNode;
} & Omit<React.HTMLAttributes<HTMLDivElement>, 'className' | 'children'>) {
  return <div className={`${surface} h-14 p-1.5 ${className}`} {...props} />;
}

/** The row above the panels. Stays mounted while closed, so what it holds survives. */
export function RaisedPanel({
  open,
  children,
}: {
  readonly open: boolean;
  readonly children: ReactNode;
}) {
  return (
    <div
      inert={!open}
      className={`absolute inset-x-0 bottom-16 origin-[28px_calc(100%+36px)] ease-expo motion-reduce:transition-none ${
        open
          ? 'visible opacity-100 [transition:transform_320ms_var(--ease-expo),opacity_190ms_var(--ease-expo)]'
          : 'invisible translate-y-5 scale-[.94] opacity-0 [transition:transform_320ms_var(--ease-expo),opacity_190ms_var(--ease-expo),visibility_0s_320ms]'
      }`}
    >
      <div className={surface}>{children}</div>
    </div>
  );
}

/** One 44 px control on a panel. `pressed` or `expanded` shows it held. */
export function FloatingPanelButton({
  label,
  pressed,
  expanded,
  children,
  ...props
}: {
  readonly label: string;
  readonly pressed?: boolean | undefined;
  readonly expanded?: boolean | undefined;
  readonly children: ReactNode;
} & Pick<ButtonHTMLAttributes<HTMLButtonElement>, 'onClick' | 'disabled'>) {
  const held = pressed === true || expanded === true;
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={pressed}
      aria-expanded={expanded}
      className={`grid h-11 min-w-11 flex-none place-items-center rounded-[11px] px-2.25 font-mono text-[13.5px] font-medium transition-[background-color,color,scale] duration-micro active:scale-95 disabled:opacity-40 motion-reduce:transition-none ${
        held ? 'bg-blue/20 text-blue' : 'text-fg-muted active:bg-tint/11 active:text-fg'
      }`}
      {...props}
    >
      {children}
    </button>
  );
}
