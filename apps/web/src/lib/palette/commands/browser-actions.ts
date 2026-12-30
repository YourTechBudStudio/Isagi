import { Globe } from 'lucide-react';

import { worktreeActionsCopy } from '../../../copy/index.js';
import { openBrowserFromPalette } from '../../browser/queries.js';
import type { PaletteCommand } from '../types.js';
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
      openBrowserFromPalette({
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
