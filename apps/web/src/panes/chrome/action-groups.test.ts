import assert from 'node:assert/strict';
import test from 'node:test';

import { projectActionGroups } from '../../routes/workspace/project-menu.js';
import { surfaceMenuItems, worktreeMenuItems } from '../../routes/workspace/worktree-menu.js';
import { agentPaneMenuItems } from './agentPaneActions.js';
import { paneActionGroups, paneMenuItems } from './usePaneMenu.js';

test('projectActionGroups separates leading hover actions from menu items and combines them without duplicates', () => {
  const calls: string[] = [];
  const gitGroups = projectActionGroups({
    projectId: 7,
    projectKind: 'git',
    onOpenWorktree: () => calls.push('open-worktree'),
    dispatchCommand: async (entryId) => {
      calls.push(entryId);
    },
    onDispatchError: () => undefined,
  });
  assert.equal(gitGroups.leading.length, 1);
  assert.equal(gitGroups.menu.length, 1);
  assert.equal(gitGroups.all.length, 2);
  gitGroups.all[0]?.onSelect();
  gitGroups.all[1]?.onSelect();
  assert.deepEqual(calls, ['open-worktree', 'delete-project']);

  const folderGroups = projectActionGroups({
    projectId: 8,
    projectKind: 'folder',
    onOpenWorktree: () => undefined,
    dispatchCommand: async () => undefined,
    onDispatchError: () => undefined,
  });
  assert.equal(folderGroups.leading.length, 0);
  assert.equal(folderGroups.menu.length, 1);
  assert.equal(folderGroups.all.length, 1);
});

test('worktreeMenuItems and surfaceMenuItems build expected actions and flags', () => {
  const selected: string[] = [];
  const wt = worktreeMenuItems({
    editorAvailable: true,
    isRoot: false,
    onSelectCommand: (id) => selected.push(id),
  });
  assert.equal(wt.length, 5);
  assert.equal(wt.at(-1)?.danger, true);
  wt[0]?.onSelect();
  wt.at(-1)?.onSelect();
  assert.deepEqual(selected, ['start-terminal-session', 'delete-active-worktree']);

  const surfaceCalls: string[] = [];
  const surface = surfaceMenuItems({
    deleting: true,
    menuDeletePending: true,
    onRename: () => surfaceCalls.push('rename'),
    onDelete: () => surfaceCalls.push('delete'),
  });
  assert.equal(surface.length, 2);
  assert.equal(surface[0]?.disabled, true);
  assert.equal(surface[1]?.danger, true);
  assert.equal(surface[1]?.keepsMenuOpen, true);
  assert.equal(surface[1]?.pending, true);
});

test('paneActionGroups composes agent leading actions and shared pane menu without duplicates', () => {
  const calls: string[] = [];
  const chrome = {
    locked: false,
    menuDeletePending: false,
    onSplitRight: () => calls.push('split-right'),
    onSplitDown: () => calls.push('split-down'),
    onDelete: (origin: 'menu' | 'pane' | 'row') => calls.push(`delete:${origin}`),
    onToggleInterface: () => calls.push('toggle-interface'),
    onToggleInteraction: () => calls.push('toggle-interaction'),
  };
  const leading = agentPaneMenuItems(
    { mode: 'terminal', generation: 0, fluidcast: 'available', guiSupported: true },
    chrome,
    null,
  );
  const groups = paneActionGroups({ chrome, leading });

  assert.equal(groups.leading.length, 2);
  assert.equal(groups.menu.length, 3);
  assert.equal(groups.all.length, 5);
  assert.equal(paneMenuItems(chrome).at(-1)?.keepsMenuOpen, true);
  for (const item of groups.all) item.onSelect();
  assert.deepEqual(calls, [
    'toggle-interface',
    'toggle-interaction',
    'split-right',
    'split-down',
    'delete:menu',
  ]);
});
