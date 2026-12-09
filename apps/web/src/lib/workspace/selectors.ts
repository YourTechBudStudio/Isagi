import type { ProjectKind } from '@isagi/shared/contracts';

import type { Surface, Worktree } from './types.js';

/**
 * The status strip's ref tag, or `null` when there is no ref to name.
 *
 * A folder project has no branch and no head, so it gets no tag rather than a
 * fabricated one. Callers must resolve the project kind before asking: passing a
 * guessed `'git'` for an unknown project would put `detached` back on a folder
 * environment through the one path that still formats refs.
 */
export function branchLabel(worktree: Worktree, projectKind: ProjectKind): string | null {
  return projectKind === 'folder' ? null : gitRef(worktree);
}

export function findActiveSurface(worktree: Worktree): Surface | null {
  return worktree.surfaces.find((surface) => surface.id === worktree.activeSurfaceId) ?? null;
}

export function compactHomePath(path: string): string {
  return path;
}

function gitRef(worktree: Worktree) {
  return worktree.branch ?? shortHead(worktree.head) ?? 'detached';
}

function shortHead(head: string | null | undefined) {
  return head ? head.slice(0, 7) : null;
}
