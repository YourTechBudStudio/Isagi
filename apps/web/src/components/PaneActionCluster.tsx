import { PanelBottom, PanelRight, Trash2 } from 'lucide-react';
import type { ReactNode } from 'react';

import { Tooltip } from './Tooltip.js';

/**
 * Quiet pane action affordances docked in the pane header: low-contrast at rest
 * and full contrast when the pane is hovered or focused. Callers keep ownership
 * of focus and command dispatch; this component is only chrome.
 *
 * While `deletePending` is set the cluster pins to full opacity, every button
 * goes inert, and the same sweep the command palette uses runs along the bottom
 * edge in the danger tone. That also gives `Cmd+W` — which has no affordance of
 * its own — somewhere visible to report from.
 *
 * A pane may add `leadingActions` before the split buttons (an agent pane's
 * GUI ↔ TUI switch and its Fluidcast toggle). `pressed` lights one; while any is
 * `pending` the cluster pins to full opacity, goes inert and sweeps in the
 * neutral tone, as for a delete, and the pending button stays lit while the
 * others recede.
 */
export interface PaneLeadingAction {
  readonly label: string;
  readonly icon: ReactNode;
  readonly pressed: boolean;
  readonly pending: boolean;
  readonly onClick: () => void;
}

export function PaneActionCluster({
  leadingActions = [],
  onSplitRight,
  onSplitDown,
  onDelete,
  disabled = false,
  deletePending = false,
  className = '',
}: {
  leadingActions?: readonly PaneLeadingAction[] | undefined;
  onSplitRight: () => void;
  onSplitDown: () => void;
  onDelete: () => void;
  /** Inert because a delete owned elsewhere is running against this pane. */
  disabled?: boolean;
  /** This cluster started the delete, so it carries the running indicator. */
  deletePending?: boolean;
  className?: string;
}) {
  const actionPending = leadingActions.some((action) => action.pending);
  const inert = disabled || deletePending || actionPending;
  const pinned = deletePending || actionPending;

  return (
    <div
      data-pane-action-cluster
      className={`relative flex flex-none items-center gap-px overflow-hidden rounded-sm py-0.5 transition-opacity duration-micro ease-expo group-focus-within:opacity-100 group-hover:opacity-100 focus-within:opacity-100 @[220px]:gap-0.5 ${
        pinned ? 'opacity-100' : 'opacity-70'
      } ${className}`}
    >
      {leadingActions.map((action) => (
        <PaneActionButton
          key={action.label}
          label={action.label}
          pressed={action.pressed}
          disabled={inert}
          dimWhenDisabled={!action.pending}
          onClick={action.onClick}
        >
          {action.icon}
        </PaneActionButton>
      ))}
      {leadingActions.length > 0 && (
        <span aria-hidden className="mx-1 hidden h-3.5 w-px bg-line/30 @[220px]:block" />
      )}
      <PaneActionButton label="Split pane right" disabled={inert} onClick={onSplitRight}>
        <PanelRight size={13} />
      </PaneActionButton>
      <PaneActionButton label="Split pane down" disabled={inert} onClick={onSplitDown}>
        <PanelBottom size={13} />
      </PaneActionButton>
      {/* The button you pressed stays lit while the other two recede. */}
      <PaneActionButton
        label="Delete pane"
        danger
        disabled={inert}
        dimWhenDisabled={!deletePending}
        onClick={onDelete}
      >
        <Trash2 size={13} className={deletePending ? 'text-error' : ''} />
      </PaneActionButton>
      {deletePending && (
        <span aria-hidden className="command-sweep command-sweep-danger command-sweep-pinned" />
      )}
      {actionPending && !deletePending && (
        <span aria-hidden className="command-sweep command-sweep-pinned" />
      )}
    </div>
  );
}

function PaneActionButton({
  label,
  pressed,
  danger = false,
  disabled = false,
  dimWhenDisabled = true,
  onClick,
  children,
}: {
  label: string;
  /** Set only on a toggle; lit with the hover treatment while pressed. */
  pressed?: boolean | undefined;
  danger?: boolean;
  disabled?: boolean;
  dimWhenDisabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Tooltip label={label} side="bottom">
      <button
        type="button"
        aria-label={label}
        aria-pressed={pressed}
        disabled={disabled}
        onClick={onClick}
        className={`grid size-5 place-items-center rounded-sm border @[220px]:size-6 ${
          pressed ? 'border-blue/30 bg-blue/10 text-blue' : 'border-transparent text-fg-subtle'
        } transition duration-micro ease-expo focus-visible:opacity-100 disabled:cursor-default ${
          danger
            ? 'enabled:hover:border-error/40 enabled:hover:bg-error/12 enabled:hover:text-error'
            : 'enabled:hover:border-blue/30 enabled:hover:bg-blue/10 enabled:hover:text-blue'
        } ${dimWhenDisabled ? 'disabled:opacity-40' : ''}`}
      >
        {children}
      </button>
    </Tooltip>
  );
}
