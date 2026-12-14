// Throwaway preview of the PaneActionCluster change Issue #108 needs: `leadingAction` generalized to
// `leadingActions` (GUI ↔ TUI plus Fluidcast) with the real cluster's geometry, hover reveal and
// pending sweep. The real component in components/PaneActionCluster.tsx stays untouched.
import { PanelBottom, PanelRight, Trash2 } from 'lucide-react';
import type { ReactNode } from 'react';

import { Tooltip } from '../../components/Tooltip.js';

export interface MockLeadingAction {
  readonly label: string;
  readonly icon: ReactNode;
  readonly pressed: boolean;
  readonly onClick: () => void;
}

export function MockPaneActionCluster({
  leadingActions,
}: {
  readonly leadingActions: readonly MockLeadingAction[];
}) {
  return (
    <div
      data-pane-action-cluster
      className="absolute right-2 bottom-2 z-10 flex items-center gap-1 overflow-hidden rounded-sm border border-line/20 bg-elevated/70 p-1 opacity-0 shadow-soft backdrop-blur-sm transition duration-micro ease-expo group-focus-within:opacity-100 group-hover:opacity-100 focus-within:opacity-100"
    >
      {leadingActions.map((action) => (
        <ClusterButton
          key={action.label}
          label={action.label}
          pressed={action.pressed}
          onClick={action.onClick}
        >
          {action.icon}
        </ClusterButton>
      ))}
      <ClusterButton label="Split pane right" onClick={() => undefined}>
        <PanelRight size={13} />
      </ClusterButton>
      <ClusterButton label="Split pane down" onClick={() => undefined}>
        <PanelBottom size={13} />
      </ClusterButton>
      <ClusterButton label="Delete pane" danger onClick={() => undefined}>
        <Trash2 size={13} />
      </ClusterButton>
    </div>
  );
}

function ClusterButton({
  label,
  pressed,
  danger = false,
  onClick,
  children,
}: {
  readonly label: string;
  readonly pressed?: boolean;
  readonly danger?: boolean;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  return (
    <Tooltip label={label} side="left">
      <button
        type="button"
        aria-label={label}
        aria-pressed={pressed}
        onClick={onClick}
        className={`grid size-6 place-items-center rounded-sm border ${
          pressed ? 'border-blue/30 bg-blue/10 text-blue' : 'border-transparent text-fg-subtle'
        } transition duration-micro ease-expo ${
          danger
            ? 'hover:border-error/40 hover:bg-error/12 hover:text-error'
            : 'hover:border-blue/30 hover:bg-blue/10 hover:text-blue'
        }`}
      >
        {children}
      </button>
    </Tooltip>
  );
}
