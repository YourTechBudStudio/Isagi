import type { SurfaceDetail, SurfacePane } from '@isagi/shared/contracts';

import { PtyPane } from './PtyPane.js';

/**
 * The terminal interface of a pane: a PTY, attached and presented by `PtyPane`. One of the pane
 * controllers `WorkspacePane` dispatches to, alongside `FluidcastController`, `GuiController`, and
 * `EditorPaneContainer`; each owns everything its interface mounts, so switching interfaces never
 * leaves one attached behind another.
 */
export function TerminalController(props: {
  readonly pane: SurfacePane;
  readonly surface: SurfaceDetail;
  readonly focused: boolean;
  readonly onFocus: () => void;
}) {
  return <PtyPane {...props} />;
}
