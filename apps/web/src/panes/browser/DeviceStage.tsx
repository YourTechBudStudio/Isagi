import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent,
  type ReactNode,
} from 'react';

import { browserCopy } from '../../copy/index.js';
import { clampDeviceSize, type DeviceView, type Size } from '../../lib/browser/device.js';
import { deviceFrame } from './device-hardware.js';
import { DeviceBody } from './DeviceBody.js';

/** Room around the device for its drag handles. */
const GUTTER = 24;

/**
 * Holds the page's view. Without a device the view fills the pane; with one, it takes the device's drawn size inside a
 * recessed well. The page itself always renders at the device's real size: only this drawing is scaled. One tree for
 * both, so the view never remounts when the mode changes.
 */
export function DeviceStage({
  device,
  fit,
  locked = false,
  onResize,
  onScaleChange,
  children,
}: {
  readonly device: DeviceView | null;
  /** Shrink to fit; otherwise the device is drawn at 100% and scrolls. */
  readonly fit: boolean;
  /** The device's size is not the user's to change now: no drag handles, and a drag under way is dropped. */
  readonly locked?: boolean;
  /** Settles once the page has the new size, or refused it. */
  readonly onResize: (size: Size) => Promise<void>;
  readonly onScaleChange: (scale: number) => void;
  /** Given the size of the pane's page area and the overlay host covering it outside the device frame. */
  readonly children: (area: Size | null, overlayHost: HTMLDivElement | null) => ReactNode;
}) {
  const areaRef = useRef<HTMLDivElement>(null);
  const [overlayHost, setOverlayHost] = useState<HTMLDivElement | null>(null);
  const [area, setArea] = useState<Size | null>(null);
  const [draft, setDraft] = useState<Size | null>(null);
  const drag = useRef<{
    readonly x: number;
    readonly y: number;
    readonly from: Size;
    readonly spread: number;
    size: Size;
  } | null>(null);

  useLayoutEffect(() => {
    const element = areaRef.current;
    if (!element) return;
    const read = () => setArea({ width: element.clientWidth, height: element.clientHeight });
    read();
    const observer = new ResizeObserver(read);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // Turning the device off, from here or from another viewer, or locking it drops a drag that has not been released.
  const resizable = device !== null && !locked;
  useEffect(() => {
    if (resizable) return;
    drag.current = null;
    setDraft(null);
  }, [resizable]);

  // Hardware sits outside the page's size, so only the fit and the spacing count it.
  const frame = device ? deviceFrame(device) : null;
  const scale =
    device && frame && fit && area && area.width > 0
      ? Math.max(
          0.1,
          Math.min(
            1,
            (area.width - GUTTER * 2) / (device.width + frame.x * 2),
            (area.height - GUTTER * 2) / (device.height + frame.y * 2),
          ),
        )
      : 1;
  useEffect(() => onScaleChange(scale), [scale, onScaleChange]);

  // The scale holds still during a drag, and the page takes the new size on release.
  const shown = draft ?? device ?? { width: 0, height: 0 };
  const outer = {
    width: Math.round(shown.width * scale),
    height: Math.round(shown.height * scale),
  };
  const bezel = { x: (frame?.x ?? 0) * scale, y: (frame?.y ?? 0) * scale };
  const screenRadius = (frame?.hardware.screenRadius ?? 0) * scale;

  const edge = (axis: 'width' | 'height') => ({
    onPointerDown: (event: PointerEvent<HTMLElement>) => {
      if (event.button !== 0 || !device || !area) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      // A centred device grows on both sides, so its edge follows the pointer at double the delta.
      const centred = axis === 'width' && outer.width + (bezel.x + GUTTER) * 2 <= area.width;
      const from = { width: device.width, height: device.height };
      drag.current = {
        x: event.clientX,
        y: event.clientY,
        from,
        size: from,
        spread: centred ? 2 : 1,
      };
      setDraft(from);
    },
    onPointerMove: (event: PointerEvent<HTMLElement>) => {
      const current = drag.current;
      if (!current) return;
      const delta = axis === 'width' ? event.clientX - current.x : event.clientY - current.y;
      current.size = clampDeviceSize({
        ...current.from,
        [axis]: current.from[axis] + (delta * current.spread) / scale,
      });
      setDraft(current.size);
    },
    onPointerCancel: () => {
      drag.current = null;
      setDraft(null);
    },
    onLostPointerCapture: () => {
      const current = drag.current;
      if (!current) return;
      drag.current = null;
      const { size, from } = current;
      if (size.width === from.width && size.height === from.height) {
        setDraft(null);
        return;
      }
      // The outline stays until the page has the size, so the device does not jump back and forth.
      void onResize(size).finally(() => setDraft((latest) => (latest === size ? null : latest)));
    },
  });

  return (
    <div ref={areaRef} className="relative min-h-0 min-w-0 flex-1">
      <div
        data-browser-stage={device ? 'device' : 'pane'}
        className={`absolute inset-0 ${device ? `bg-scrim/70 ${fit ? 'overflow-hidden' : 'overflow-auto'}` : 'overflow-hidden'}`}
      >
        <div
          className={device ? 'mx-auto w-max' : 'size-full'}
          style={device ? { padding: `${GUTTER + bezel.y}px ${GUTTER + bezel.x}px` } : undefined}
        >
          <div
            data-browser-device={device?.presetId}
            className={device ? 'relative' : 'size-full'}
            style={device ? outer : undefined}
          >
            {frame ? <DeviceBody frame={frame} scale={scale} /> : null}
            <div
              className={device ? 'relative size-full overflow-hidden' : 'size-full'}
              style={device ? { borderRadius: screenRadius } : undefined}
            >
              {children(area, overlayHost)}
            </div>
            {draft ? (
              // Covers the page so it cannot take the pointer, and says what release will apply.
              <div
                data-browser-device-draft
                className="absolute inset-0 z-30 grid place-items-center bg-scrim/45 ring-1 ring-blue/60"
                style={{ borderRadius: screenRadius }}
              >
                <span className="rounded-md bg-canvas/90 px-2 py-1 font-mono text-[11px] text-fg tabular-nums">
                  {draft.width} × {draft.height}
                </span>
              </div>
            ) : null}
            {resizable ? (
              <>
                <div
                  title={browserCopy.device.dragWidth}
                  data-browser-device-edge="width"
                  {...edge('width')}
                  style={{ left: outer.width + bezel.x + 4 }}
                  className="group/grip absolute inset-y-0 grid w-4 cursor-ew-resize touch-none place-items-center"
                >
                  <span className="h-8 w-1 rounded-full bg-line/70 group-hover/grip:bg-blue/70" />
                </div>
                <div
                  title={browserCopy.device.dragHeight}
                  data-browser-device-edge="height"
                  {...edge('height')}
                  style={{ top: outer.height + bezel.y + 4 }}
                  className="group/grip absolute inset-x-0 grid h-4 cursor-ns-resize touch-none place-items-center"
                >
                  <span className="h-1 w-8 rounded-full bg-line/70 group-hover/grip:bg-blue/70" />
                </div>
              </>
            ) : null}
          </div>
        </div>
      </div>
      {/* Covers the pane's page area outside the device frame and its scrolling so prompts stay readable and unclipped. */}
      <div
        ref={setOverlayHost}
        data-browser-overlay-layer
        className="pointer-events-none absolute inset-0 z-40 overflow-hidden"
      />
    </div>
  );
}
