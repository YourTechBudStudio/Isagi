import { Context, Effect, Layer } from 'effect';

import type { BrowserViewportState } from '@isagi/shared/contracts';

import { BrowserLaunchFailed, truncateDiagnostic, type BrowserHostError } from '../errors.js';
import { ChromiumHost, type ChromiumConnection, type ManagedBrowserPage } from '../host/process.js';
import { DEFAULT_BROWSER_VIEWPORT } from '../types.js';

/**
 * Distinct page lifecycle events emitted by a live target.
 *
 * URL changes come ONLY from committed main-frame navigations (`committed`).
 * Loading and title events deliberately carry no URL so a slow/hanging load
 * or post-load title update can never overwrite an address the user entered.
 */
export type TargetEvent =
  | {
      readonly kind: 'committed';
      readonly url: string;
      readonly navigationSeq: number;
    }
  | {
      readonly kind: 'history';
      readonly canGoBack: boolean;
      readonly canGoForward: boolean;
      readonly navigationSeq: number;
    }
  | {
      readonly kind: 'loading';
      readonly isLoading: boolean;
      readonly flushNow: boolean;
      readonly navigationSeq: number;
    }
  | {
      readonly kind: 'title';
      readonly title: string | null;
      readonly navigationSeq: number;
    };

export interface BrowserTargetCallbacks {
  readonly onEvent: (event: TargetEvent) => void;
}

export interface LiveBrowserTarget {
  readonly cdpTargetId: string;
  readonly viewport: BrowserViewportState;
  /**
   * Advances the target's navigation sequence and registers the pending user navigation URL
   * synchronously so old-page commits, `pushState` updates, and late titles cannot overwrite
   * the user's address while the new navigation is pending.
   */
  readonly beginNavigation: (navigationSeq: number, url: string) => void;
  readonly navigate: (url: string) => Effect.Effect<void, BrowserLaunchFailed>;
  readonly goBack: () => Effect.Effect<boolean>;
  readonly goForward: () => Effect.Effect<boolean>;
  readonly reload: (hard: boolean) => Effect.Effect<boolean>;
  readonly close: () => Effect.Effect<void>;
}

export interface BrowserTargetDriverShape {
  /**
   * Ensures Chromium is running (calling `ToolProvisioning.requireReady('chromium')` and
   * spawning if needed). Called BEFORE taking any per-target durable lock.
   */
  readonly ensureReady: Effect.Effect<void, BrowserHostError>;
  /**
   * Creates a new window on the already-running Chromium without launching Chromium.
   * If Chromium crashed since `ensureReady`, fails immediately with `chromium_crashed`.
   */
  readonly createTarget: (
    callbacks: BrowserTargetCallbacks,
  ) => Effect.Effect<LiveBrowserTarget, BrowserHostError>;
  readonly onCrash: (listener: () => void) => () => void;
}

/**
 * Runs in an isolated CDP world (`__isagi_internal`) on every top-level document so dynamic
 * `document.title` updates after load are pushed via `Runtime.bindingCalled` without polluting
 * the page's main-world globals.
 */
const TITLE_OBSERVER_WORLD = '__isagi_internal';
const TITLE_OBSERVER_BINDING = '__isagiTitleChanged';
const TITLE_OBSERVER_SCRIPT = `(() => {
  if (globalThis !== globalThis.top) return;
  let last = null;
  const emit = () => {
    const next = typeof document.title === 'string' ? document.title : '';
    if (next === last) return;
    last = next;
    try {
      globalThis.${TITLE_OBSERVER_BINDING}?.(next);
    } catch {}
  };
  const observe = () => {
    emit();
    const target = document.head || document.documentElement;
    if (!target) return;
    new MutationObserver(emit).observe(target, {
      subtree: true,
      childList: true,
      characterData: true,
    });
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', observe, { once: true });
  } else {
    observe();
  }
})();`;

const WORKER_NAVIGATOR_BADGE_STUB = `(() => {
  if (typeof navigator !== 'undefined' && typeof navigator.setAppBadge !== 'function') {
    try {
      Object.defineProperty(navigator, 'setAppBadge', { value: () => Promise.resolve(), configurable: true });
      Object.defineProperty(navigator, 'clearAppBadge', { value: () => Promise.resolve(), configurable: true });
    } catch {}
  }
})();`;

export function stripHeadlessFromUserAgent(browserUserAgent: string): string {
  return browserUserAgent.replace(/HeadlessChrome\//g, 'Chrome/');
}

async function readHistoryFlags(
  cdp: ManagedBrowserPage['cdp'],
): Promise<{ readonly canGoBack: boolean; readonly canGoForward: boolean }> {
  try {
    const history = (await cdp.send('Page.getNavigationHistory')) as {
      readonly currentIndex?: number;
      readonly entries?: readonly { readonly url?: string }[];
    };
    const index = typeof history.currentIndex === 'number' ? history.currentIndex : 0;
    const entries = Array.isArray(history.entries) ? history.entries : [];
    const previousEntry = index > 0 ? entries[index - 1] : undefined;
    return {
      canGoBack: Boolean(previousEntry && previousEntry.url !== 'about:blank'),
      canGoForward: index >= 0 && index + 1 < entries.length,
    };
  } catch {
    return { canGoBack: false, canGoForward: false };
  }
}

function urlsMatchForNavigation(actual: string, expected: string): boolean {
  if (actual === expected) return true;
  try {
    return new URL(actual).href === new URL(expected).href;
  } catch {
    return false;
  }
}

async function readDocumentTitleViaCdp(cdp: ManagedBrowserPage['cdp']): Promise<string | null> {
  try {
    const evaluated = (await cdp.send('Runtime.evaluate', {
      expression: 'document.title',
      returnByValue: true,
    })) as { readonly result?: { readonly value?: unknown } };
    const value = evaluated.result?.value;
    return typeof value === 'string' && value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

async function setupManagedPage(
  connection: ChromiumConnection,
  managed: ManagedBrowserPage,
  callbacks: BrowserTargetCallbacks,
): Promise<LiveBrowserTarget> {
  const { page, cdp, targetId } = managed;
  const userAgent = stripHeadlessFromUserAgent(connection.browserUserAgent);

  // Zero `Browser.grantPermissions` calls (program design §4.3 step 3).
  await Promise.all([
    cdp.send('Page.enable'),
    cdp.send('Runtime.enable'),
    cdp.send('Runtime.addBinding', {
      name: TITLE_OBSERVER_BINDING,
      executionContextName: TITLE_OBSERVER_WORLD,
    }),
    cdp.send('Emulation.setUserAgentOverride', { userAgent }),
    cdp.send('Emulation.setDeviceMetricsOverride', {
      width: DEFAULT_BROWSER_VIEWPORT.width,
      height: DEFAULT_BROWSER_VIEWPORT.height,
      deviceScaleFactor: DEFAULT_BROWSER_VIEWPORT.deviceScaleFactor,
      mobile: DEFAULT_BROWSER_VIEWPORT.mobile,
    }),
    cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }),
    cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: WORKER_NAVIGATOR_BADGE_STUB,
    }),
    cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: TITLE_OBSERVER_SCRIPT,
      worldName: TITLE_OBSERVER_WORLD,
    }),
  ]);

  const frameTree = (await cdp.send('Page.getFrameTree')) as {
    readonly frameTree?: {
      readonly frame?: { readonly id?: string; readonly loaderId?: string };
    };
  };
  let mainFrameId: string | null = frameTree.frameTree?.frame?.id ?? null;
  const seenLoaderIds = new Set<string>();
  if (frameTree.frameTree?.frame?.loaderId) {
    seenLoaderIds.add(frameTree.frameTree.frame.loaderId);
  }

  // Phase 2 auto-dismisses JS dialogs so none can wedge a page; Phase 5 replaces this with the dialog bridge.
  page.on('dialog', (dialog) => {
    void dialog.dismiss().catch(() => {});
  });

  let closed = false;
  let currentNavigationSeq = 0;

  interface PendingUserNavigation {
    readonly seq: number;
    readonly url: string;
    loaderId: string | null;
    readonly priorLoaderIds: Set<string>;
    navigateSettled: boolean;
  }
  let pendingUserNav: PendingUserNavigation | null = null;

  const isMainFrame = (frameId: string | undefined): boolean =>
    !frameId || !mainFrameId || frameId === mainFrameId;

  // Track pending main-frame navigation loaderIds so we can distinguish commits belonging
  // to the latest user navigation from commits belonging to an older in-flight page.
  cdp.on(
    'Page.frameStartedNavigating',
    (params: { readonly frameId?: string; readonly url?: string; readonly loaderId?: string }) => {
      if (closed || !isMainFrame(params.frameId)) return;
      const loaderId =
        typeof params.loaderId === 'string' && params.loaderId.length > 0 ? params.loaderId : null;
      if (loaderId) {
        seenLoaderIds.add(loaderId);
      }
      if (!pendingUserNav || !loaderId) return;

      if (pendingUserNav.loaderId === null) {
        if (
          typeof params.url === 'string' &&
          urlsMatchForNavigation(params.url, pendingUserNav.url)
        ) {
          pendingUserNav.loaderId = loaderId;
        } else {
          // A late start event from an older navigation (e.g. initial attach URL) arrived
          // after `beginNavigation`; mark its loaderId as prior so its commit is ignored.
          pendingUserNav.priorLoaderIds.add(loaderId);
        }
      } else if (
        loaderId !== pendingUserNav.loaderId &&
        !pendingUserNav.priorLoaderIds.has(loaderId)
      ) {
        // A newer navigation started after the pending user navigation; allow it to win.
        pendingUserNav.loaderId = loaderId;
      }
    },
  );

  // Track loading strictly for the main frame (ignoring subframes/iframes).
  cdp.on('Page.frameStartedLoading', (params: { readonly frameId?: string }) => {
    if (closed) return;
    if (params.frameId && mainFrameId && params.frameId === mainFrameId) {
      callbacks.onEvent({
        kind: 'loading',
        isLoading: true,
        flushNow: false,
        navigationSeq: currentNavigationSeq,
      });
    }
  });

  cdp.on('Page.frameStoppedLoading', (params: { readonly frameId?: string }) => {
    if (closed) return;
    if (params.frameId && mainFrameId && params.frameId === mainFrameId) {
      // If a user navigation is still pending in flight (server has not responded yet),
      // ignore an older page's stop-loading event. Once `Page.navigate` itself has settled
      // without committing (e.g., 204 No Content or denied download), clear `pendingUserNav`
      // so subsequent events from the current page are accepted again.
      if (pendingUserNav !== null) {
        if (!pendingUserNav.navigateSettled) return;
        pendingUserNav = null;
      }
      callbacks.onEvent({
        kind: 'loading',
        isLoading: false,
        flushNow: true,
        navigationSeq: currentNavigationSeq,
      });
    }
  });

  const handleMainFrameCommit = (committedUrl: string) => {
    const seq = currentNavigationSeq;
    // Emit `committed` synchronously with its URL so a busy page's main thread can never
    // delay a commit past a subsequent user `navigate` call.
    callbacks.onEvent({
      kind: 'committed',
      url: committedUrl,
      navigationSeq: seq,
    });
    void readHistoryFlags(cdp).then((history) => {
      if (closed || seq !== currentNavigationSeq || pendingUserNav !== null) return;
      callbacks.onEvent({
        kind: 'history',
        canGoBack: history.canGoBack,
        canGoForward: history.canGoForward,
        navigationSeq: seq,
      });
    });
    void readDocumentTitleViaCdp(cdp).then((title) => {
      if (closed || seq !== currentNavigationSeq || pendingUserNav !== null) return;
      callbacks.onEvent({
        kind: 'title',
        title,
        navigationSeq: seq,
      });
    });
  };

  cdp.on(
    'Page.frameNavigated',
    (params: {
      readonly frame?: {
        readonly id?: string;
        readonly parentId?: string;
        readonly url?: string;
        readonly urlFragment?: string;
        readonly loaderId?: string;
      };
    }) => {
      if (closed) return;
      if (!params.frame || params.frame.parentId) return;
      if (params.frame.id) mainFrameId = params.frame.id;
      const loaderId =
        typeof params.frame.loaderId === 'string' && params.frame.loaderId.length > 0
          ? params.frame.loaderId
          : null;
      if (loaderId) {
        seenLoaderIds.add(loaderId);
      }
      const baseUrl = params.frame.url;
      if (!baseUrl || baseUrl === 'about:blank') return;
      // Chromium strips the fragment from `frame.url` and delivers it separately in `frame.urlFragment`.
      const committedUrl = `${baseUrl}${params.frame.urlFragment ?? ''}`;

      if (pendingUserNav !== null) {
        if (loaderId && pendingUserNav.priorLoaderIds.has(loaderId)) return;
        if (pendingUserNav.loaderId !== null) {
          if (loaderId && loaderId !== pendingUserNav.loaderId) return;
        } else if (!urlsMatchForNavigation(committedUrl, pendingUserNav.url)) {
          return;
        }
        pendingUserNav = null;
      }

      handleMainFrameCommit(committedUrl);
    },
  );

  cdp.on(
    'Page.navigatedWithinDocument',
    (params: { readonly frameId?: string; readonly url?: string }) => {
      if (closed) return;
      if (mainFrameId && params.frameId && params.frameId !== mainFrameId) return;
      // Same-document navigations (`history.pushState`/`replaceState`) belong to the last
      // committed document; ignore them while a user navigation is pending.
      if (pendingUserNav !== null) return;
      const committedUrl = params.url;
      if (!committedUrl || committedUrl === 'about:blank') return;
      handleMainFrameCommit(committedUrl);
    },
  );

  cdp.on('Page.loadEventFired', () => {
    if (closed) return;
    if (pendingUserNav !== null) return;
    const seq = currentNavigationSeq;
    callbacks.onEvent({
      kind: 'loading',
      isLoading: false,
      flushNow: true,
      navigationSeq: seq,
    });
    void readDocumentTitleViaCdp(cdp).then((title) => {
      if (closed || seq !== currentNavigationSeq || pendingUserNav !== null) return;
      callbacks.onEvent({ kind: 'title', title, navigationSeq: seq });
    });
  });

  // Receive dynamic `document.title` updates from the isolated-world MutationObserver.
  cdp.on(
    'Runtime.bindingCalled',
    (params: { readonly name?: string; readonly payload?: string }) => {
      if (closed) return;
      if (params.name !== TITLE_OBSERVER_BINDING) return;
      if (pendingUserNav !== null) return;
      const nextTitle =
        typeof params.payload === 'string' && params.payload.length > 0 ? params.payload : null;
      callbacks.onEvent({
        kind: 'title',
        title: nextTitle,
        navigationSeq: currentNavigationSeq,
      });
    },
  );

  const beginNavigation = (navigationSeq: number, url: string): void => {
    currentNavigationSeq = navigationSeq;
    pendingUserNav = {
      seq: navigationSeq,
      url,
      loaderId: null,
      priorLoaderIds: new Set(seenLoaderIds),
      navigateSettled: false,
    };
  };

  const navigate = (url: string): Effect.Effect<void, BrowserLaunchFailed> =>
    Effect.tryPromise({
      try: async () => {
        const seqAtStart = currentNavigationSeq;
        const result = (await cdp.send('Page.navigate', { url })) as {
          readonly loaderId?: string;
          readonly errorText?: string;
        };
        if (pendingUserNav && pendingUserNav.seq === seqAtStart) {
          pendingUserNav.navigateSettled = true;
          if (result.errorText) {
            pendingUserNav = null;
          } else if (typeof result.loaderId === 'string' && result.loaderId.length > 0) {
            seenLoaderIds.add(result.loaderId);
            if (pendingUserNav.loaderId === null) {
              pendingUserNav.loaderId = result.loaderId;
            }
          } else {
            // Same-document navigation (e.g. hash change) returns no loaderId.
            pendingUserNav = null;
          }
        }
      },
      catch: (error) => {
        if (pendingUserNav && pendingUserNav.seq === currentNavigationSeq) {
          pendingUserNav = null;
        }
        return new BrowserLaunchFailed({
          reason: 'launch_failed',
          diagnostic: truncateDiagnostic(error instanceof Error ? error.message : String(error)),
          status: 503,
        });
      },
    });

  const goBack = (): Effect.Effect<boolean> =>
    Effect.tryPromise({
      try: async () => {
        const history = (await cdp.send('Page.getNavigationHistory')) as {
          readonly currentIndex?: number;
          readonly entries?: readonly { readonly id: number; readonly url?: string }[];
        };
        const currentIndex = history.currentIndex ?? 0;
        const target = history.entries?.[currentIndex - 1];
        if (!target || target.url === 'about:blank') return false;
        await cdp.send('Page.navigateToHistoryEntry', { entryId: target.id });
        return true;
      },
      catch: () => false,
    }).pipe(Effect.catch(() => Effect.succeed(false)));

  const goForward = (): Effect.Effect<boolean> =>
    Effect.tryPromise({
      try: async () => {
        const history = (await cdp.send('Page.getNavigationHistory')) as {
          readonly currentIndex?: number;
          readonly entries?: readonly { readonly id: number }[];
        };
        const currentIndex = history.currentIndex ?? 0;
        const target = history.entries?.[currentIndex + 1];
        if (!target) return false;
        await cdp.send('Page.navigateToHistoryEntry', { entryId: target.id });
        return true;
      },
      catch: () => false,
    }).pipe(Effect.catch(() => Effect.succeed(false)));

  const reload = (hard: boolean): Effect.Effect<boolean> =>
    Effect.tryPromise({
      try: async () => {
        await cdp.send('Page.reload', { ignoreCache: hard });
        return true;
      },
      catch: () => false,
    }).pipe(Effect.catch(() => Effect.succeed(false)));

  const close = (): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (closed) return Effect.void;
      closed = true;
      return managed.close();
    });

  return {
    cdpTargetId: targetId,
    viewport: DEFAULT_BROWSER_VIEWPORT,
    beginNavigation,
    navigate,
    goBack,
    goForward,
    reload,
    close,
  };
}

const make = Effect.gen(function* () {
  const host = yield* ChromiumHost;

  return BrowserTargetDriver.of({
    ensureReady: Effect.asVoid(host.ensureStarted),
    createTarget: (callbacks) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          // Never trigger a cold Chromium launch under `durableTargetLock`: read the
          // already-started connection and fail immediately if Chromium crashed in between.
          const connection = yield* host.currentConnection;
          if (!connection) {
            return yield* new BrowserLaunchFailed({
              reason: 'chromium_crashed',
              diagnostic: 'Chromium is not running.',
              status: 503,
            });
          }
          // Own the page from the moment `createPage` succeeds through `setupManagedPage`
          // so any failure or interruption closes the page immediately with zero leaks.
          let acquiredPage: ManagedBrowserPage | null = null;
          let setupSucceeded = false;
          return yield* Effect.gen(function* () {
            const managed = yield* restore(
              connection.createPage().pipe(
                Effect.tap((page) =>
                  Effect.sync(() => {
                    acquiredPage = page;
                  }),
                ),
              ),
            );
            const live = yield* restore(
              Effect.tryPromise({
                try: () => setupManagedPage(connection, managed, callbacks),
                catch: (error) =>
                  new BrowserLaunchFailed({
                    reason: 'target_create_failed',
                    diagnostic: truncateDiagnostic(
                      error instanceof Error ? error.message : String(error),
                    ),
                    status: 503,
                  }),
              }),
            );
            setupSucceeded = true;
            return live;
          }).pipe(
            Effect.ensuring(
              Effect.suspend(() =>
                !setupSucceeded && acquiredPage !== null ? acquiredPage.close() : Effect.void,
              ),
            ),
          );
        }),
      ),
    onCrash: (listener) => host.onCrash(listener),
  });
});

export class BrowserTargetDriver extends Context.Service<
  BrowserTargetDriver,
  BrowserTargetDriverShape
>()('isagi/runtime/browser/BrowserTargetDriver') {
  static readonly layerNoDeps = Layer.effect(BrowserTargetDriver, make);
  static readonly layer = BrowserTargetDriver.layerNoDeps.pipe(Layer.provide(ChromiumHost.layer));
}
