import type { MouseEvent, ReactNode } from 'react';

import { Tooltip } from '../../components/Tooltip.js';

/** An icon button of the browser pane's toolbar and DevTools title row. */
export function ToolButton({
  label,
  hint = label,
  pressed,
  disabled = false,
  onClick,
  children,
}: {
  readonly label: string;
  /** The tooltip, when it says more than the button's name. */
  readonly hint?: string;
  readonly pressed?: boolean;
  readonly disabled?: boolean;
  readonly onClick: (event: MouseEvent<HTMLButtonElement>) => void;
  readonly children: ReactNode;
}) {
  return (
    <Tooltip label={hint}>
      <button
        type="button"
        aria-label={label}
        aria-pressed={pressed}
        disabled={disabled}
        onClick={onClick}
        className="grid size-6 phone:size-11 flex-none place-items-center rounded-sm text-fg-muted transition duration-micro ease-expo enabled:hover:bg-tint/8 enabled:hover:text-fg disabled:opacity-35 aria-pressed:bg-blue/10 aria-pressed:text-blue"
      >
        {children}
      </button>
    </Tooltip>
  );
}
