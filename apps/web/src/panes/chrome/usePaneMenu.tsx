import { PanelBottom, PanelRight, Trash2 } from 'lucide-react';
import type { ReactElement } from 'react';
import { useCallback, useMemo } from 'react';

import { ContextMenu, type ContextMenuItem } from '../../components/ContextMenu.js';
import { usePaneFraming } from './pane-framing.js';
import type { PaneChromeActions } from './usePaneChromeActions.js';

/**
 * Wraps an element in the pane's context menu (split, delete), or returns it unchanged when the
 * pane offers no shared actions. Both the header and some pane bodies carry the menu.
 */
export type WithPaneMenu = (children: ReactElement) => ReactElement;

export interface PaneActionGroups {
  /** Leading pane actions (e.g. GUI ↔ TUI, Fluidcast) shown as buttons on desktop. */
  readonly leading: readonly ContextMenuItem[];
  /** Shared pane context-menu items (split, delete). */
  readonly menu: readonly ContextMenuItem[];
  /** Combined list without duplicates for touch action sheets. */
  readonly all: readonly ContextMenuItem[];
}

/** What the pane menu needs of a pane's chrome. */
export type PaneMenuChrome = Pick<
  PaneChromeActions,
  | 'locked'
  | 'onSplitRight'
  | 'onSplitDown'
  | 'onDelete'
  | 'menuDeletePending'
  | 'deleteError'
  | 'onDeleteResultDismissed'
>;

/** Shared pane menu items (split right, split down, delete pane). */
export function paneMenuItems(
  chrome: Pick<
    PaneChromeActions,
    'locked' | 'onSplitRight' | 'onSplitDown' | 'onDelete' | 'menuDeletePending'
  >,
): ContextMenuItem[] {
  return [
    {
      label: 'Split Right',
      icon: PanelRight,
      disabled: chrome.locked,
      onSelect: chrome.onSplitRight,
    },
    {
      label: 'Split Down',
      icon: PanelBottom,
      disabled: chrome.locked,
      onSelect: chrome.onSplitDown,
    },
    {
      label: 'Delete pane',
      icon: Trash2,
      danger: true,
      keepsMenuOpen: true,
      pending: chrome.menuDeletePending,
      disabled: chrome.locked,
      onSelect: () => chrome.onDelete('menu'),
    },
  ];
}

/** Composes leading pane actions and the shared pane menu into named groups. */
export function paneActionGroups(input: {
  readonly chrome: Pick<
    PaneChromeActions,
    'locked' | 'onSplitRight' | 'onSplitDown' | 'onDelete' | 'menuDeletePending'
  >;
  readonly leading?: readonly ContextMenuItem[] | undefined;
}): PaneActionGroups {
  const leading = input.leading ?? [];
  const menu = paneMenuItems(input.chrome);
  return {
    leading,
    menu,
    all: [...leading, ...menu],
  };
}

export function usePaneMenu(chrome: PaneMenuChrome, offered: boolean): WithPaneMenu {
  const framed = usePaneFraming() === 'framed';
  const enabled = offered && framed;
  const { locked, onSplitRight, onSplitDown, onDelete, menuDeletePending } = chrome;
  const items = useMemo(
    () => paneMenuItems({ locked, onSplitRight, onSplitDown, onDelete, menuDeletePending }),
    [locked, menuDeletePending, onDelete, onSplitDown, onSplitRight],
  );
  return useCallback(
    (children: ReactElement) =>
      enabled ? (
        <ContextMenu
          items={items}
          error={chrome.deleteError}
          onResultDismissed={chrome.onDeleteResultDismissed}
        >
          {children}
        </ContextMenu>
      ) : (
        children
      ),
    [chrome.deleteError, chrome.onDeleteResultDismissed, enabled, items],
  );
}
