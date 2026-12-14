import { useAtomValue } from '@effect/atom-react';
import type { AtomRegistry } from 'effect/reactivity';

import { activePaneBySurfaceAtom, paneMruBySurfaceAtom } from './store.js';
import { surfaceStackItems, type StackItem } from './surface-presentation.js';
import type { Surface } from './types.js';

/** The in-memory recency every surface icon stack orders its cards by. */
export interface StackRecency {
  readonly activePaneBySurface: Readonly<Record<number, number>>;
  readonly paneMruBySurface: Readonly<Record<number, readonly number[]>>;
}

/** Subscribes to stack recency, so a focus change re-orders every stack that shows it. */
export function useStackRecency(): StackRecency {
  return {
    activePaneBySurface: useAtomValue(activePaneBySurfaceAtom),
    paneMruBySurface: useAtomValue(paneMruBySurfaceAtom),
  };
}

/** Stack recency read once, for code that builds a snapshot rather than rendering live. */
export function readStackRecency(registry: AtomRegistry.AtomRegistry): StackRecency {
  return {
    activePaneBySurface: registry.get(activePaneBySurfaceAtom),
    paneMruBySurface: registry.get(paneMruBySurfaceAtom),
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
