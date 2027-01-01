import { useAtomValue } from '@effect/atom-react';
import type { CSSProperties, PointerEvent, ReactNode, RefObject } from 'react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import type { SurfaceDetail, SurfaceLayoutNode, SurfacePane } from '@isagi/shared/contracts';

import { useRegistry } from '../../lib/state/registry.js';
import { runApp } from '../../lib/state/runtime.js';
import {
  activatePane,
  paneFocusKey,
  syncActivePaneFromSurfaceDetail,
  trackPointerPress,
} from '../../lib/workspace/activation.js';
import { setSplitWeightsFromSurface } from '../../lib/workspace/commits.js';
import {
  resolveActivePaneId,
  resolvePaneFocusAfterDetailChange,
} from '../../lib/workspace/model.js';
import { activePaneBySurfaceAtom } from '../../lib/workspace/store.js';
import {
  computeLayoutGeometry,
  PANE_SWIPE_OFFSET_VAR,
  paneReadingOrder,
  visitLayoutLeaves,
  type DividerGeom,
  type Rect,
} from '../../lib/workspace/surface-geometry.js';
import { PaneFramingContext } from '../../panes/chrome/pane-framing.js';
import { EmptySurface } from './EmptySurface.js';

const MIN_PANE_SIZE_PX = 160;

/** `split` lays panes out as the desktop split; `single` shows only the active one, full size. */
export type SurfaceLayoutMode = 'split' | 'single';

interface SurfaceLayoutProps {
  readonly mode?: SurfaceLayoutMode;
  readonly detail: SurfaceDetail;
  readonly renderPane: (input: {
    readonly pane: SurfacePane;
    readonly focused: boolean;
    readonly onFocus: () => void;
  }) => ReactNode;
}

/**
 * Renders a surface's panes from its layout tree. Panes are a flat, `pane.id`-keyed
 * list positioned by geometry derived from the weights — the tree controls geometry,
 * never React identity. This is deliberate: nesting pane components in the tree DOM
 * made a pane remount whenever a split wrapped it (its key changed), tearing down and
 * reclaiming its PTY attachment. A flat keyed list keeps each pane mounted across
 * restructures. Dividers are an absolutely-positioned overlay over the inter-pane gutters.
 *
 * In `single` mode the same list gives every pane the whole area and slides the active one into
 * view; the rest wait to the side, mounted, full size and inert, so switching never remounts a pane
 * or refits a terminal.
 */
export function SurfaceLayout({ mode = 'split', detail, renderPane }: SurfaceLayoutProps) {
  const registry = useRegistry();
  const selectStoredPaneId = useCallback(
    (activePaneBySurfaceId: Readonly<Record<number, number>>) => activePaneBySurfaceId[detail.id],
    [detail.id],
  );
  const storedPaneId = useAtomValue(activePaneBySurfaceAtom, selectStoredPaneId);
  const focusedPaneId = resolveActivePaneId(detail.panes, storedPaneId, detail.activePaneId);
  const previousPaneIds = useRef<ReadonlySet<number> | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const dragState = useRef<DragState | null>(null);
  const [localLayout, setLocalLayout] = useState<SurfaceLayoutNode | null>(null);
  const visibleLayout = localLayout ?? detail.layout;
  const geometry = useMemo(() => computeLayoutGeometry(visibleLayout), [visibleLayout]);
  const paneOrder = useMemo(() => paneReadingOrder(detail.layout), [detail.layout]);
  const layoutDiagnostics = useMemo(
    () => collectLayoutDiagnostics(detail.layout, detail.panes),
    [detail.layout, detail.panes],
  );

  // Pane focus waits for the pointer's release, so it never cuts a text selection short.
  useEffect(() => trackPointerPress(registry, window), [registry]);

  useEffect(() => {
    const nextFocusedPaneId = resolvePaneFocusAfterDetailChange({
      panes: detail.panes,
      storedPaneId,
      detailActivePaneId: detail.activePaneId,
      previousPaneIds: previousPaneIds.current,
    });
    previousPaneIds.current = new Set(detail.panes.map((pane) => pane.id));
    if (nextFocusedPaneId !== null) {
      syncActivePaneFromSurfaceDetail(registry, {
        worktreeId: detail.worktreeId,
        surfaceId: detail.id,
        panes: detail.panes,
        detailActivePaneId: detail.activePaneId,
        preferredPaneId: nextFocusedPaneId,
      });
    }
  }, [registry, detail.id, detail.worktreeId, detail.panes, detail.activePaneId, storedPaneId]);

  useEffect(() => {
    for (const paneId of layoutDiagnostics.missingPaneIds) {
      console.warn('[surface] layout leaf references missing pane', {
        surfaceId: detail.id,
        paneId,
      });
    }
    for (const paneId of layoutDiagnostics.unplacedPaneIds) {
      console.warn('[surface] pane is absent from layout tree', {
        surfaceId: detail.id,
        paneId,
      });
    }
  }, [detail.id, layoutDiagnostics]);

  // `inert` leaves focus where it was until the browser next renders. Letting go at once closes the
  // phone's keyboard with the pane that owned it; the arriving pane is not handed that focus.
  useLayoutEffect(() => {
    if (mode !== 'single') return;
    const active = document.activeElement;
    if (
      active instanceof HTMLElement &&
      containerRef.current?.contains(active) &&
      active.closest('[data-pane-slot="waiting"]') !== null
    ) {
      active.blur();
    }
  }, [mode, focusedPaneId]);

  const layout = detail.layout;
  if (layout === null || detail.panes.length === 0) {
    return <EmptySurface worktreeId={detail.worktreeId} surfaceId={detail.id} />;
  }

  const single = mode === 'single';
  const activeIndex = focusedPaneId === null ? 0 : paneOrder.indexOf(focusedPaneId);

  const startDrag = (input: DragState) => {
    dragState.current = input;
    setLocalLayout(layout);
  };
  const moveDrag = (event: PointerEvent<HTMLElement>) => {
    const drag = dragState.current;
    if (!drag) return;
    const axisLength = drag.axis === 'row' ? drag.containerWidth : drag.containerHeight;
    if (axisLength <= 0) return;
    const coordinate = drag.axis === 'row' ? event.clientX : event.clientY;
    const deltaWeight = (coordinate - drag.startCoordinate) / axisLength;
    const nextWeights = resizeAdjacentWeights({
      weights: drag.weights,
      dividerIndex: drag.dividerIndex,
      deltaWeight,
      minWeight: Math.min(MIN_PANE_SIZE_PX / axisLength, drag.pairTotal / 2),
    });
    dragState.current = { ...drag, latestWeights: nextWeights };
    setLocalLayout(
      (current) => setWeightsInLayout(current ?? layout, drag.nodeId, nextWeights) ?? current,
    );
  };
  const endDrag = () => {
    const drag = dragState.current;
    dragState.current = null;
    if (!drag) return;
    const weights = drag.latestWeights ?? drag.weights;
    void runApp(
      registry,
      setSplitWeightsFromSurface({
        surfaceId: detail.id,
        weights: { nodeId: drag.nodeId, weights },
      }),
    )
      .catch((error: unknown) => {
        console.warn('[surface] split resize commit failed', {
          surfaceId: detail.id,
          nodeId: drag.nodeId,
          error,
        });
      })
      .finally(() => {
        setLocalLayout(null);
      });
  };

  return (
    <PaneFramingContext.Provider value={single ? 'bare' : 'framed'}>
      <div
        ref={containerRef}
        className={`relative h-full min-h-0 min-w-0 ${single ? 'overflow-hidden' : ''}`}
      >
        {detail.panes.map((pane) => {
          const rect = geometry.paneRects.get(pane.id);
          if (!rect) {
            return null;
          }
          return (
            <div
              key={pane.id}
              data-pane-focus-key={paneFocusKey(detail.id, pane.id)}
              {...(single
                ? {
                    'data-pane-slot': pane.id === focusedPaneId ? 'active' : 'waiting',
                    'data-pane-id': pane.id,
                    inert: pane.id !== focusedPaneId,
                    className:
                      'absolute inset-0 flex min-h-0 min-w-0 transition-transform duration-surface ease-expo in-data-pane-swiping:transition-none motion-reduce:transition-none',
                    style: singlePaneStyle(paneOrder.indexOf(pane.id) - activeIndex),
                  }
                : {
                    className: 'absolute flex min-h-0 min-w-0 p-1',
                    style: rectStyle(rect),
                  })}
            >
              {renderPane({
                pane,
                focused: pane.id === focusedPaneId,
                onFocus: () =>
                  activatePane(registry, {
                    worktreeId: detail.worktreeId,
                    surfaceId: detail.id,
                    paneId: pane.id,
                  }),
              })}
            </div>
          );
        })}
        {(single ? [] : geometry.dividers).map((divider) => (
          <SplitDivider
            key={divider.key}
            divider={divider}
            containerRef={containerRef}
            onDragStart={startDrag}
            onDragMove={moveDrag}
            onDragEnd={endDrag}
          />
        ))}
      </div>
    </PaneFramingContext.Provider>
  );
}

/** One pane's place in the row, in whole panes from the active one, with a sliver between them. */
function singlePaneStyle(distance: number): CSSProperties {
  return {
    transform: `translate3d(calc(${distance} * (100% + 12px) + var(${PANE_SWIPE_OFFSET_VAR}, 0px)), 0, 0)`,
  };
}

function rectStyle(rect: Rect): CSSProperties {
  return {
    left: `${rect.x * 100}%`,
    top: `${rect.y * 100}%`,
    width: `${rect.w * 100}%`,
    height: `${rect.h * 100}%`,
  };
}

function SplitDivider({
  divider,
  containerRef,
  onDragStart,
  onDragMove,
  onDragEnd,
}: {
  readonly divider: DividerGeom;
  readonly containerRef: RefObject<HTMLDivElement | null>;
  readonly onDragStart: (input: DragState) => void;
  readonly onDragMove: (event: PointerEvent<HTMLElement>) => void;
  readonly onDragEnd: () => void;
}) {
  const isRow = divider.axis === 'row';
  const style: CSSProperties = isRow
    ? {
        left: `${divider.position * 100}%`,
        top: `${divider.rect.y * 100}%`,
        height: `${divider.rect.h * 100}%`,
        width: '8px',
        transform: 'translateX(-50%)',
      }
    : {
        top: `${divider.position * 100}%`,
        left: `${divider.rect.x * 100}%`,
        width: `${divider.rect.w * 100}%`,
        height: '8px',
        transform: 'translateY(-50%)',
      };
  const lineClass = isRow
    ? 'h-full w-px group-hover/divider:bg-blue/55 group-data-[dragging=true]/divider:bg-blue/70'
    : 'h-px w-full group-hover/divider:bg-blue/55 group-data-[dragging=true]/divider:bg-blue/70';

  return (
    <div
      role="separator"
      aria-orientation={isRow ? 'vertical' : 'horizontal'}
      tabIndex={-1}
      data-dragging="false"
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        const container = containerRef.current;
        if (!container) return;
        event.preventDefault();
        event.stopPropagation();
        event.currentTarget.setPointerCapture(event.pointerId);
        event.currentTarget.dataset.dragging = 'true';
        const rect = container.getBoundingClientRect();
        const leftWeight = divider.weights[divider.dividerIndex] ?? 0;
        const rightWeight = divider.weights[divider.dividerIndex + 1] ?? 0;
        onDragStart({
          nodeId: divider.nodeId,
          axis: divider.axis,
          dividerIndex: divider.dividerIndex,
          weights: [...divider.weights],
          pairTotal: leftWeight + rightWeight,
          // The split occupies only a fraction of the container along its axis;
          // scale by that fraction so a px drag maps to the right weight delta.
          containerWidth: rect.width * divider.rect.w,
          containerHeight: rect.height * divider.rect.h,
          startCoordinate: isRow ? event.clientX : event.clientY,
        });
      }}
      onPointerMove={onDragMove}
      onPointerUp={(event) => {
        event.currentTarget.dataset.dragging = 'false';
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
        onDragEnd();
      }}
      onPointerCancel={(event) => {
        event.currentTarget.dataset.dragging = 'false';
        onDragEnd();
      }}
      className={`group/divider absolute z-10 flex items-center justify-center touch-none ${
        isRow ? 'cursor-col-resize' : 'cursor-row-resize'
      }`}
      style={style}
    >
      <span
        aria-hidden
        className={`rounded-full bg-line/20 transition-colors duration-micro ease-expo ${lineClass}`}
      />
    </div>
  );
}

interface DragState {
  readonly nodeId: string;
  readonly axis: 'row' | 'column';
  readonly dividerIndex: number;
  readonly weights: readonly number[];
  readonly pairTotal: number;
  readonly containerWidth: number;
  readonly containerHeight: number;
  readonly startCoordinate: number;
  readonly latestWeights?: readonly number[] | undefined;
}

function resizeAdjacentWeights({
  weights,
  dividerIndex,
  deltaWeight,
  minWeight,
}: {
  readonly weights: readonly number[];
  readonly dividerIndex: number;
  readonly deltaWeight: number;
  readonly minWeight: number;
}) {
  const next = [...weights];
  const left = weights[dividerIndex] ?? 0;
  const right = weights[dividerIndex + 1] ?? 0;
  const pairTotal = left + right;
  const nextLeft = clamp(left + deltaWeight, minWeight, pairTotal - minWeight);
  next[dividerIndex] = roundWeight(nextLeft);
  next[dividerIndex + 1] = roundWeight(pairTotal - nextLeft);
  return next;
}

function setWeightsInLayout(
  layout: SurfaceLayoutNode,
  nodeId: string,
  weights: readonly number[],
): SurfaceLayoutNode | null {
  if (layout.nodeId === nodeId) {
    return layout.kind === 'split' ? { ...layout, sizing: 'manual', weights } : null;
  }
  if (layout.kind === 'leaf') return layout;
  let changed = false;
  const children = layout.children.map((child) => {
    const next = setWeightsInLayout(child, nodeId, weights);
    if (!next) return child;
    changed = changed || next !== child;
    return next;
  });
  return changed ? { ...layout, children } : layout;
}

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

function roundWeight(weight: number) {
  return Math.round(weight * 1_000_000) / 1_000_000;
}

function collectLayoutDiagnostics(
  layout: SurfaceLayoutNode | null,
  panes: readonly SurfacePane[],
): {
  readonly missingPaneIds: readonly number[];
  readonly unplacedPaneIds: readonly number[];
} {
  const placedPaneIds = new Set<number>();
  const missingPaneIds: number[] = [];
  const paneIds = new Set(panes.map((pane) => pane.id));

  if (layout)
    visitLayoutLeaves(layout, (paneId) => {
      placedPaneIds.add(paneId);
      if (!paneIds.has(paneId)) {
        missingPaneIds.push(paneId);
      }
    });

  return {
    missingPaneIds,
    unplacedPaneIds: panes.map((pane) => pane.id).filter((paneId) => !placedPaneIds.has(paneId)),
  };
}
