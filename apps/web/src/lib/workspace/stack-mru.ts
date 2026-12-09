import { useAtomValue } from '@effect/atom-react';
import type { AtomRegistry } from 'effect/reactivity';

import {
  activePaneBySurfaceAtom,
  activeSurfaceByWorktreeAtom,
  paneMruBySurfaceAtom,
  surfaceMruByWorktreeAtom,
} from './store.js';
import { surfaceStackItems, worktreeStackItems, type StackItem } from './surface-presentation.js';
import type { Surface, Worktree } from './types.js';

/** The in-memory recency every icon stack orders its cards by. */
export interface StackRecency {
  readonly activePaneBySurface: Readonly<Record<number, number>>;
  readonly paneMruBySurface: Readonly<Record<number, readonly number[]>>;
  readonly activeSurfaceByWorktree: Readonly<Record<number, number>>;
  readonly surfaceMruByWorktree: Readonly<Record<number, readonly number[]>>;
}

/** Subscribes to stack recency, so a focus change re-orders every stack that shows it. */
export function useStackRecency(): StackRecency {
  return {
    activePaneBySurface: useAtomValue(activePaneBySurfaceAtom),
    paneMruBySurface: useAtomValue(paneMruBySurfaceAtom),
    activeSurfaceByWorktree: useAtomValue(activeSurfaceByWorktreeAtom),
    surfaceMruByWorktree: useAtomValue(surfaceMruByWorktreeAtom),
  };
}

/** Stack recency read once, for code that builds a snapshot rather than rendering live. */
export function readStackRecency(registry: AtomRegistry.AtomRegistry): StackRecency {
  return {
    activePaneBySurface: registry.get(activePaneBySurfaceAtom),
    paneMruBySurface: registry.get(paneMruBySurfaceAtom),
    activeSurfaceByWorktree: registry.get(activeSurfaceByWorktreeAtom),
    surfaceMruByWorktree: registry.get(surfaceMruByWorktreeAtom),
  };
}

export function surfaceStack(
  surface: Pick<Surface, 'id' | 'activePaneId' | 'panes'>,
  recency: StackRecency,
): readonly StackItem[] {
  return surfaceStackItems(surface, {
    paneMru: recency.paneMruBySurface[surface.id],
    activePaneOverride: recency.activePaneBySurface[surface.id],
  });
}

export function worktreeStack(
  worktree: Pick<Worktree, 'id' | 'activeSurfaceId' | 'surfaces'>,
  recency: StackRecency,
): readonly StackItem[] {
  return worktreeStackItems(worktree, {
    surfaceMru: recency.surfaceMruByWorktree[worktree.id],
    paneMruBySurface: recency.paneMruBySurface,
    activePaneBySurface: recency.activePaneBySurface,
    activeSurfaceOverride: recency.activeSurfaceByWorktree[worktree.id],
  });
}
