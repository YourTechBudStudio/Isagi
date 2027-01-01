import type { ReactNode, Ref } from 'react';

import { IconStack } from '../../components/IconStack.js';
import type { ToolIconId } from '../../lib/workspace/surface-presentation.js';
import type { AttentionState } from '../../lib/workspace/types.js';
import { usePaneFraming } from './pane-framing.js';
import type { WithPaneMenu } from './usePaneMenu.js';

/**
 * The chrome every PTY-style pane shares, whatever its body holds: the section root and its focus
 * border, the header (tool tile with its corner attention badge, title, optional non-routine status
 * label, and the docked action cluster) inside the pane menu, and an optional notice bar. One
 * implementation, so a terminal pane, Chat UI pane, and Fluidcast pane cannot drift. A bare pane
 * keeps the root and the notice and drops the rest (see `pane-framing`).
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
  /** The pane's `PaneActionCluster`, docked in the header; omitted when the pane offers none. */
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
  const bare = usePaneFraming() === 'bare';
  return (
    <section
      ref={sectionRef}
      {...rootData}
      aria-label={title}
      tabIndex={-1}
      // Promoting a pane that is being deleted would retarget Cmd+W and the
      // active-pane commands at it. The pane body keeps its own focus either way.
      onPointerDown={locked ? undefined : onFocus}
      className={`@container group relative flex min-w-0 flex-1 flex-col overflow-hidden bg-elevated/50 transition-colors duration-ui ease-expo ${
        bare ? 'outline-none' : 'rounded-md border backdrop-blur-sm'
      } ${
        bare ? '' : errored ? 'border-error/35' : focused ? 'border-blue/40' : 'border-line/20'
      } ${dimmed ? 'bg-elevated/38' : ''} ${rootClassName}`}
    >
      {bare
        ? null
        : withPaneMenu(
            <div className="flex min-h-9 items-center gap-1 border-b border-line/15 px-1.5 py-1 @[220px]:gap-2 @[220px]:pr-2 @[220px]:pl-3">
              <IconStack
                size="tile"
                items={tool ? [{ id: 0, tool }] : []}
                attention={attention}
                showAttentionBadge
                animated={false}
              />
              <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-fg-muted">
                {title}
              </span>
              {statusLabel ? (
                <span className="truncate font-mono text-[10.5px] text-fg-subtle">
                  {statusLabel}
                </span>
              ) : null}
              {cluster}
            </div>,
          )}
      {notice ? (
        <div className="border-b border-line/12 px-3 py-1.5 font-mono text-[10.5px] text-fg-subtle">
          {notice}
        </div>
      ) : null}
      {children}
    </section>
  );
}
