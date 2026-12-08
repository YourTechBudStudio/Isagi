import { Bot, CircleDashed, Code, SquareTerminal } from 'lucide-react';

import type { AgentHarness, SurfacePaneSession, SurfacePaneSummary } from '@isagi/shared/contracts';

import type { IconType } from '../icon.js';
import type { PaneSessionKind, Surface, Worktree } from './types.js';

/** Canonical tool identity for pane icons and rail stacks. */
export type ToolIconId = AgentHarness | 'terminal' | 'code_server';

export interface StackItem {
  readonly id: number;
  readonly tool: ToolIconId;
}

/** Shared presentation metadata for surface identity across rail, palette, and canvas. */
export const SURFACE_PRESENTATION = {
  agent_session: { icon: Bot },
  terminal_session: { icon: SquareTerminal },
  editor_context: { icon: Code },
} satisfies Record<PaneSessionKind, { icon: IconType }>;

export const SESSIONLESS_SURFACE_ICON = CircleDashed;

export function paneSessionIcon(kind: PaneSessionKind | null | undefined): IconType {
  return kind ? SURFACE_PRESENTATION[kind].icon : SESSIONLESS_SURFACE_ICON;
}

export function surfaceSummaryIcon(panes: readonly SurfacePaneSummary[]): IconType {
  return paneSessionIcon(panes[0]?.kind);
}

/** Resolves either a full pane session or a workspace pane summary to its tool icon identity. */
export function paneToolIconId(
  source: SurfacePaneSession | SurfacePaneSummary | null | undefined,
): ToolIconId | null {
  if (!source) {
    return null;
  }
  switch (source.kind) {
    case 'agent_session':
      return 'harness' in source ? source.harness : source.agentSession.harness;
    case 'terminal_session':
      return 'terminal';
    case 'editor_context':
      return 'code_server';
  }
}

export interface SurfaceStackOptions {
  readonly paneMru?: readonly number[] | undefined;
  readonly activePaneOverride?: number | null | undefined;
  readonly max?: number | undefined;
}

export interface WorktreeStackOptions {
  readonly surfaceMru?: readonly number[] | undefined;
  readonly paneMruBySurface?: Readonly<Record<number, readonly number[]>> | undefined;
  readonly activePaneBySurface?: Readonly<Record<number, number>> | undefined;
  readonly activeSurfaceOverride?: number | null | undefined;
  readonly max?: number | undefined;
}

/**
 * Derives up to `max` tool tiles for a surface in MRU order:
 * active pane override (or persisted `surface.activePaneId`) first, then `paneMru`,
 * then remaining `surface.panes` in snapshot order. Duplicate tools are preserved.
 */
export function surfaceStackItems(
  surface: Pick<Surface, 'activePaneId' | 'panes'>,
  options: SurfaceStackOptions = {},
): readonly StackItem[] {
  const max = options.max ?? 3;
  if (max <= 0 || surface.panes.length === 0) {
    return [];
  }
  const paneById = new Map(surface.panes.map((pane) => [pane.id, pane]));
  const seen = new Set<number>();
  const items: StackItem[] = [];

  const pushPane = (paneId: number | null | undefined) => {
    if (paneId === null || paneId === undefined || seen.has(paneId) || items.length >= max) {
      return;
    }
    const pane = paneById.get(paneId);
    if (!pane) {
      return;
    }
    const tool = paneToolIconId(pane);
    if (!tool) {
      return;
    }
    seen.add(paneId);
    items.push({ id: pane.id, tool });
  };

  pushPane(options.activePaneOverride ?? surface.activePaneId);
  if (options.paneMru) {
    for (const paneId of options.paneMru) {
      pushPane(paneId);
    }
  }
  for (const pane of surface.panes) {
    pushPane(pane.id);
  }
  return items;
}

/**
 * Derives up to `max` tool tiles for a collapsed worktree by ordering its surfaces
 * (active surface override or persisted `activeSurfaceId`, then `surfaceMru`, then snapshot order)
 * and flattening each surface's MRU-ordered panes until `max` is reached.
 */
export function worktreeStackItems(
  worktree: Pick<Worktree, 'activeSurfaceId' | 'surfaces'>,
  options: WorktreeStackOptions = {},
): readonly StackItem[] {
  const max = options.max ?? 3;
  if (max <= 0 || worktree.surfaces.length === 0) {
    return [];
  }
  const surfaceById = new Map(worktree.surfaces.map((surface) => [surface.id, surface]));
  const seenSurfaces = new Set<number>();
  const orderedSurfaces: Surface[] = [];

  const pushSurface = (surfaceId: number | null | undefined) => {
    if (surfaceId === null || surfaceId === undefined || seenSurfaces.has(surfaceId)) {
      return;
    }
    const surface = surfaceById.get(surfaceId);
    if (!surface) {
      return;
    }
    seenSurfaces.add(surfaceId);
    orderedSurfaces.push(surface);
  };

  pushSurface(options.activeSurfaceOverride ?? worktree.activeSurfaceId);
  if (options.surfaceMru) {
    for (const surfaceId of options.surfaceMru) {
      pushSurface(surfaceId);
    }
  }
  for (const surface of worktree.surfaces) {
    pushSurface(surface.id);
  }

  const items: StackItem[] = [];
  for (const surface of orderedSurfaces) {
    const remaining = max - items.length;
    if (remaining <= 0) {
      break;
    }
    items.push(
      ...surfaceStackItems(surface, {
        paneMru: options.paneMruBySurface?.[surface.id],
        activePaneOverride: options.activePaneBySurface?.[surface.id],
        max: remaining,
      }),
    );
  }
  return items;
}
