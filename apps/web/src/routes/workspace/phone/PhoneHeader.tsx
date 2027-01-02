import { useAtomValue } from '@effect/atom-react';
import { ChevronDown, Command, EllipsisVertical, Menu } from 'lucide-react';
import { useRef, type RefObject } from 'react';

import { IconStack } from '../../../components/IconStack.js';
import { phoneShellCopy } from '../../../copy/index.js';
import type { IconType } from '../../../lib/icon.js';
import { openPalette } from '../../../lib/palette/store.js';
import { useRegistry } from '../../../lib/state/registry.js';
import { activatePane } from '../../../lib/workspace/activation.js';
import {
  attentionForPane,
  attentionSourcesAtom,
  isWaitingElsewhere,
} from '../../../lib/workspace/attention.js';
import { useWorkspace } from '../../../lib/workspace/hooks.js';
import { surfaceStack, useStackRecency } from '../../../lib/workspace/stack-mru.js';
import { PANE_SWIPE_OFFSET_VAR } from '../../../lib/workspace/surface-geometry.js';
import type { Surface } from '../../../lib/workspace/types.js';
import { useAttachedWorkflowRuns } from '../../../lib/workspace/workflow/queries.js';
import type { ActivePanes } from './active-panes.js';
import { usePaneSwipe } from './usePaneSwipe.js';

/**
 * The phone's one bar: the sidebar on the left, what is on screen in the middle, the palette and
 * the pane's actions on the right. The title is also how panes change: tap it for the pane map, or
 * swipe it to page.
 */
export function PhoneHeader({
  surface,
  panes,
  fallbackTitle,
  panesRef,
  mapOpen,
  onOpenSidebar,
  onOpenMap,
  onOpenActions,
}: {
  readonly surface: Surface | null;
  readonly panes: ActivePanes | null;
  /** What the title reads with no surface open. */
  readonly fallbackTitle: string;
  readonly panesRef: RefObject<HTMLElement | null>;
  readonly mapOpen: boolean;
  readonly onOpenSidebar: () => void;
  readonly onOpenMap: () => void;
  readonly onOpenActions: () => void;
}) {
  const registry = useRegistry();
  const { projects } = useWorkspace();
  const sources = useAtomValue(attentionSourcesAtom);
  const runs = useAttachedWorkflowRuns() ?? [];
  const recency = useStackRecency();
  const nameRef = useRef<HTMLSpanElement>(null);
  const waiting = isWaitingElsewhere(projects, sources, runs, surface?.id ?? null);
  // One pane shows at a time, so a neighbour that waits must not be hidden by one at work.
  const waitingHere =
    panes?.panes.some((pane) => attentionForPane(sources, pane.id) === 'waiting') ?? false;
  const count = panes?.panes.length ?? 0;
  const index = panes?.index ?? 0;
  const name = panes?.active.title ?? surface?.title ?? fallbackTitle;

  const swipe = usePaneSwipe({
    index,
    count,
    panesRef,
    nameRef,
    onPane: (next) => {
      const pane = panes?.panes[next];
      if (!panes || !pane) return;
      activatePane(registry, {
        worktreeId: panes.detail.worktreeId,
        surfaceId: panes.detail.id,
        paneId: pane.id,
      });
    },
    onSidebar: onOpenSidebar,
  });

  return (
    <header className="flex h-13 flex-none items-center border-b border-line/12 px-1">
      <span className="relative">
        <HeaderButton
          label={waiting ? phoneShellCopy.openSidebarWaiting : phoneShellCopy.openSidebar}
          icon={Menu}
          onClick={onOpenSidebar}
        />
        {waiting ? (
          <span
            aria-hidden
            data-menu-waiting
            className="pointer-events-none absolute top-2 right-1.5 size-2 rounded-full bg-waiting ring-2 ring-canvas"
          />
        ) : null}
      </span>
      <div {...swipe} className="min-w-0 flex-1 touch-none select-none">
        <button
          type="button"
          disabled={panes === null}
          aria-haspopup="dialog"
          aria-expanded={mapOpen}
          aria-label={panes ? phoneShellCopy.switchPane(name, index + 1, count) : name}
          onClick={onOpenMap}
          className="flex h-11 w-full min-w-0 items-center gap-2 overflow-hidden rounded-sm px-1 text-left"
        >
          {surface ? (
            <IconStack
              items={surfaceStack(surface, recency)}
              attention={waitingHere ? 'waiting' : surface.attention}
              showAttentionBadge
              className="flex-none"
            />
          ) : null}
          <span
            ref={nameRef}
            data-pane-name
            style={{ transform: `translateX(var(${PANE_SWIPE_OFFSET_VAR}, 0px))` }}
            className="min-w-0 truncate text-[15px] font-semibold text-fg transition-transform duration-surface ease-expo data-pane-swiping:transition-none motion-reduce:transition-none"
          >
            {name}
          </span>
          {count > 1 ? (
            <span className="flex-none font-mono text-[11px] text-fg-subtle">
              {phoneShellCopy.panePosition(index + 1, count)}
            </span>
          ) : null}
          {panes ? (
            <ChevronDown aria-hidden size={14} className="flex-none text-fg-subtle" />
          ) : null}
        </button>
      </div>
      <HeaderButton
        label={phoneShellCopy.palette}
        icon={Command}
        onClick={() => openPalette(registry)}
      />
      <HeaderButton
        label={phoneShellCopy.paneActions}
        icon={EllipsisVertical}
        disabled={panes === null}
        onClick={onOpenActions}
      />
    </header>
  );
}

function HeaderButton({
  label,
  icon: Icon,
  disabled = false,
  onClick,
}: {
  readonly label: string;
  readonly icon: IconType;
  readonly disabled?: boolean;
  readonly onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className="grid size-11 flex-none place-items-center rounded-sm text-fg-muted active:bg-tint/8 disabled:opacity-35"
    >
      <Icon size={18} />
    </button>
  );
}
