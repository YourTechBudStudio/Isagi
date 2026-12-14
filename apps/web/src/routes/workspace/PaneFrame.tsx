import type { ReactNode, Ref } from 'react';

import { IconStack } from '../../components/IconStack.js';
import type { ToolIconId } from '../../lib/workspace/surface-presentation.js';
import type { AttentionState } from '../../lib/workspace/types.js';
import type { WithPaneMenu } from './usePaneMenu.js';

/**
 * The chrome every PTY-style pane shares, whatever its body holds: the section root and its focus
 * border, the header (tool tile with its corner attention badge, title, status label) inside the pane menu, an optional
 * notice bar, and the floating action cluster. One implementation, so a terminal pane and a
 * Fluidcast pane cannot drift.
 */
export function PaneFrame({
  sectionRef,
  title,
  tool,
  attention,
  statusLabel,
  notice = null,
  focused,
  errored = false,
  dimmed = false,
  locked,
  onFocus,
  withPaneMenu,
  cluster,
  rootClassName = '',
  rootData,
  children,
}: {
  readonly sectionRef: Ref<HTMLElement>;
  readonly title: string;
  /** The pane's tool identity; `null` for an unbound pane, which shows the dashed empty tile. */
  readonly tool: ToolIconId | null;
  readonly attention: AttentionState;
  readonly statusLabel: string;
  readonly notice?: string | null;
  readonly focused: boolean;
  readonly errored?: boolean;
  readonly dimmed?: boolean;
  /** A delete owns this pane, so pointer-down must not promote it. */
  readonly locked: boolean;
  readonly onFocus: () => void;
  readonly withPaneMenu: WithPaneMenu;
  /** The pane's `PaneActionCluster`, floated lower-right; omitted when the pane offers none. */
  readonly cluster: ReactNode;
  /**
   * Extra classes and `data-*` state for the section root: the Chat UI scopes its component styles
   * to its pane (`gui-pane`) and keys its glow and narrow layout off these attributes, cluster
   * included.
   */
  readonly rootClassName?: string;
  readonly rootData?: Readonly<Record<`data-${string}`, string>>;
  readonly children: ReactNode;
}) {
  return (
    <section
      ref={sectionRef}
      {...rootData}
      aria-label={title}
      tabIndex={-1}
      // Promoting a pane that is being deleted would retarget Cmd+W and the
      // active-pane commands at it. The pane body keeps its own focus either way.
      onPointerDown={locked ? undefined : onFocus}
      className={`group relative flex min-w-0 flex-1 flex-col overflow-hidden rounded-md border bg-elevated/50 backdrop-blur-sm transition-colors duration-ui ease-expo ${
        errored ? 'border-error/35' : focused ? 'border-blue/40' : 'border-line/20'
      } ${dimmed ? 'bg-elevated/38' : ''} ${rootClassName}`}
    >
      {withPaneMenu(
        <div className="flex min-h-9 items-center gap-2 border-b border-line/15 px-3 py-2">
          <IconStack
            size="tile"
            items={tool ? [{ id: 0, tool }] : []}
            attention={attention}
            showAttentionBadge
            animated={false}
          />
          <span className="truncate font-mono text-[11.5px] text-fg-muted">{title}</span>
          <span className="ml-auto truncate font-mono text-[10.5px] text-fg-subtle">
            {statusLabel}
          </span>
        </div>,
      )}
      {notice ? (
        <div className="border-b border-line/12 px-3 py-1.5 font-mono text-[10.5px] text-fg-subtle">
          {notice}
        </div>
      ) : null}
      {children}
      {cluster}
    </section>
  );
}
