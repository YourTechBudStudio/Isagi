import { randomBytes } from 'node:crypto';

import { Context, Duration, Effect, Layer } from 'effect';

import type {
  BrowserStreamKeyAction,
  BrowserStreamMouseAction,
  BrowserStreamMouseButton,
  BrowserViewportState,
} from '@isagi/shared/contracts';

import { readTextAsset } from '../../platform/assets/index.js';
import { BrowserLaunchFailed, truncateDiagnostic, type BrowserHostError } from '../errors.js';
import { ChromiumHost, type ChromiumConnection, type ManagedBrowserPage } from '../host/process.js';
import { DEFAULT_BROWSER_VIEWPORT } from '../types.js';
import {
  CDP_CONTROL_TIMEOUT_MS,
  editingCommand,
  INPUT_TIMEOUT_MS,
  MAX_CLIPBOARD_CHARS,
} from './screencast.js';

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
    }
  | {
      readonly kind: 'navigation_failed';
      readonly url: string;
      readonly errorText: string;
      readonly navigationSeq: number;
    }
  | {
      readonly kind: 'screencast_frame';
      readonly data: Uint8Array;
      readonly sessionId: number;
    }
  | {
      readonly kind: 'clipboard';
      readonly text: string;
    }
  | {
      readonly kind: 'debugger';
      readonly paused: boolean;
    };

export interface BrowserMouseInput {
  readonly action: BrowserStreamMouseAction;
  readonly x: number;
  readonly y: number;
  readonly button: BrowserStreamMouseButton;
  readonly buttons: number;
  readonly clickCount: number;
  readonly modifiers: number;
}

export interface BrowserWheelInput {
  readonly x: number;
  readonly y: number;
  readonly deltaX: number;
  readonly deltaY: number;
  readonly modifiers: number;
}

export interface BrowserKeyInput {
  readonly action: BrowserStreamKeyAction;
  readonly key: string;
  readonly code: string;
  readonly text?: string | undefined;
  readonly windowsVirtualKeyCode: number;
  readonly modifiers: number;
  readonly autoRepeat: boolean;
}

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
  readonly startScreencast: (options: {
    readonly maxWidth: number;
    readonly maxHeight: number;
    readonly quality: number;
  }) => Effect.Effect<void>;
  readonly stopScreencast: () => Effect.Effect<void>;
  readonly ackScreencastFrame: (sessionId: number) => Effect.Effect<void>;
  readonly captureScreenshot: (quality: number) => Effect.Effect<Uint8Array | null>;
  readonly setViewport: (viewport: BrowserViewportState) => Effect.Effect<void>;
  /**
   * Watches for DevTools pauses while DevTools is attached. If the page is already paused, Chromium
   * reports it at once. Turning it off resumes a page that DevTools left paused.
   */
  readonly setDebuggerWatch: (watching: boolean) => Effect.Effect<void>;
  readonly freeze: () => Effect.Effect<void>;
  readonly thaw: () => Effect.Effect<void>;
  readonly dispatchMouse: (input: BrowserMouseInput) => Effect.Effect<void>;
  readonly dispatchWheel: (input: BrowserWheelInput) => Effect.Effect<void>;
  readonly dispatchKey: (input: BrowserKeyInput) => Effect.Effect<void>;
  readonly insertText: (text: string) => Effect.Effect<void>;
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
const CLIPBOARD_WORLD = 'isagi-browser-clipboard';
const CLIPBOARD_BINDING = '__isagiBrowserClipboardWrite';
const CLIPBOARD_MAIN_TEMPLATE = readTextAsset('browser-scripts/browser-clipboard-main.js');
const CLIPBOARD_ISOLATED_TEMPLATE = readTextAsset('browser-scripts/browser-clipboard.js');

function buildClipboardMainScript(channel: string): string {
  return CLIPBOARD_MAIN_TEMPLATE.replace('__ISAGI_CLIPBOARD_CHANNEL__', JSON.stringify(channel));
}

function buildClipboardIsolatedScript(channel: string): string {
  return CLIPBOARD_ISOLATED_TEMPLATE.replace(
    '__ISAGI_CLIPBOARD_CHANNEL__',
    JSON.stringify(channel),
  ).replace('__ISAGI_CLIPBOARD_BINDING__', JSON.stringify(CLIPBOARD_BINDING));
}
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
  const clipboardChannel = `isagi-cb-${randomBytes(16).toString('hex')}`;
  const clipboardMainScript = buildClipboardMainScript(clipboardChannel);
  const clipboardIsolatedScript = buildClipboardIsolatedScript(clipboardChannel);

  // Zero `Browser.grantPermissions` calls (program design §4.3 step 3).
  await Promise.all([
    cdp.send('Page.enable'),
    cdp.send('Network.enable'),
    cdp.send('Runtime.enable'),
    cdp.send('Runtime.addBinding', {
      name: TITLE_OBSERVER_BINDING,
      executionContextName: TITLE_OBSERVER_WORLD,
    }),
    cdp.send('Runtime.addBinding', {
      name: CLIPBOARD_BINDING,
      executionContextName: CLIPBOARD_WORLD,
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
      source: clipboardMainScript,
    }),
    cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: clipboardIsolatedScript,
      worldName: CLIPBOARD_WORLD,
      runImmediately: true,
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
  let lastMainDocFailure: { readonly url: string | null; readonly errorText: string } | null = null;
  const mainDocRequestUrls = new Map<string, string>();

  const isMainFrame = (frameId: string | undefined): boolean =>
    !frameId || !mainFrameId || frameId === mainFrameId;

  cdp.on(
    'Network.requestWillBeSent',
    (params: {
      readonly requestId?: string;
      readonly frameId?: string;
      readonly type?: string;
      readonly request?: { readonly url?: string };
    }) => {
      if (closed) return;
      if (params.type !== 'Document' || !isMainFrame(params.frameId)) return;
      if (typeof params.requestId !== 'string' || typeof params.request?.url !== 'string') return;
      mainDocRequestUrls.set(params.requestId, params.request.url);
      if (mainDocRequestUrls.size > 32) {
        const oldest = mainDocRequestUrls.keys().next().value;
        if (oldest !== undefined) mainDocRequestUrls.delete(oldest);
      }
    },
  );

  cdp.on(
    'Network.loadingFailed',
    (params: {
      readonly requestId?: string;
      readonly type?: string;
      readonly errorText?: string;
      readonly canceled?: boolean;
    }) => {
      if (closed) return;
      if (params.type !== 'Document' || params.canceled) return;
      if (typeof params.requestId !== 'string' || !mainDocRequestUrls.has(params.requestId)) return;
      const failedUrl = mainDocRequestUrls.get(params.requestId) ?? null;
      mainDocRequestUrls.delete(params.requestId);
      const errorText = typeof params.errorText === 'string' ? params.errorText : '';
      if (!errorText || errorText === 'net::ERR_ABORTED') return;
      lastMainDocFailure = { url: failedUrl, errorText };
    },
  );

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
        readonly unreachableUrl?: string;
        readonly loaderId?: string;
      };
    }) => {
      if (closed) return;
      if (!params.frame || params.frame.parentId) return;
      if (params.frame.id) mainFrameId = params.frame.id;
      // A page reloaded or left while paused runs again, and Chromium never reports it as resumed.
      callbacks.onEvent({ kind: 'debugger', paused: false });
      const loaderId =
        typeof params.frame.loaderId === 'string' && params.frame.loaderId.length > 0
          ? params.frame.loaderId
          : null;
      if (loaderId) {
        seenLoaderIds.add(loaderId);
      }
      const baseUrl = params.frame.url;
      const unreachableUrl =
        typeof params.frame.unreachableUrl === 'string' && params.frame.unreachableUrl.length > 0
          ? params.frame.unreachableUrl
          : null;
      if (!baseUrl || baseUrl === 'about:blank') return;

      // Chromium commits `chrome-error://chromewebdata/` for failed loads (including link clicks,
      // reloads, and history navigations). Never treat it as a successful commit or clear
      // `navigationError`; instead report the failure using `unreachableUrl` + network errorText.
      if (baseUrl.startsWith('chrome-error://') || unreachableUrl !== null) {
        if (pendingUserNav !== null && loaderId && pendingUserNav.priorLoaderIds.has(loaderId)) {
          return;
        }
        pendingUserNav = null;
        const seq = currentNavigationSeq;
        const failedUrl = unreachableUrl ?? lastMainDocFailure?.url ?? null;
        const errorText = lastMainDocFailure?.errorText ?? 'net::ERR_FAILED';
        if (failedUrl) {
          callbacks.onEvent({
            kind: 'navigation_failed',
            url: failedUrl,
            errorText,
            navigationSeq: seq,
          });
        }
        void readHistoryFlags(cdp).then((history) => {
          if (closed || seq !== currentNavigationSeq || pendingUserNav !== null) return;
          callbacks.onEvent({
            kind: 'history',
            canGoBack: history.canGoBack,
            canGoForward: history.canGoForward,
            navigationSeq: seq,
          });
        });
        return;
      }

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

      lastMainDocFailure = null;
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

  // Receive dynamic `document.title` updates and isolated-world clipboard writes.
  cdp.on(
    'Runtime.bindingCalled',
    (params: { readonly name?: string; readonly payload?: string }) => {
      if (closed) return;
      if (params.name === CLIPBOARD_BINDING) {
        if (
          typeof params.payload === 'string' &&
          params.payload.length > 0 &&
          params.payload.length <= MAX_CLIPBOARD_CHARS
        ) {
          callbacks.onEvent({ kind: 'clipboard', text: params.payload });
        }
        return;
      }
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

  cdp.on('Debugger.paused', () => {
    if (!closed) callbacks.onEvent({ kind: 'debugger', paused: true });
  });
  cdp.on('Debugger.resumed', () => {
    if (!closed) callbacks.onEvent({ kind: 'debugger', paused: false });
  });

  cdp.on(
    'Page.screencastFrame',
    (params: { readonly data?: string; readonly sessionId?: number }) => {
      if (closed || typeof params.sessionId !== 'number') return;
      if (typeof params.data !== 'string' || params.data.length === 0) {
        void cdp.send('Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {});
        return;
      }
      const bytes = Buffer.from(params.data, 'base64');
      callbacks.onEvent({
        kind: 'screencast_frame',
        data: bytes,
        sessionId: params.sessionId,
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
        if (
          typeof result.errorText === 'string' &&
          result.errorText.length > 0 &&
          result.errorText !== 'net::ERR_ABORTED'
        ) {
          lastMainDocFailure = { url, errorText: result.errorText };
          callbacks.onEvent({
            kind: 'navigation_failed',
            url,
            errorText: result.errorText,
            navigationSeq: seqAtStart,
          });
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

  let currentViewport: BrowserViewportState = DEFAULT_BROWSER_VIEWPORT;

  const startScreencast: LiveBrowserTarget['startScreencast'] = (options) =>
    Effect.tryPromise({
      try: () =>
        cdp.send('Page.startScreencast', {
          format: 'jpeg',
          quality: options.quality,
          maxWidth: options.maxWidth,
          maxHeight: options.maxHeight,
        }),
      catch: () => undefined,
    }).pipe(
      Effect.timeoutOption(Duration.millis(CDP_CONTROL_TIMEOUT_MS)),
      Effect.asVoid,
      Effect.catch(() => Effect.void),
    );

  const stopScreencast: LiveBrowserTarget['stopScreencast'] = () =>
    Effect.tryPromise({
      try: () => cdp.send('Page.stopScreencast'),
      catch: () => undefined,
    }).pipe(
      Effect.timeoutOption(Duration.millis(CDP_CONTROL_TIMEOUT_MS)),
      Effect.asVoid,
      Effect.catch(() => Effect.void),
    );

  const ackScreencastFrame: LiveBrowserTarget['ackScreencastFrame'] = (sessionId) =>
    Effect.tryPromise({
      try: () => cdp.send('Page.screencastFrameAck', { sessionId }),
      catch: () => undefined,
    }).pipe(
      Effect.asVoid,
      Effect.catch(() => Effect.void),
    );

  const captureScreenshot: LiveBrowserTarget['captureScreenshot'] = (quality) =>
    Effect.tryPromise({
      try: async () => {
        // Never pass `clip.scale` (plan constraint / §4.4).
        const result = (await cdp.send('Page.captureScreenshot', {
          format: 'jpeg',
          quality,
        })) as { readonly data?: string };
        if (typeof result.data !== 'string' || result.data.length === 0) return null;
        return new Uint8Array(Buffer.from(result.data, 'base64'));
      },
      catch: () => null,
    }).pipe(Effect.catch(() => Effect.succeed(null)));

  const setViewport: LiveBrowserTarget['setViewport'] = (viewport) =>
    Effect.tryPromise({
      try: async () => {
        const touchChanged = viewport.mobile !== currentViewport.mobile;
        currentViewport = viewport;
        await Promise.all([
          cdp.send('Emulation.setDeviceMetricsOverride', {
            width: viewport.width,
            height: viewport.height,
            deviceScaleFactor: viewport.deviceScaleFactor,
            mobile: viewport.mobile,
            // Omitted for a pane-sized page, which clears a device's orientation.
            ...(viewport.presetId === 'responsive'
              ? {}
              : {
                  screenOrientation:
                    viewport.orientation === 'landscape'
                      ? { type: 'landscapePrimary', angle: 90 }
                      : { type: 'portraitPrimary', angle: 0 },
                }),
          }),
          // Touch support only: `setEmitTouchEventsForMouse` leaves input commands pending, so
          // clicks stay mouse events.
          ...(touchChanged
            ? [cdp.send('Emulation.setTouchEmulationEnabled', { enabled: viewport.mobile })]
            : []),
        ]);
      },
      catch: () => undefined,
    }).pipe(
      Effect.timeoutOption(Duration.millis(CDP_CONTROL_TIMEOUT_MS)),
      Effect.asVoid,
      Effect.catch(() => Effect.void),
    );

  const setDebuggerWatch: LiveBrowserTarget['setDebuggerWatch'] = (watching) =>
    Effect.tryPromise({
      try: async () => {
        if (!watching) {
          await cdp.send('Debugger.disable');
          return;
        }
        await Promise.all([
          cdp.send('Debugger.enable'),
          // Breakpoints stay on while any session wants them. This session only listens, so
          // DevTools' own "Deactivate breakpoints" must be enough to turn them off.
          cdp.send('Debugger.setBreakpointsActive', { active: false }),
        ]);
      },
      catch: () => undefined,
    }).pipe(
      Effect.timeoutOption(Duration.millis(CDP_CONTROL_TIMEOUT_MS)),
      Effect.asVoid,
      Effect.catch(() => Effect.void),
    );

  const freeze: LiveBrowserTarget['freeze'] = () =>
    Effect.tryPromise({
      try: async () => {
        await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: false });
        await cdp.send('Page.setWebLifecycleState', { state: 'frozen' });
      },
      catch: () => undefined,
    }).pipe(
      Effect.timeoutOption(Duration.millis(CDP_CONTROL_TIMEOUT_MS)),
      Effect.asVoid,
      Effect.catch(() => Effect.void),
    );

  const thaw: LiveBrowserTarget['thaw'] = () =>
    Effect.tryPromise({
      try: async () => {
        await cdp.send('Page.setWebLifecycleState', { state: 'active' });
        await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
      },
      catch: () => undefined,
    }).pipe(
      Effect.timeoutOption(Duration.millis(CDP_CONTROL_TIMEOUT_MS)),
      Effect.asVoid,
      Effect.catch(() => Effect.void),
    );

  const dispatchMouse: LiveBrowserTarget['dispatchMouse'] = (input) =>
    Effect.tryPromise({
      try: () =>
        cdp.send('Input.dispatchMouseEvent', {
          type:
            input.action === 'move'
              ? 'mouseMoved'
              : input.action === 'down'
                ? 'mousePressed'
                : 'mouseReleased',
          x: input.x,
          y: input.y,
          button: input.button,
          buttons: input.buttons,
          clickCount: input.clickCount,
          modifiers: input.modifiers,
        }),
      catch: () => undefined,
    }).pipe(
      Effect.timeoutOption(Duration.millis(INPUT_TIMEOUT_MS)),
      Effect.asVoid,
      Effect.catch(() => Effect.void),
    );

  const dispatchWheel: LiveBrowserTarget['dispatchWheel'] = (input) =>
    Effect.tryPromise({
      try: () =>
        cdp.send('Input.dispatchMouseEvent', {
          type: 'mouseWheel',
          x: input.x,
          y: input.y,
          deltaX: input.deltaX,
          deltaY: input.deltaY,
          modifiers: input.modifiers,
        }),
      catch: () => undefined,
    }).pipe(
      Effect.timeoutOption(Duration.millis(INPUT_TIMEOUT_MS)),
      Effect.asVoid,
      Effect.catch(() => Effect.void),
    );

  const dispatchKey: LiveBrowserTarget['dispatchKey'] = (input) =>
    Effect.tryPromise({
      try: () => {
        const commands =
          input.action === 'down' ? editingCommand(input.key, input.modifiers) : undefined;
        const hasText =
          input.action === 'down' &&
          typeof input.text === 'string' &&
          input.text.length > 0 &&
          !commands;
        const type = input.action === 'up' ? 'keyUp' : hasText ? 'keyDown' : 'rawKeyDown';
        return cdp.send('Input.dispatchKeyEvent', {
          type,
          key: input.key,
          code: input.code,
          ...(hasText ? { text: input.text, unmodifiedText: input.text } : {}),
          windowsVirtualKeyCode: input.windowsVirtualKeyCode,
          nativeVirtualKeyCode: input.windowsVirtualKeyCode,
          modifiers: input.modifiers,
          autoRepeat: input.autoRepeat,
          ...(commands ? { commands: [...commands] } : {}),
        });
      },
      catch: () => undefined,
    }).pipe(
      Effect.timeoutOption(Duration.millis(INPUT_TIMEOUT_MS)),
      Effect.asVoid,
      Effect.catch(() => Effect.void),
    );

  const insertText: LiveBrowserTarget['insertText'] = (text) =>
    Effect.tryPromise({
      try: () => cdp.send('Input.insertText', { text }),
      catch: () => undefined,
    }).pipe(
      Effect.timeoutOption(Duration.millis(INPUT_TIMEOUT_MS)),
      Effect.asVoid,
      Effect.catch(() => Effect.void),
    );

  const close = (): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (closed) return Effect.void;
      closed = true;
      return managed.close();
    });

  return {
    cdpTargetId: targetId,
    get viewport() {
      return currentViewport;
    },
    beginNavigation,
    navigate,
    goBack,
    goForward,
    reload,
    startScreencast,
    stopScreencast,
    ackScreencastFrame,
    captureScreenshot,
    setViewport,
    setDebuggerWatch,
    freeze,
    thaw,
    dispatchMouse,
    dispatchWheel,
    dispatchKey,
    insertText,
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
