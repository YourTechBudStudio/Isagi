import { useMemo, useState, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';

/** The inline sidebar's width range while the pane is wide. */
export const sidebarWidthRange = { min: 300, max: 640, initial: 440 } as const;

/** The resizer's pointer handlers. */
export interface SidebarResizeHandlers {
  readonly onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
  readonly onPointerMove: (event: ReactPointerEvent<HTMLElement>) => void;
  readonly onPointerUp: (event: ReactPointerEvent<HTMLElement>) => void;
  readonly onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => void;
  readonly onLostPointerCapture: () => void;
}

/**
 * The inline sidebar's width and its drag. The resizer captures the pointer on its press, so the
 * drag follows from the very first move, over the transcript too; `resizing` turns the width
 * transition off meanwhile.
 */
export function useSidebarResize(splitRef: RefObject<HTMLElement | null>) {
  const [width, setWidth] = useState<number>(sidebarWidthRange.initial);
  const [resizing, setResizing] = useState(false);
  const handlers = useMemo<SidebarResizeHandlers>(() => {
    const end = () => setResizing(false);
    return {
      onPointerDown: (event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        setResizing(true);
      },
      onPointerMove: (event) => {
        if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
        const rect = splitRef.current?.getBoundingClientRect();
        if (!rect) return;
        setWidth(
          Math.max(
            sidebarWidthRange.min,
            Math.min(sidebarWidthRange.max, rect.right - event.clientX),
          ),
        );
      },
      onPointerUp: end,
      onPointerCancel: end,
      onLostPointerCapture: end,
    };
  }, [splitRef]);
  return { width, resizing, handlers };
}
