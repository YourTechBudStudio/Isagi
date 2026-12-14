import type { SurfaceDetail, SurfacePane } from '@isagi/shared/contracts';

import { PtyPane } from '../routes/workspace/PtyPane.js';

/**
 * The terminal interface of a pane: a PTY, attached and presented by `PtyPane`. One of the three
 * pane controllers `Surface` dispatches to, alongside `FluidcastController` and `GuiController`;
 * each owns everything its interface mounts, so switching interfaces never leaves one attached
 * behind another.
 */
export function TerminalController(props: {
  readonly pane: SurfacePane;
  readonly surface: SurfaceDetail;
  readonly focused: boolean;
  readonly onFocus: () => void;
}) {
  return <PtyPane {...props} />;
}
