import { useState, type ReactNode, type RefObject } from 'react';

import { FLOATING_PANELS_RESERVE_PX } from '../../../components/phone/index.js';

/**
 * Where a phone shows the page: all of the pane, with the floating panels over its bottom. The page's
 * prompts get the room above them, at their own size however small the page is drawn.
 */
export function PhoneStage({
  stageRef,
  over,
  panels,
  children,
}: {
  readonly stageRef: RefObject<HTMLDivElement | null>;
  /** Shown over the page and under the panels. */
  readonly over: ReactNode;
  readonly panels: ReactNode;
  readonly children: (overlayHost: HTMLDivElement | null) => ReactNode;
}) {
  const [overlayHost, setOverlayHost] = useState<HTMLDivElement | null>(null);
  return (
    <div className="relative min-h-0 min-w-0 flex-1">
      <div ref={stageRef} className="absolute inset-0 isolate">
        {children(overlayHost)}
        <div
          ref={setOverlayHost}
          data-browser-overlay-layer
          style={{ bottom: FLOATING_PANELS_RESERVE_PX }}
          className="pointer-events-none absolute inset-x-0 top-0 z-40 overflow-hidden"
        />
        {over}
      </div>
      {panels}
    </div>
  );
}
