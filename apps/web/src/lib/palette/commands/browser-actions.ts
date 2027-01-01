import {
  ArrowLeft,
  ArrowRight,
  Copy,
  Globe,
  Hand,
  Maximize,
  RotateCcwSquare,
  RotateCw,
  SquareCode,
  TextCursorInput,
} from 'lucide-react';

import { browserCopy, worktreeActionsCopy } from '../../../copy/index.js';
import type { FocusedBrowserPane } from '../../browser/focused-pane.js';
import { openBrowserPane, pendingAddressFocusPaneIdAtom } from '../../browser/queries.js';
import type { IconType } from '../../icon.js';
import type { PaletteCommand, PaletteContext } from '../types.js';
import { emptySurfaceIdFromValues, worktreeIdFromValues } from './worktree-target.js';

/**
 * Starts a blank durable browser pane in the active worktree (or fills an empty surface when
 * `intoSurfaceId` is supplied) and focuses its address bar.
 */
export const startBrowserSessionCommand: PaletteCommand = {
  id: 'start-browser-session',
  label: worktreeActionsCopy.startBrowser,
  icon: Globe,
  group: 'worktree-actions',
  available: (ctx) => Boolean(ctx.activeWorktree) && ctx.activeProject?.status === 'present',
  run: async (values, ctx) => {
    const worktreeId = worktreeIdFromValues(values, ctx);
    if (worktreeId === null) {
      return;
    }
    const emptySurfaceId = emptySurfaceIdFromValues(values, ctx);
    await ctx.app(
      openBrowserPane({
        worktreeId,
        placement:
          emptySurfaceId !== null
            ? { kind: 'empty_surface', surfaceId: emptySurfaceId }
            : { kind: 'new_surface' },
        initialUrl: null,
      }),
    );
  },
};

export const browserActionCommands: readonly PaletteCommand[] = [startBrowserSessionCommand];

/** A command for the browser pane the palette was opened from. Listed only while there is one. */
function focusedPaneCommand(input: {
  readonly id: string;
  readonly label: string;
  readonly icon: IconType;
  readonly available?: (pane: FocusedBrowserPane) => boolean;
  readonly run: (pane: FocusedBrowserPane, ctx: PaletteContext) => void;
}): PaletteCommand {
  return {
    id: input.id,
    label: input.label,
    icon: input.icon,
    group: 'browser',
    available: ({ focusedBrowserPane: pane }) => pane !== null && (input.available?.(pane) ?? true),
    run: (_values, ctx) => {
      if (ctx.focusedBrowserPane) input.run(ctx.focusedBrowserPane, ctx);
    },
  };
}

/** While an agent holds the page, nothing here may change it. */
const agentHolds = ({ control }: FocusedBrowserPane) =>
  control === 'starting' || control === 'driving';

export const focusedBrowserCommands: readonly PaletteCommand[] = [
  focusedPaneCommand({
    id: 'browser-take-control',
    label: browserCopy.commands.takeControl,
    icon: Hand,
    available: (pane) => pane.control === 'driving',
    run: (pane) => pane.commands.takeControl(),
  }),
  focusedPaneCommand({
    id: 'browser-release-control',
    label: browserCopy.commands.releaseControl,
    icon: Hand,
    available: (pane) => pane.control === 'human',
    run: (pane) => pane.commands.releaseControl(),
  }),
  focusedPaneCommand({
    id: 'browser-toggle-devtools',
    label: browserCopy.commands.toggleDevTools,
    icon: SquareCode,
    available: (pane) => pane.canToggleDevTools,
    run: (pane) => pane.commands.toggleDevTools(),
  }),
  focusedPaneCommand({
    id: 'browser-reload',
    label: browserCopy.commands.reload,
    icon: RotateCw,
    available: (pane) => pane.hasPage && !agentHolds(pane),
    run: (pane) => pane.commands.reload(false),
  }),
  focusedPaneCommand({
    id: 'browser-hard-reload',
    label: browserCopy.commands.hardReload,
    icon: RotateCw,
    available: (pane) => pane.hasPage && !agentHolds(pane),
    run: (pane) => pane.commands.reload(true),
  }),
  focusedPaneCommand({
    id: 'browser-back',
    label: browserCopy.commands.back,
    icon: ArrowLeft,
    available: (pane) => pane.canGoBack && !agentHolds(pane),
    run: (pane) => pane.commands.back(),
  }),
  focusedPaneCommand({
    id: 'browser-forward',
    label: browserCopy.commands.forward,
    icon: ArrowRight,
    available: (pane) => pane.canGoForward && !agentHolds(pane),
    run: (pane) => pane.commands.forward(),
  }),
  focusedPaneCommand({
    id: 'browser-focus-address',
    label: browserCopy.commands.focusAddress,
    icon: TextCursorInput,
    available: (pane) => pane.canFocusAddress,
    // The palette hands focus back to the pane as it closes, and the pane spends this on its address bar.
    run: (pane, ctx) => ctx.registry.set(pendingAddressFocusPaneIdAtom, pane.paneId),
  }),
  focusedPaneCommand({
    id: 'browser-copy-url',
    label: browserCopy.commands.copyUrl,
    icon: Copy,
    available: (pane) => pane.hasPage,
    run: (pane) => pane.commands.copyUrl(),
  }),
  focusedPaneCommand({
    id: 'browser-rotate-viewport',
    label: browserCopy.commands.rotateViewport,
    icon: RotateCcwSquare,
    available: (pane) => pane.isEmulated && !agentHolds(pane),
    run: (pane) => pane.commands.rotateViewport(),
  }),
  focusedPaneCommand({
    id: 'browser-reset-viewport',
    label: browserCopy.commands.resetViewport,
    icon: Maximize,
    available: (pane) => pane.isEmulated && !agentHolds(pane),
    run: (pane) => pane.commands.resetViewport(),
  }),
];
