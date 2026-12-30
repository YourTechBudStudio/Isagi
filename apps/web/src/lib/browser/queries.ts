import { Effect } from 'effect';
import { Atom, AtomRegistry } from 'effect/reactivity';

import type {
  BrowserTargetId,
  NavigateBrowserInput,
  OpenBrowserInput,
  SetBrowserDevicePresetInput,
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
export const pendingAddressFocusPaneIdAtom = Atom.make<number | null>(null).pipe(
  // Nothing subscribes, and an unread atom is dropped before the pane gets to spend it.
  Atom.keepAlive,
);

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

export const goBackBrowserTarget = Effect.fn('goBackBrowserTarget')(function* (
  targetId: BrowserTargetId,
) {
  return yield* Effect.uninterruptible(RuntimeApi.use((api) => api.goBackBrowser(targetId)));
});

export const goForwardBrowserTarget = Effect.fn('goForwardBrowserTarget')(function* (
  targetId: BrowserTargetId,
) {
  return yield* Effect.uninterruptible(RuntimeApi.use((api) => api.goForwardBrowser(targetId)));
});

export const reloadBrowserTarget = Effect.fn('reloadBrowserTarget')(function* (
  targetId: BrowserTargetId,
  hard: boolean,
) {
  return yield* Effect.uninterruptible(
    RuntimeApi.use((api) => api.reloadBrowser(targetId, { hard })),
  );
});

/** The page's new viewport arrives on its stream, for every viewer. */
export const setBrowserDevicePreset = Effect.fn('setBrowserDevicePreset')(function* (
  targetId: BrowserTargetId,
  input: SetBrowserDevicePresetInput,
) {
  return yield* Effect.uninterruptible(
    RuntimeApi.use((api) => api.setBrowserDevicePreset(targetId, input)),
  );
});

/** Files and folders on the runtime's machine, for the address bar. */
export const suggestBrowserPaths = (text: string) =>
  RuntimeApi.use((api) => api.suggestProjectPaths(text, 12, true));

export const restartBrowserTarget = Effect.fn('restartBrowserTarget')(function* (
  targetId: BrowserTargetId,
  surfaceId: number,
) {
  return yield* Effect.uninterruptible(
    RuntimeApi.use((api) => api.restartBrowserTarget(targetId)),
  ).pipe(Effect.ensuring(revalidate(surfaceDetailAtom(surfaceId))));
});
