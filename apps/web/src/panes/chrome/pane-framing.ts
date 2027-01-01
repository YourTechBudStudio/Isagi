import { createContext, useContext } from 'react';

/**
 * Whether a pane draws its own frame: `framed` panes have a border, a header with their actions and
 * a right-click menu; `bare` panes are only their contents, because whatever hosts them shows the
 * title and offers the actions. `SurfaceLayout` decides, and it says nothing else about the host.
 */
export type PaneFraming = 'framed' | 'bare';

export const PaneFramingContext = createContext<PaneFraming>('framed');

export function usePaneFraming(): PaneFraming {
  return useContext(PaneFramingContext);
}
