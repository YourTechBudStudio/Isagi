import { Effect } from 'effect';
import { Atom, AtomRegistry } from 'effect/reactivity';

import type {
  BrowserTargetId,
  NavigateBrowserInput,
  OpenBrowserInput,
} from '@isagi/shared/contracts';

import { RuntimeApi } from '../runtime/client.js';
import { revalidate } from '../state/policy.js';
import { commitLaunchSessionSuccess } from '../workspace/commits.js';
import { surfaceDetailAtom } from '../workspace/queries.js';

const registryNow = AtomRegistry.AtomRegistry;

/**
 * Transient session-scoped handoff: when a fresh blank browser pane is created (from the palette,
 * worktree menu, empty surface, or splitting an existing browser pane), its pane ID is recorded
 * here so `BrowserPane`'s focus target focuses and selects the address bar instead of the page
 * canvas.
 */
export const pendingAddressFocusPaneIdAtom = Atom.make<number | null>(null);

export const openBrowserFromPalette = Effect.fn('openBrowserFromPalette')(function* (
  input: OpenBrowserInput,
) {
  const output = yield* Effect.uninterruptible(RuntimeApi.use((api) => api.openBrowser(input)));
  if (input.initialUrl === null) {
    const registry = yield* registryNow;
    registry.set(pendingAddressFocusPaneIdAtom, output.paneId);
  }
  if (input.placement.kind === 'split' || input.placement.kind === 'empty_surface') {
    yield* revalidate(surfaceDetailAtom(output.surfaceId));
  }
  yield* commitLaunchSessionSuccess(output);
  return output;
});

export const navigateBrowserTarget = Effect.fn('navigateBrowserTarget')(function* (
  targetId: BrowserTargetId,
  input: NavigateBrowserInput,
) {
  return yield* Effect.uninterruptible(
    RuntimeApi.use((api) => api.navigateBrowser(targetId, input)),
  );
});

export const restartBrowserTarget = Effect.fn('restartBrowserTarget')(function* (
  targetId: BrowserTargetId,
  surfaceId: number,
) {
  return yield* Effect.uninterruptible(
    RuntimeApi.use((api) => api.restartBrowserTarget(targetId)),
  ).pipe(Effect.ensuring(revalidate(surfaceDetailAtom(surfaceId))));
});
