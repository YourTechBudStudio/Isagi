import { useAtomValue } from '@effect/atom-react';
import { Option } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { useCallback, useMemo } from 'react';

import type { SurfaceDetail, SurfacePane } from '@isagi/shared/contracts';

import { disabledQuery } from '../../../lib/state/policy.js';
import { resolveActivePaneId } from '../../../lib/workspace/model.js';
import { surfaceDetailAtom } from '../../../lib/workspace/queries.js';
import { activePaneBySurfaceAtom } from '../../../lib/workspace/store.js';
import { paneReadingOrder } from '../../../lib/workspace/surface-geometry.js';

export interface ActivePanes {
  readonly detail: SurfaceDetail;
  /** The surface's panes in the desktop split's reading order. */
  readonly panes: readonly SurfacePane[];
  readonly index: number;
  readonly active: SurfacePane;
}

/** The surface's panes as the phone pages through them; `null` with no panes, or none read yet. */
export function useActivePanes(surfaceId: number | null): ActivePanes | null {
  const result = useAtomValue(surfaceId === null ? disabledQuery : surfaceDetailAtom(surfaceId));
  const detail: SurfaceDetail | undefined = Option.getOrUndefined(AsyncResult.value(result));
  const selectStored = useCallback(
    (stored: Readonly<Record<number, number>>) =>
      surfaceId === null ? undefined : stored[surfaceId],
    [surfaceId],
  );
  const storedPaneId = useAtomValue(activePaneBySurfaceAtom, selectStored);
  return useMemo(() => {
    if (!detail) return null;
    const byId = new Map(detail.panes.map((pane) => [pane.id, pane]));
    const panes = paneReadingOrder(detail.layout).flatMap((id) => byId.get(id) ?? []);
    const activeId = resolveActivePaneId(detail.panes, storedPaneId, detail.activePaneId);
    const index = Math.max(
      0,
      panes.findIndex((pane) => pane.id === activeId),
    );
    const active = panes[index];
    return active ? { detail, panes, index, active } : null;
  }, [detail, storedPaneId]);
}
