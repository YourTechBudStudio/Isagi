import { Bot, Code, Pencil, SquareTerminal, Trash2 } from 'lucide-react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type TransitionEvent,
} from 'react';

import { AttentionDot } from '../../components/AttentionDot.js';
import { ContextMenu } from '../../components/ContextMenu.js';
import type { ContextMenuItem } from '../../components/ContextMenu.js';
import { IconStack } from '../../components/IconStack.js';
import { surfaceActionsCopy, worktreeActionsCopy } from '../../copy/index.js';
import {
  ROOM_COLLAPSE_SETTLE_MS,
  surfaceTransition,
  uiTransition,
  worktreeStackFoldTransition,
} from '../../lib/motion.js';
import {
  useCommandDispatcher,
  useDispatchedCommandErrorHandler,
} from '../../lib/palette/dispatcher.js';
import { useRegistry } from '../../lib/state/registry.js';
import {
  clearDelete,
  isDeletePending,
  showsDeleteSweep,
  surfaceDeleteKey,
  useDeleteEntry,
  useRunDelete,
} from '../../lib/workspace/pending-deletes.js';
import { scopeKey, type RailOrderScope } from '../../lib/workspace/rail-order.js';
import { surfaceStack, useStackRecency, worktreeStack } from '../../lib/workspace/stack-mru.js';
import type { StackItem } from '../../lib/workspace/surface-presentation.js';
import type { Worktree, Surface } from '../../lib/workspace/types.js';
import { useRailDragLayer } from './rail-drag-context.js';
import { RailOrderNotice } from './RailOrderNotice.js';
import { worktreeMenuCommandIds, type WorktreeMenuCommandId } from './worktree-menu.js';

/**
 * One worktree in the rail. When active it expands to show its surfaces as
 * indented rows. Hierarchy = quiet spine track + sliding blue beacon + tactile
 * icon tilt: a muted vertical track anchors the expanded surfaces, a single blue
 * beacon slides along the spine to the active surface, and the active surface's
 * icon stack tilts slightly counter-clockwise. The active worktree itself
 * carries no pill — expansion and a brighter title are signal enough.
 *
 * The surface list is a reorder scope of its own. Only the active worktree's
 * surfaces are mounted on screen (plus a brief collapse window while leaving),
 * so a surface can never even be dragged towards another worktree's list — and
 * if that ever changed, the scope container would still refuse it. This
 * component does not register its *own* drag source: the project group owns
 * that, because it owns the sibling list a worktree moves in.
 */
export function WorktreeBlock({
  projectId,
  worktree,
  editorAvailable,
  active,
  activeSurfaceId,
  onSelectWorktree,
  onSelectSurface,
}: {
  projectId: number;
  worktree: Worktree;
  editorAvailable: boolean;
  active: boolean;
  activeSurfaceId: number | null;
  onSelectWorktree: (worktreeId: number) => void;
  onSelectSurface: (worktreeId: number, surfaceId: number) => void;
}) {
  const dispatchCommand = useCommandDispatcher();
  const onDispatchError = useDispatchedCommandErrorHandler();
  const recency = useStackRecency();
  const reducedMotion = useReducedMotion() ?? false;
  const surfaceScope: RailOrderScope = { kind: 'surfaces', worktreeId: worktree.id };
  const {
    mounted: surfacesMounted,
    expanded: surfacesExpanded,
    onTransitionEnd,
  } = useCollapsePresence(active, reducedMotion);

  const dispatchWorktreeCommand = (commandId: WorktreeMenuCommandId) => {
    // Selecting makes the clicked row active in the rail; it does not retarget the
    // command. The command resolves its target from the explicit ids below, which
    // win over the dispatcher's (still-active-worktree) context on this same tick.
    onSelectWorktree(worktree.id);
    void dispatchCommand(commandId, {
      projectId: String(projectId),
      worktreeId: String(worktree.id),
    }).catch(onDispatchError);
  };

  const menuItems: ContextMenuItem[] = worktreeMenuCommandIds({
    editorAvailable,
    isRoot: worktree.isRoot,
  }).map((commandId) => ({
    ...worktreeMenuItemPresentation[commandId],
    ...(commandId === 'delete-active-worktree' ? { danger: true } : {}),
    onSelect: () => dispatchWorktreeCommand(commandId),
  }));

  return (
    <div className={worktree.parked ? 'opacity-55 hover:opacity-80' : ''}>
      <ContextMenu items={menuItems}>
        {/* Selection lives on this button, not on the wrapper above: the
            wrapper also contains the surface list, and a click on a surface
            must not double as a click on its worktree. */}
        <button
          type="button"
          onClick={() => onSelectWorktree(worktree.id)}
          aria-current={active ? 'true' : undefined}
          className="block w-full rounded-sm text-left transition duration-micro ease-expo hover:bg-line/14 focus-visible:bg-line/14 focus-visible:outline-none"
        >
          <WorktreeRowBody
            worktree={worktree}
            active={active}
            stack={worktreeStack(worktree, recency)}
            animated
          />
        </button>
      </ContextMenu>

      {surfacesMounted && (
        <div
          data-worktree-surfaces={surfacesExpanded ? 'expanded' : 'collapsed'}
          onTransitionEnd={onTransitionEnd}
          className={`grid transition-[grid-template-rows,opacity] duration-room ease-expo motion-reduce:transition-none ${
            surfacesExpanded ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0'
          }`}
        >
          <div className="min-h-0 overflow-hidden">
            <WorktreeSurfaceList
              worktree={worktree}
              surfaceScope={surfaceScope}
              activeSurfaceId={activeSurfaceId}
              expanded={surfacesExpanded}
              onSelectSurface={onSelectSurface}
              recency={recency}
            />
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Keeps a CSS-grid collapsible subtree mounted while it collapses and unmounts
 * it once `grid-template-rows` finishes (or after a fallback timeout if the tab
 * is backgrounded). Uses a double `requestAnimationFrame` on expand so the
 * collapsed start state always paints before the transition begins.
 */
function useCollapsePresence(active: boolean, reducedMotion: boolean) {
  const [mounted, setMounted] = useState(active);
  const [expanded, setExpanded] = useState(active);

  useEffect(() => {
    if (reducedMotion) {
      setMounted(active);
      setExpanded(active);
      return;
    }

    if (active) {
      if (!mounted) {
        setMounted(true);
        return;
      }
      let innerFrame = 0;
      const outerFrame = requestAnimationFrame(() => {
        innerFrame = requestAnimationFrame(() => setExpanded(true));
      });
      return () => {
        cancelAnimationFrame(outerFrame);
        cancelAnimationFrame(innerFrame);
      };
    }

    if (!mounted) return;

    // Match the expand path's double-rAF cadence so the departing worktree
    // starts collapsing on the same frame the arriving worktree starts expanding.
    let innerFrame = 0;
    const outerFrame = requestAnimationFrame(() => {
      innerFrame = requestAnimationFrame(() => setExpanded(false));
    });
    const unmountTimer = setTimeout(() => setMounted(false), ROOM_COLLAPSE_SETTLE_MS);
    return () => {
      cancelAnimationFrame(outerFrame);
      cancelAnimationFrame(innerFrame);
      clearTimeout(unmountTimer);
    };
  }, [active, reducedMotion, mounted]);

  const onTransitionEnd = useCallback(
    (event: TransitionEvent<HTMLDivElement>) => {
      if (
        event.target === event.currentTarget &&
        event.propertyName === 'grid-template-rows' &&
        !active
      ) {
        setMounted(false);
      }
    },
    [active],
  );

  return { mounted, expanded, onTransitionEnd };
}

/**
 * The expanded surface list with its quiet vertical spine and sliding blue
 * beacon. The beacon lives on the spine container rather than inside each
 * surface row so it is never clipped by a row's `overflow-hidden` removal
 * wrapper, measures row offsets via `offsetTop` so the list's own entrance
 * `translate3d` never skews its position, and re-measures via `ResizeObserver`
 * (and `AnimatePresence`'s `onExitComplete`) so deleting an earlier surface or
 * showing/dismissing a reorder notice keeps it locked to the active row.
 */
function WorktreeSurfaceList({
  worktree,
  surfaceScope,
  activeSurfaceId,
  expanded,
  onSelectSurface,
  recency,
}: {
  worktree: Worktree;
  surfaceScope: RailOrderScope;
  activeSurfaceId: number | null;
  expanded: boolean;
  onSelectSurface: (worktreeId: number, surfaceId: number) => void;
  recency: ReturnType<typeof useStackRecency>;
}) {
  const rail = useRailDragLayer();
  const listRef = useRef<HTMLDivElement | null>(null);
  const [beacon, setBeacon] = useState<{ top: number; height: number } | null>(null);
  const surfaceOrderKey = worktree.surfaces.map((surface) => surface.id).join(',');

  const measureBeacon = useCallback(() => {
    const list = listRef.current;
    if (!list || activeSurfaceId === null) {
      setBeacon(null);
      return;
    }
    const target = list.querySelector<HTMLElement>(`[data-surface-id="${activeSurfaceId}"]`);
    if (!target) {
      setBeacon(null);
      return;
    }
    const top = offsetTopWithin(target, list) + 6;
    const height = Math.max(12, target.offsetHeight - 12);
    setBeacon((current) =>
      current && current.top === top && current.height === height ? current : { top, height },
    );
  }, [activeSurfaceId]);

  useLayoutEffect(() => {
    measureBeacon();
    const list = listRef.current;
    if (!list || typeof ResizeObserver === 'undefined') return;

    const observer = new ResizeObserver(measureBeacon);
    observer.observe(list);
    for (const child of list.children) {
      if (child instanceof HTMLElement && !child.hasAttribute('data-surface-beacon')) {
        observer.observe(child);
      }
    }
    return () => observer.disconnect();
  }, [measureBeacon, surfaceOrderKey, rail.dragging]);

  return (
    /* `ml-5.5` (22px) + half `border-l-2` (1px) = 23px, matching `px-2.5` (10px) + half `w-6.5` (13px) so the spine centers under the left slot. */
    <div
      ref={listRef}
      data-drag-scope={scopeKey(surfaceScope)}
      className={`relative my-1 ml-5.5 flex flex-col gap-0.5 border-l-2 border-line/35 pl-2.75 transition-transform duration-room ease-expo will-change-transform motion-reduce:transition-none ${
        expanded ? 'translate-y-0' : '-translate-y-1.5'
      }`}
    >
      {beacon && (
        <span
          aria-hidden
          data-surface-beacon
          className={`pointer-events-none absolute top-0 -left-0.5 w-0.5 rounded-full bg-blue shadow-[0_0_10px_color-mix(in_srgb,var(--color-blue)_55%,transparent)] transition-[transform,height,opacity] duration-surface ease-expo will-change-transform motion-reduce:transition-none ${
            rail.dragging ? 'opacity-0' : 'opacity-100'
          }`}
          style={{
            transform: `translate3d(0, ${beacon.top}px, 0)`,
            height: `${beacon.height}px`,
          }}
        />
      )}

      {/* A removed surface collapses on its own; siblings below reflow
          up while siblings above hold still. */}
      <AnimatePresence initial={false} onExitComplete={measureBeacon}>
        {worktree.surfaces.map((surface) => (
          <motion.div
            key={surface.id}
            exit={{ height: 0, opacity: 0 }}
            transition={surfaceTransition}
            // The clip belongs to the removal animation above, and only
            // to it. A drag translates this row's content past its own
            // edges, so leaving the clip on would delete from view the
            // very rows the drag is moving.
            className={rail.dragging ? undefined : 'overflow-hidden'}
          >
            <RailOrderNotice scope={surfaceScope} id={surface.id} />
            <div
              {...rail.sourceProps(surfaceScope, surface.id, () => (
                <SurfaceRowBody
                  surface={surface}
                  stack={surfaceStack(surface, recency)}
                  active={false}
                />
              ))}
              className={`cursor-grab ${rail.draggedClass(surfaceScope, surface.id)}`}
            >
              <div style={rail.reflowStyle(surfaceScope, surface.id)}>
                <SurfaceRow
                  worktreeId={worktree.id}
                  surface={surface}
                  stack={surfaceStack(surface, recency)}
                  active={surface.id === activeSurfaceId}
                  onSelect={() => onSelectSurface(worktree.id, surface.id)}
                />
              </div>
            </div>
          </motion.div>
        ))}
      </AnimatePresence>
      {worktree.surfaces.length === 0 && (
        <p className="py-1 pl-1 font-mono text-[10.5px] text-fg-subtle opacity-60">
          {'// no surfaces yet'}
        </p>
      )}
    </div>
  );
}

/** Walks `offsetParent` to measure `element`'s vertical offset inside `ancestor`, immune to CSS transforms. */
function offsetTopWithin(element: HTMLElement, ancestor: HTMLElement): number {
  let top = 0;
  let current: HTMLElement | null = element;
  while (current && current !== ancestor) {
    top += current.offsetTop;
    current = current.offsetParent instanceof HTMLElement ? current.offsetParent : null;
  }
  return top;
}

const worktreeMenuItemPresentation = {
  'start-terminal-session': {
    label: worktreeActionsCopy.menu.startTerminal,
    icon: SquareTerminal,
  },
  'start-agent-session': {
    label: worktreeActionsCopy.menu.startAgent,
    icon: Bot,
  },
  'open-editor': {
    label: worktreeActionsCopy.openEditor,
    icon: Code,
  },
  'delete-active-worktree': {
    label: worktreeActionsCopy.menu.delete,
    icon: Trash2,
  },
} as const satisfies Record<WorktreeMenuCommandId, Pick<ContextMenuItem, 'label' | 'icon'>>;

function SurfaceRow({
  worktreeId,
  surface,
  stack,
  active,
  onSelect,
}: {
  worktreeId: number;
  surface: Surface;
  stack: readonly StackItem[];
  active: boolean;
  onSelect: () => void;
}) {
  const registry = useRegistry();
  const dispatchCommand = useCommandDispatcher();
  const onDispatchError = useDispatchedCommandErrorHandler();
  // The right-click menu is the only way to delete a surface, so it is always the
  // site that owns the running indicator. The row itself stays visually untouched
  // and only goes unselectable — see ADR 0004.
  const surfaceKey = surfaceDeleteKey(surface.id);
  const surfaceDelete = useDeleteEntry(surfaceKey);
  const deleting = isDeletePending(surfaceDelete);
  const runDelete = useRunDelete();

  const surfaceValues = {
    worktreeId: String(worktreeId),
    surfaceId: String(surface.id),
    title: surface.title,
  };

  return (
    <ContextMenu
      error={surfaceDelete?.error ?? null}
      onResultDismissed={() => {
        if (surfaceDelete?.error) clearDelete(registry, surfaceKey);
      }}
      items={[
        {
          label: surfaceActionsCopy.menu.rename,
          icon: Pencil,
          disabled: deleting,
          onSelect: () => {
            void dispatchCommand('rename-active-surface', surfaceValues).catch(onDispatchError);
          },
        },
        {
          label: surfaceActionsCopy.menu.delete,
          icon: Trash2,
          danger: true,
          keepsMenuOpen: true,
          pending: showsDeleteSweep(surfaceDelete, 'menu'),
          disabled: deleting,
          onSelect: () =>
            runDelete({
              key: surfaceKey,
              origin: 'menu',
              commandId: 'delete-active-surface',
              values: surfaceValues,
            }),
        },
      ]}
    >
      <button
        type="button"
        data-surface-id={surface.id}
        onClick={deleting ? undefined : onSelect}
        aria-current={active ? 'true' : undefined}
        className={`relative flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] transition-colors duration-micro ease-expo ${
          active ? 'font-medium text-fg' : 'text-fg-muted hover:bg-tint/5 hover:text-fg'
        }`}
      >
        <SurfaceRowContent surface={surface} stack={stack} active={active} animated />
      </button>
    </ContextMenu>
  );
}

/**
 * A worktree row's readable content, with nothing actionable in it.
 *
 * Shared with the travelling drag preview. The interactive shell — the button,
 * its hover and focus treatment, and the right-click menu — stays outside, so a
 * preview can never put a second copy of a control on screen. The row's own
 * padding lives here rather than on the button, which is what lets the preview
 * render it at the same density inside the overlay's card.
 *
 * One line: a fixed-width left slot holds the worktree's status and tools so
 * titles stay aligned down the rail. A collapsed worktree with surfaces shows
 * its tools as an `IconStack` wearing the corner attention badge (shown for
 * any non-idle state, omitted when idle); expanding folds the stack away to
 * reveal the centered inline `AttentionDot` crowning the blue vertical spine,
 * because the surface rows below now show the tools individually. A worktree
 * with no surfaces renders only the centered inline `AttentionDot`.
 */
export function WorktreeRowBody({
  worktree,
  active,
  stack,
  animated = false,
}: {
  worktree: Worktree;
  active: boolean;
  stack: readonly StackItem[];
  animated?: boolean;
}) {
  return (
    <div className="flex w-full items-center gap-2.5 px-2.5 py-2">
      <span className="relative -my-1 grid h-6 w-6.5 flex-none place-items-center">
        {stack.length > 0 ? (
          <>
            <motion.span
              aria-hidden={active ? true : undefined}
              data-worktree-stack={active ? 'folded' : 'shown'}
              initial={false}
              animate={active ? { opacity: 0, y: 7, scale: 0.68 } : { opacity: 1, y: 0, scale: 1 }}
              transition={worktreeStackFoldTransition}
              style={{ transformOrigin: 'center bottom' }}
              className={`col-start-1 row-start-1 flex ${active ? 'pointer-events-none' : ''}`}
            >
              {/* While expanded the stack is invisible, so it holds still rather than replaying focus swaps. */}
              <IconStack
                items={stack}
                attention={worktree.attention}
                showAttentionBadge
                animated={animated && !active}
              />
            </motion.span>
            <motion.span
              aria-hidden={!active ? true : undefined}
              data-worktree-dot={active ? 'shown' : 'folded'}
              initial={false}
              animate={active ? { opacity: 1, y: 0, scale: 1 } : { opacity: 0, y: -4, scale: 0.72 }}
              transition={uiTransition}
              className={`col-start-1 row-start-1 grid place-items-center ${active ? '' : 'pointer-events-none'}`}
            >
              <AttentionDot state={worktree.attention} />
            </motion.span>
          </>
        ) : (
          <AttentionDot state={worktree.attention} />
        )}
      </span>
      <span
        className={`min-w-0 flex-1 truncate text-[13px] ${active ? 'font-semibold text-fg' : 'font-medium text-fg-muted'}`}
      >
        {worktree.title}
      </span>
    </div>
  );
}

/**
 * A surface row as the travelling drag preview renders it: the same content and
 * density as the real row, without the button, the menu, or the active icon
 * tilt. Its stack is static, so a drag never sets off a focus-swap animation.
 */
export function SurfaceRowBody({
  surface,
  stack,
  active,
}: {
  surface: Surface;
  stack: readonly StackItem[];
  active: boolean;
}) {
  return (
    <div className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-[12.5px] text-fg-muted">
      <SurfaceRowContent surface={surface} stack={stack} active={active} animated={false} />
    </div>
  );
}

function SurfaceRowContent({
  surface,
  stack,
  active,
  animated,
}: {
  surface: Surface;
  stack: readonly StackItem[];
  active: boolean;
  animated: boolean;
}) {
  const tilted = active && animated;
  return (
    <>
      <span
        data-surface-icon-tilt={tilted ? 'tilted' : 'rest'}
        className="relative z-10 -my-1 inline-flex transition-transform duration-craft ease-craft will-change-transform motion-reduce:transition-none"
        style={{
          transform: tilted
            ? 'translate3d(0, -1px, 0) rotate(-6deg) scale(1.06)'
            : 'translate3d(0, 0, 0) rotate(0deg) scale(1)',
        }}
      >
        <IconStack
          items={stack}
          attention={surface.attention}
          showAttentionBadge
          animated={animated}
        />
      </span>
      <span className={`relative z-10 truncate ${active ? 'text-fg' : ''}`}>{surface.title}</span>
    </>
  );
}
