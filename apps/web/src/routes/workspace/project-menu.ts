import { Plus, Trash2 } from 'lucide-react';

import type { ContextMenuItem } from '../../components/ContextMenu.js';
import { projectActionsCopy } from '../../copy/index.js';
import type { ArgValues } from '../../lib/palette/types.js';
import type { PresentProject } from '../../lib/workspace/types.js';

/**
 * A project's right-click menu in the rail, for present and disconnected rows
 * alike. It is only a trigger: the `delete-project` command owns the confirm and
 * the delete, targeted at this row's project rather than the active one.
 */
export function projectMenuItems(
  projectId: number,
  dispatchCommand: (entryId: string, values: ArgValues) => Promise<void>,
  onDispatchError: (error: unknown) => void,
): ContextMenuItem[] {
  return [
    {
      label: projectActionsCopy.menu.delete,
      icon: Trash2,
      danger: true,
      onSelect: () =>
        void dispatchCommand('delete-project', { projectId: String(projectId) }).catch(
          onDispatchError,
        ),
    },
  ];
}

export interface ProjectActionGroups {
  /** Leading row actions (rendered as hover buttons on desktop, top of sheet on phone). */
  readonly leading: readonly ContextMenuItem[];
  /** Right-click context menu items on desktop. */
  readonly menu: readonly ContextMenuItem[];
  /** Combined list without duplicates for touch action sheets. */
  readonly all: readonly ContextMenuItem[];
}

/**
 * Named action groups for a present project row. Git projects offer "Open worktree" as a
 * leading action (a folder project owns exactly one environment, so the web filters it out).
 */
export function projectActionGroups(input: {
  readonly projectId: number;
  readonly projectKind: PresentProject['kind'];
  readonly onOpenWorktree: () => void;
  readonly dispatchCommand: (entryId: string, values: ArgValues) => Promise<void>;
  readonly onDispatchError: (error: unknown) => void;
}): ProjectActionGroups {
  const leading: readonly ContextMenuItem[] =
    input.projectKind === 'git'
      ? [
          {
            label: 'Open worktree',
            icon: Plus,
            onSelect: input.onOpenWorktree,
          },
        ]
      : [];
  const menu = projectMenuItems(input.projectId, input.dispatchCommand, input.onDispatchError);
  return {
    leading,
    menu,
    all: [...leading, ...menu],
  };
}
