import type { SurfaceLayoutNode } from '@isagi/shared/contracts';

/**
 * How far a swipe has carried the panes of a `single` layout. Set on each pane slot and read by its
 * transform, so following a finger never renders React.
 */
export const PANE_SWIPE_OFFSET_VAR = '--pane-swipe-offset';

/** A node's rectangle as fractions (0..1) of the surface container. */
export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface DividerGeom {
  readonly key: string;
  readonly nodeId: string;
  readonly axis: 'row' | 'column';
  readonly dividerIndex: number;
  readonly weights: readonly number[];
  /** The owning split's rect — its axis pixel span drives drag math. */
  readonly rect: Rect;
  /** Boundary position along the split axis, as a container fraction (0..1). */
  readonly position: number;
}

/**
 * Walks the layout tree once, producing each pane's rectangle and each split's
 * divider geometry as container fractions. Weights are treated as proportions of
 * their split; a degenerate (all-zero) split falls back to equal shares.
 */
export function computeLayoutGeometry(layout: SurfaceLayoutNode | null): {
  readonly paneRects: ReadonlyMap<number, Rect>;
  readonly dividers: readonly DividerGeom[];
} {
  const paneRects = new Map<number, Rect>();
  const dividers: DividerGeom[] = [];

  const walk = (node: SurfaceLayoutNode, rect: Rect) => {
    if (node.kind === 'leaf') {
      paneRects.set(node.paneId, rect);
      return;
    }
    const sum = node.weights.reduce((acc, weight) => acc + Math.max(0, weight), 0);
    let cursor = node.axis === 'row' ? rect.x : rect.y;
    node.children.forEach((child, index) => {
      const fraction =
        sum > 0 ? Math.max(0, node.weights[index] ?? 0) / sum : 1 / node.children.length;
      const childRect: Rect =
        node.axis === 'row'
          ? { x: cursor, y: rect.y, w: rect.w * fraction, h: rect.h }
          : { x: rect.x, y: cursor, w: rect.w, h: rect.h * fraction };
      walk(child, childRect);
      cursor += node.axis === 'row' ? rect.w * fraction : rect.h * fraction;
      if (index < node.children.length - 1) {
        dividers.push({
          key: `${node.nodeId}:${index}`,
          nodeId: node.nodeId,
          axis: node.axis,
          dividerIndex: index,
          weights: node.weights,
          rect,
          position: cursor,
        });
      }
    });
  };

  if (layout) walk(layout, { x: 0, y: 0, w: 1, h: 1 });
  return { paneRects, dividers };
}

/**
 * Pane ids in the desktop split's reading order: the layout tree's leaves, first to last. A phone
 * shows one pane at a time and pages through them in this order.
 */
export function paneReadingOrder(layout: SurfaceLayoutNode | null): readonly number[] {
  const order: number[] = [];
  if (layout) visitLayoutLeaves(layout, (paneId) => order.push(paneId));
  return order;
}

export function visitLayoutLeaves(layout: SurfaceLayoutNode, visit: (paneId: number) => void) {
  if (layout.kind === 'leaf') {
    visit(layout.paneId);
    return;
  }
  layout.children.forEach((child) => visitLayoutLeaves(child, visit));
}
