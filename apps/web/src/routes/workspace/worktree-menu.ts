import { Bot, Code, Globe, Pencil, SquareTerminal, Trash2 } from 'lucide-react';

import type { ContextMenuItem } from '../../components/ContextMenu.js';
import { surfaceActionsCopy, worktreeActionsCopy } from '../../copy/index.js';

export type WorktreeMenuCommandId =
  | 'start-terminal-session'
  | 'start-agent-session'
  | 'start-browser-session'
  | 'open-editor'
  | 'delete-active-worktree';

/** The ordered commands a worktree's rail menu offers under current capabilities. */
export function worktreeMenuCommandIds(input: {
  readonly editorAvailable: boolean;
  readonly isRoot: boolean;
}): WorktreeMenuCommandId[] {
  const commandIds: WorktreeMenuCommandId[] = [
    'start-terminal-session',
    'start-agent-session',
    'start-browser-session',
  ];
  if (input.editorAvailable) commandIds.push('open-editor');
  if (!input.isRoot) commandIds.push('delete-active-worktree');
  return commandIds;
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
  'start-browser-session': {
    label: worktreeActionsCopy.menu.startBrowser,
    icon: Globe,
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

/** Shared worktree action list for desktop context menus and phone action sheets. */
export function worktreeMenuItems(input: {
  readonly editorAvailable: boolean;
  readonly isRoot: boolean;
  readonly onSelectCommand: (commandId: WorktreeMenuCommandId) => void;
}): ContextMenuItem[] {
  return worktreeMenuCommandIds({
    editorAvailable: input.editorAvailable,
    isRoot: input.isRoot,
  }).map((commandId) => ({
    ...worktreeMenuItemPresentation[commandId],
    ...(commandId === 'delete-active-worktree' ? { danger: true } : {}),
    onSelect: () => input.onSelectCommand(commandId),
  }));
}

/** Shared surface action list for desktop context menus and phone action sheets. */
export function surfaceMenuItems(input: {
  readonly deleting: boolean;
  readonly menuDeletePending: boolean;
  readonly onRename: () => void;
  readonly onDelete: () => void;
}): ContextMenuItem[] {
  return [
    {
      label: surfaceActionsCopy.menu.rename,
      icon: Pencil,
      disabled: input.deleting,
      onSelect: input.onRename,
    },
    {
      label: surfaceActionsCopy.menu.delete,
      icon: Trash2,
      danger: true,
      keepsMenuOpen: true,
      pending: input.menuDeletePending,
      disabled: input.deleting,
      onSelect: input.onDelete,
    },
  ];
}
