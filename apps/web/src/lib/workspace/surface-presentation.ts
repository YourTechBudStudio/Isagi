import type { AgentHarness, SurfacePaneSession, SurfacePaneSummary } from '@isagi/shared/contracts';

import { HARNESS_LABELS } from '../harness-labels.js';
import type { Surface } from './types.js';

/** Canonical tool identity for pane icons and rail stacks. */
export type ToolIconId = AgentHarness | 'terminal' | 'code_server' | 'browser';

/** Product names, used as the accessible name of a tool tile or stack. */
// Harness entries come from the one place the web spells harness names.
export const TOOL_LABELS: Record<ToolIconId, string> = {
  ...HARNESS_LABELS,
  terminal: 'Terminal',
  code_server: 'code-server',
  browser: 'Browser',
};

export interface StackItem {
  readonly id: number;
  readonly tool: ToolIconId;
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
    case 'browser_session':
      return 'browser';
  }
}

export interface SurfaceStackOptions {
  readonly paneMru?: readonly number[] | undefined;
  readonly activePaneOverride?: number | null | undefined;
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
