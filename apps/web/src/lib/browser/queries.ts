import { Effect } from 'effect';
import { Atom, AtomRegistry } from 'effect/reactivity';

import type {
  BrowserTargetId,
  CreateEphemeralBrowserInput,
  NavigateBrowserInput,
  OpenBrowserInput,
  PromoteBrowserInput,
  RespondBrowserControlRequestInput,
  SetBrowserDevicePresetInput,
} from '@isagi/shared/contracts';

import { RuntimeApi } from '../runtime/client.js';
import { revalidate } from '../state/policy.js';
import { commitLaunchSessionSuccess } from '../workspace/commits.js';
import { surfaceDetailAtom } from '../workspace/queries.js';
import { closeDrawer } from '../workspace/store.js';
import { focusedBrowserPaneAtom } from './focused-pane.js';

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

/** Opens a new browser pane and goes to it. A blank one starts in the address bar. */
export const openBrowserPane = Effect.fn('openBrowserPane')(function* (input: OpenBrowserInput) {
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

/**
 * Opens a command's URL in Isagi's browser. The runtime reuses the app's pane when it has one. An open command drawer
 * closes first, because the pane cannot take the keyboard from behind it.
 */
export const openCommandUrl = Effect.fn('openCommandUrl')(function* (
  worktreeId: number,
  url: string,
) {
  const registry = yield* registryNow;
  const preferredPaneId = registry.get(focusedBrowserPaneAtom)?.paneId ?? null;
  const output = yield* Effect.uninterruptible(
    RuntimeApi.use((api) => api.openBrowserForUrl({ worktreeId, url, preferredPaneId })),
  );
  closeDrawer(registry);
  yield* commitLaunchSessionSuccess(output);
  return output;
});

/** A live page for the chat sidebar. Whoever asked for it closes it. */
export const createSidebarPage = Effect.fn('createSidebarPage')(function* (
  input: CreateEphemeralBrowserInput,
) {
  return yield* Effect.uninterruptible(RuntimeApi.use((api) => api.createEphemeralBrowser(input)));
});

export const closeSidebarPage = Effect.fn('closeSidebarPage')(function* (
  targetId: BrowserTargetId,
) {
  return yield* Effect.uninterruptible(
    RuntimeApi.use((api) => api.closeEphemeralBrowser(targetId)),
  );
});

/** Puts a chat artifact in its own surface and goes there. A live sidebar page moves without reloading. */
export const promoteArtifact = Effect.fn('promoteArtifact')(function* (input: PromoteBrowserInput) {
  const output = yield* Effect.uninterruptible(
    RuntimeApi.use((api) => api.promoteBrowserArtifact(input)),
  );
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

// A change of control arrives on the page's stream and as `browser_session_changed`, for every viewer.

/** Takes control for the user, ending an agent's hold. */
export const takeBrowserControl = Effect.fn('takeBrowserControl')(function* (
  browserSessionId: number,
) {
  return yield* Effect.uninterruptible(
    RuntimeApi.use((api) => api.takeBrowserControl(browserSessionId)),
  );
});

/** Lets go of the user's control. An agent waiting for it gets it. */
export const releaseBrowserControl = Effect.fn('releaseBrowserControl')(function* (
  browserSessionId: number,
) {
  return yield* Effect.uninterruptible(
    RuntimeApi.use((api) => api.releaseBrowserControl(browserSessionId, { actor: 'human' })),
  );
});

export const respondBrowserControlRequest = Effect.fn('respondBrowserControlRequest')(function* (
  browserSessionId: number,
  requestId: string,
  input: RespondBrowserControlRequestInput,
) {
  return yield* Effect.uninterruptible(
    RuntimeApi.use((api) => api.respondBrowserControlRequest(browserSessionId, requestId, input)),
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
