import { randomBytes, randomUUID } from 'node:crypto';

import { Context, Duration, Effect, Layer, Option, Schema } from 'effect';
import type { FileChooser } from 'playwright-core';

import {
  browserPageFocusSchema,
  type BrowserDialogType,
  type BrowserPageFocus,
  type BrowserStreamKeyAction,
  type BrowserStreamMouseAction,
  type BrowserStreamMouseButton,
  type BrowserViewportState,
} from '@isagi/shared/contracts';

import { readTextAsset } from '../../platform/assets/index.js';
import {
  BrowserLaunchFailed,
  BrowserRejected,
  truncateDiagnostic,
  type BrowserHostError,
} from '../errors.js';
import type { HeldPopupInfo, RawCdpSession } from '../host/popup-gate.js';
import {
  ChromiumHost,
  type ChromiumConnection,
  type ChromiumDownloadEvent,
  type ManagedBrowserPage,
} from '../host/process.js';
import { DEFAULT_BROWSER_VIEWPORT } from '../types.js';
import {
  SELECT_LABEL_LIMIT,
  SELECT_OPTION_LIMIT,
  type OpenDialogState,
  type OpenFileChooserState,
  type OpenSelectMenuState,
  type ParsedUploadFile,
} from './bridges.js';
import { createDeviceReload } from './device-reload.js';
import {
  deviceIdentityCommands,
  deviceKind,
  deviceKindOfUserAgent,
  deviceMetricsCommand,
  type CdpCommand,
} from './emulation.js';
import {
  CDP_CONTROL_TIMEOUT_MS,
  editingCommand,
  INPUT_TIMEOUT_MS,
  MAX_UNANSWERED_MOTION,
  MAX_CLIPBOARD_CHARS,
  SCREENCAST_FRAMES_IN_FLIGHT,
  type ScreencastCapture,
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
    }
  | {
      readonly kind: 'dialog';
      readonly dialog: OpenDialogState;
    }
  | {
      readonly kind: 'dialog_closed';
      readonly dialogId: string;
    }
  | {
      readonly kind: 'select_menu';
      readonly menu: OpenSelectMenuState;
    }
  | {
      readonly kind: 'select_menu_closed';
      readonly selectId: string;
    }
  | {
      readonly kind: 'page_focus';
      readonly focus: BrowserPageFocus | null;
    }
  | {
      readonly kind: 'file_chooser';
      readonly chooser: OpenFileChooserState;
    }
  | {
      readonly kind: 'file_chooser_closed';
      readonly chooserId: string;
    }
  | {
      readonly kind: 'window_open';
      readonly url: string;
      readonly userGesture: boolean;
    }
  | {
      readonly kind: 'frame_requested_navigation';
      readonly url: string;
      readonly disposition: string;
    }
  | {
      readonly kind: 'frame_attached';
      readonly frameId: string;
    }
  | {
      readonly kind: 'frame_detached';
      readonly frameId: string;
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
  readonly mainFrameId: string | null;
  readonly frameIds: ReadonlySet<string>;
  /** True when an adopted popup's document had already reached `readyState === 'complete'` at attach time. */
  readonly isInitiallyLoaded: boolean;
  readonly viewport: BrowserViewportState;
  /**
   * Advances the target's navigation sequence and registers the pending user navigation URL
   * synchronously so old-page commits, `pushState` updates, and late titles cannot overwrite
   * the user's address while the new navigation is pending.
   */
  readonly beginNavigation: (navigationSeq: number, url: string) => void;
  /**
   * Aligns the target's navigation sequence with the service without creating a pending navigation
   * (covers any navigation arriving in the window between `setupManagedPage` and adoption lock).
   */
  readonly syncNavigationSeq: (navigationSeq: number) => void;
  readonly navigate: (url: string) => Effect.Effect<void, BrowserLaunchFailed>;
  readonly goBack: () => Effect.Effect<boolean>;
  readonly goForward: () => Effect.Effect<boolean>;
  readonly reload: (hard: boolean) => Effect.Effect<boolean>;
  readonly startScreencast: (options: ScreencastCapture) => Effect.Effect<void>;
  readonly stopScreencast: () => Effect.Effect<void>;
  readonly ackScreencastFrame: (sessionId: number) => Effect.Effect<void>;
  readonly captureScreenshot: (quality: number) => Effect.Effect<Uint8Array | null>;
  /** Applies the size and, when the kind of device changes, the identity the page reports. */
  readonly setViewport: (viewport: BrowserViewportState) => Effect.Effect<void>;
  /** Mirrors raw agent `Emulation.setDeviceMetricsOverride` params (`null` restores `currentViewport`). */
  readonly mirrorAgentDeviceMetrics: (
    rawParams: Record<string, unknown> | null,
  ) => Effect.Effect<void>;
  /** Unconditionally clears agent metrics/identity overrides and restores Isagi's viewport, identity, and focus. */
  readonly restoreDeviceState: (
    viewport: BrowserViewportState,
    options: { readonly focused: boolean },
  ) => Effect.Effect<void>;
  /**
   * Reloads a page that was loaded as another kind of device, so its site can serve the right one. Waits for a
   * navigation in flight, and leaves a form's result page alone because reloading it would submit the form again.
   * A later navigation that brings back another device's page, as Back does from the cache, reloads by itself.
   */
  readonly reloadForDevice: () => Effect.Effect<void>;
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
  readonly replyDialog: (
    dialogId: string,
    accept: boolean,
    promptText: string | null,
  ) => Effect.Effect<boolean>;
  readonly replySelect: (selectId: string, index: number | null) => Effect.Effect<boolean>;
  readonly uploadFiles: (
    chooserId: string,
    files: readonly ParsedUploadFile[],
  ) => Effect.Effect<{ readonly acceptedCount: number }, BrowserRejected>;
  readonly cancelFileChooser: (chooserId: string) => Effect.Effect<boolean>;
  readonly close: () => Effect.Effect<void>;
}

/** What a held popup was given before its release, which its adoption continues from. */
export interface HeldPopupSetup {
  readonly clipboardChannel: string;
  readonly viewport: BrowserViewportState;
  /**
   * The session that set the popup's identity. It stays attached, and an identity set from another session cannot
   * replace the one it holds, so later device changes go through it too.
   */
  readonly identitySession: RawCdpSession;
  /** Documents that answered a form submission before the popup was adopted. */
  readonly submittedLoaderIds: ReadonlySet<string>;
  /** Stops watching the held session's requests, once adopted or discarded. */
  readonly stopWatching: () => void;
}

export interface BrowserTargetDriverShape {
  /**
   * Ensures Chromium is running (calling `ToolProvisioning.requireReady('chromium')` and
   * spawning if needed). Called BEFORE taking any per-target durable lock.
   */
  readonly ensureReady: Effect.Effect<void, BrowserHostError>;
  /** Current browser-level CDP WebSocket URL if Chromium is running, otherwise `null`. */
  readonly wsEndpoint: Effect.Effect<string | null>;
  /**
   * Creates a new window on the already-running Chromium without launching Chromium.
   * If Chromium crashed since `ensureReady`, fails immediately with `chromium_crashed`.
   */
  readonly createTarget: (
    callbacks: BrowserTargetCallbacks,
  ) => Effect.Effect<LiveBrowserTarget, BrowserHostError>;
  /**
   * Binds a Playwright/CDP target controller to a popup target Chromium already created.
   */
  readonly adoptTarget: (
    cdpTargetId: string,
    callbacks: BrowserTargetCallbacks,
    options?: {
      readonly held?: HeldPopupSetup;
      readonly getNavigationSeq?: () => number;
      readonly getInitialErrorText?: () => string | null;
      /** Invoked synchronously before `adoptTarget` closes an acquired page on setup failure. */
      readonly onAdoptCleanup?: () => void;
    },
  ) => Effect.Effect<LiveBrowserTarget, BrowserHostError>;
  /**
   * Sends non-blocking overrides to a held popup before releasing it (program design §4.3),
   * returning what `adoptTarget` continues from.
   */
  readonly sendHeldPopupOverrides: (
    session: RawCdpSession,
    viewport: BrowserViewportState,
  ) => HeldPopupSetup;
  readonly onCrash: (listener: () => void) => () => void;
  readonly onPopupAttached: (listener: (popup: HeldPopupInfo) => void) => () => void;
  readonly onTargetDestroyed: (listener: (targetId: string) => void) => () => void;
  readonly onDownloadEvent: (listener: (event: ChromiumDownloadEvent) => void) => () => void;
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
const PAGE_FOCUS_WORLD = 'isagi-browser-page-focus';
const PAGE_FOCUS_BINDING = '__isagiBrowserPageFocus';
const PAGE_FOCUS_SCRIPT = readTextAsset('browser-scripts/page-focus.js').replace(
  '__ISAGI_PAGE_FOCUS_BINDING__',
  JSON.stringify(PAGE_FOCUS_BINDING),
);
const decodePageFocus = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.NullOr(browserPageFocusSchema)),
);
const GUARD_SELECT_SCRIPT = readTextAsset('browser-scripts/guard-select-at-point.js');
const OFFER_SELECT_SCRIPT = readTextAsset('browser-scripts/offer-select-menu.js');
const CHOOSE_SELECT_SCRIPT = readTextAsset('browser-scripts/choose-select-option.js');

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

/**
 * Emulation overrides and main-world new-document scripts sent once per target (either on the
 * held popup session before release, or during `setupManagedPage` for newly created targets).
 */
function buildTargetPreReleaseCommands(
  browserUserAgent: string,
  viewport: BrowserViewportState,
  clipboardChannel: string,
): readonly CdpCommand[] {
  return [
    ...deviceIdentityCommands(deviceKind(viewport), browserUserAgent),
    deviceMetricsCommand(viewport),
    ['Emulation.setFocusEmulationEnabled', { enabled: true }],
    ['Page.addScriptToEvaluateOnNewDocument', { source: WORKER_NAVIGATOR_BADGE_STUB }],
    [
      'Page.addScriptToEvaluateOnNewDocument',
      { source: buildClipboardMainScript(clipboardChannel) },
    ],
  ];
}

/**
 * Fires device identity + metrics + main-world bridge scripts to a held popup without awaiting
 * replies: some commands never answer until the popup is resumed (program design §4.3).
 *
 * Returns the `clipboardChannel` so `setupManagedPage` installs the paired isolated-world clipboard
 * script once on Playwright's CDP session (where `Runtime.addBinding` lives) with `runImmediately`.
 */
export function sendHeldPopupOverrides(
  session: RawCdpSession,
  browserUserAgent: string,
  viewport: BrowserViewportState,
): HeldPopupSetup {
  const clipboardChannel = `isagi-cb-${randomBytes(16).toString('hex')}`;
  const submittedLoaderIds = new Set<string>();
  const stopWatching = session.on('Network.requestWillBeSent', (params) => {
    if (params.type !== 'Document' || typeof params.loaderId !== 'string') return;
    const { method } = (params.request ?? {}) as { readonly method?: unknown };
    // A redirect reports the same id again with its own method.
    if (method === 'GET') submittedLoaderIds.delete(params.loaderId);
    else submittedLoaderIds.add(params.loaderId);
  });
  const commands: readonly CdpCommand[] = [
    ['Page.enable', {}],
    ['Network.enable', {}],
    ...buildTargetPreReleaseCommands(browserUserAgent, viewport, clipboardChannel),
  ];
  for (const [method, params] of commands) {
    void session.send(method, params).catch(() => {});
  }
  return { clipboardChannel, viewport, identitySession: session, submittedLoaderIds, stopWatching };
}

function normalizeDialogType(raw: string): BrowserDialogType {
  if (raw === 'confirm' || raw === 'prompt' || raw === 'beforeunload') return raw;
  return 'alert';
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
  setupOptions: {
    readonly adopted?: boolean;
    readonly held?: HeldPopupSetup;
    readonly getNavigationSeq?: () => number;
    readonly getInitialErrorText?: () => string | null;
  } = {},
): Promise<LiveBrowserTarget> {
  const { page, cdp, targetId } = managed;
  const { held } = setupOptions;
  let currentViewport: BrowserViewportState = held?.viewport ?? DEFAULT_BROWSER_VIEWPORT;
  const sendCommand = ([method, params]: CdpCommand): Promise<unknown> =>
    (cdp as unknown as { send(m: string, p?: Record<string, unknown>): Promise<unknown> }).send(
      method,
      params,
    );
  const clipboardChannel = held?.clipboardChannel ?? `isagi-cb-${randomBytes(16).toString('hex')}`;

  let closed = false;

  // --- Focused field, for viewers that must open a keyboard ---
  let pageFocused = false;
  const reportPageFocus = (focus: BrowserPageFocus | null) => {
    if (focus === null && !pageFocused) return;
    pageFocused = focus !== null;
    callbacks.onEvent({ kind: 'page_focus', focus });
  };
  // Before the script is installed: an adopted popup may already have a focused field, and says so once.
  cdp.on(
    'Runtime.bindingCalled',
    (params: { readonly name?: string; readonly payload?: string }) => {
      if (closed || params.name !== PAGE_FOCUS_BINDING) return;
      const focus = decodePageFocus(params.payload);
      if (Option.isSome(focus)) reportPageFocus(focus.value);
    },
  );

  // Register CDP domain enablement and bindings first, then install the isolated-world scripts
  // (using `runImmediately: true` so adopted popups bind cleanly on their already-loaded first
  // document). For newly created targets, also install the emulation overrides and main-world
  // scripts; adopted popups already installed those once via `sendHeldPopupOverrides`.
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
    cdp.send('Runtime.addBinding', {
      name: PAGE_FOCUS_BINDING,
      executionContextName: PAGE_FOCUS_WORLD,
    }),
  ]);

  const scriptPromises: Promise<unknown>[] = [
    cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: buildClipboardIsolatedScript(clipboardChannel),
      worldName: CLIPBOARD_WORLD,
      runImmediately: true,
    }),
    cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: TITLE_OBSERVER_SCRIPT,
      worldName: TITLE_OBSERVER_WORLD,
      runImmediately: true,
    }),
    cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: PAGE_FOCUS_SCRIPT,
      worldName: PAGE_FOCUS_WORLD,
      runImmediately: true,
    }),
  ];
  if (!setupOptions.adopted) {
    for (const command of buildTargetPreReleaseCommands(
      connection.browserUserAgent,
      currentViewport,
      clipboardChannel,
    )) {
      scriptPromises.push(sendCommand(command));
    }
  }
  await Promise.all(scriptPromises);

  interface CdpFrameTreeNode {
    readonly frame?: {
      readonly id?: string;
      readonly loaderId?: string;
      readonly url?: string;
      readonly unreachableUrl?: string;
    };
    readonly childFrames?: readonly CdpFrameTreeNode[];
  }
  const frameTree = (await cdp.send('Page.getFrameTree')) as {
    readonly frameTree?: CdpFrameTreeNode;
  };
  let mainFrameId: string | null = frameTree.frameTree?.frame?.id ?? null;
  const frameIds = new Set<string>();
  const collectFrames = (node: CdpFrameTreeNode | undefined) => {
    if (!node) return;
    if (typeof node.frame?.id === 'string' && node.frame.id.length > 0) {
      frameIds.add(node.frame.id);
    }
    if (Array.isArray(node.childFrames)) {
      for (const child of node.childFrames) {
        collectFrames(child);
      }
    }
  };
  collectFrames(frameTree.frameTree);
  const seenLoaderIds = new Set<string>();
  if (frameTree.frameTree?.frame?.loaderId) {
    seenLoaderIds.add(frameTree.frameTree.frame.loaderId);
  }

  let currentNavigationSeq = 0;

  // Track child frames (same-origin and out-of-process iframes) so downloads started inside any
  // iframe attribute cleanly to this target.
  cdp.on('Page.frameAttached', (params: { readonly frameId?: string }) => {
    if (closed || typeof params.frameId !== 'string' || params.frameId.length === 0) return;
    frameIds.add(params.frameId);
    callbacks.onEvent({ kind: 'frame_attached', frameId: params.frameId });
  });
  cdp.on('Page.frameDetached', (params: { readonly frameId?: string }) => {
    if (closed || typeof params.frameId !== 'string' || params.frameId.length === 0) return;
    if (params.frameId !== mainFrameId) {
      frameIds.delete(params.frameId);
      callbacks.onEvent({ kind: 'frame_detached', frameId: params.frameId });
    }
  });

  // --- Dialog bridge (via CDP Page.javascriptDialogOpening so it works with noDefaults & early popup alerts) ---
  let activeDialog: { readonly dialogId: string } | null = null;
  const dialogWaiters = new Set<() => void>();

  const notifyDialogOpened = () => {
    for (const waiter of [...dialogWaiters]) {
      dialogWaiters.delete(waiter);
      waiter();
    }
  };

  const raceAgainstDialog = <T>(promise: Promise<T>): Promise<T | undefined> => {
    if (activeDialog !== null) {
      void promise.catch(() => {});
      return Promise.resolve(undefined);
    }
    return new Promise<T | undefined>((resolve, reject) => {
      let settled = false;
      const onDialog = () => {
        if (settled) return;
        settled = true;
        resolve(undefined);
      };
      dialogWaiters.add(onDialog);
      promise.then(
        (value) => {
          dialogWaiters.delete(onDialog);
          if (!settled) {
            settled = true;
            resolve(value);
          }
        },
        (error) => {
          dialogWaiters.delete(onDialog);
          if (!settled) {
            settled = true;
            reject(error);
          }
        },
      );
    });
  };

  // Prevent Playwright from auto-dismissing JS dialogs; our CDP listener below owns them.
  page.on('dialog', () => {});

  cdp.on(
    'Page.javascriptDialogOpening',
    (params: {
      readonly message?: string;
      readonly type?: string;
      readonly defaultPrompt?: string;
    }) => {
      if (closed) {
        void cdp.send('Page.handleJavaScriptDialog', { accept: false }).catch(() => {});
        return;
      }
      const dialogId = randomUUID();
      activeDialog = { dialogId };
      notifyDialogOpened();
      callbacks.onEvent({
        kind: 'dialog',
        dialog: {
          dialogId,
          dialogType: normalizeDialogType(typeof params.type === 'string' ? params.type : 'alert'),
          message: typeof params.message === 'string' ? params.message : '',
          defaultPrompt: typeof params.defaultPrompt === 'string' ? params.defaultPrompt : '',
        },
      });
    },
  );

  cdp.on('Page.javascriptDialogClosed', () => {
    if (!activeDialog) return;
    const { dialogId } = activeDialog;
    activeDialog = null;
    callbacks.onEvent({ kind: 'dialog_closed', dialogId });
  });

  // --- Native <select> bridge ---
  let activeSelect: { readonly selectId: string; readonly guardObjectId: string } | null = null;
  let suppressNextLeftMouseUp = false;

  const dismissSelect = () => {
    if (!activeSelect) return;
    const { selectId, guardObjectId } = activeSelect;
    activeSelect = null;
    void cdp.send('Runtime.releaseObject', { objectId: guardObjectId }).catch(() => {});
    callbacks.onEvent({ kind: 'select_menu_closed', selectId });
  };

  // --- File chooser bridge ---
  let activeFileChooser: { readonly chooserId: string; readonly chooser: FileChooser } | null =
    null;

  const dismissFileChooser = () => {
    if (!activeFileChooser) return;
    const { chooserId } = activeFileChooser;
    activeFileChooser = null;
    callbacks.onEvent({ kind: 'file_chooser_closed', chooserId });
  };

  page.on('filechooser', (chooser) => {
    if (closed) return;
    if (activeFileChooser) {
      const prevId = activeFileChooser.chooserId;
      activeFileChooser = null;
      callbacks.onEvent({ kind: 'file_chooser_closed', chooserId: prevId });
    }
    const chooserId = randomUUID();
    activeFileChooser = { chooserId, chooser };
    void chooser
      .element()
      .getAttribute('accept')
      .then(
        (rawAccept) => {
          if (closed || activeFileChooser?.chooserId !== chooserId) return;
          const accept = rawAccept
            ? rawAccept
                .split(',')
                .map((token) => token.trim())
                .filter((token) => token.length > 0)
            : [];
          callbacks.onEvent({
            kind: 'file_chooser',
            chooser: {
              chooserId,
              multiple: chooser.isMultiple(),
              accept,
            },
          });
        },
        () => {
          if (closed || activeFileChooser?.chooserId !== chooserId) return;
          callbacks.onEvent({
            kind: 'file_chooser',
            chooser: {
              chooserId,
              multiple: chooser.isMultiple(),
              accept: [],
            },
          });
        },
      );
  });

  // --- Popup opener signals ---
  cdp.on('Page.windowOpen', (params: { readonly url?: string; readonly userGesture?: boolean }) => {
    if (closed) return;
    callbacks.onEvent({
      kind: 'window_open',
      url: typeof params.url === 'string' ? params.url : '',
      userGesture: params.userGesture === true,
    });
  });

  cdp.on(
    'Page.frameRequestedNavigation',
    (params: { readonly url?: string; readonly disposition?: string }) => {
      if (closed) return;
      if (typeof params.url !== 'string' || typeof params.disposition !== 'string') return;
      callbacks.onEvent({
        kind: 'frame_requested_navigation',
        url: params.url,
        disposition: params.disposition,
      });
    },
  );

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

  const loadedFrame = frameTree.frameTree?.frame;
  const deviceReload = createDeviceReload({
    kind: deviceKind(currentViewport),
    initial: {
      loaderId: loadedFrame?.loaderId ?? null,
      url: loadedFrame?.unreachableUrl ? null : (loadedFrame?.url ?? null),
    },
    wasSubmitted: (loaderId) => held?.submittedLoaderIds.has(loaderId) === true,
    isUserNavigationPending: () => pendingUserNav !== null,
    // Not awaited: a page busy in script or asking to stay answers late or never.
    reload: () => void cdp.send('Page.reload', { ignoreCache: false }).catch(() => {}),
  });

  const isMainFrame = (frameId: string | undefined): boolean =>
    !frameId || !mainFrameId || frameId === mainFrameId;

  cdp.on(
    'Network.requestWillBeSent',
    (params: {
      readonly requestId?: string;
      readonly frameId?: string;
      readonly loaderId?: string;
      readonly type?: string;
      readonly request?: {
        readonly url?: string;
        readonly method?: string;
        readonly headers?: Readonly<Record<string, string>>;
      };
    }) => {
      if (closed) return;
      if (params.type !== 'Document' || !isMainFrame(params.frameId)) return;
      if (typeof params.requestId !== 'string' || typeof params.request?.url !== 'string') return;
      mainDocRequestUrls.set(params.requestId, params.request.url);
      if (params.loaderId) {
        deviceReload.requestSent(params.loaderId, {
          method: params.request.method ?? 'GET',
          kind: deviceKindOfUserAgent(
            params.request.headers?.['User-Agent'] ?? '',
            connection.browserUserAgent,
          ),
        });
      }
      if (mainDocRequestUrls.size > 32) {
        const oldest = mainDocRequestUrls.keys().next().value;
        if (oldest !== undefined) mainDocRequestUrls.delete(oldest);
      }
    },
  );

  cdp.on(
    'Network.responseReceived',
    (params: {
      readonly frameId?: string;
      readonly loaderId?: string;
      readonly type?: string;
      readonly response?: { readonly url?: string; readonly fromDiskCache?: boolean };
    }) => {
      if (closed || params.type !== 'Document' || !isMainFrame(params.frameId)) return;
      if (!params.loaderId || typeof params.response?.url !== 'string') return;
      deviceReload.responseReceived(params.loaderId, {
        url: params.response.url,
        fromCache: params.response.fromDiskCache === true,
      });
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
      // A document request's id is its loader id. A failed one still commits an error page; a canceled
      // one (a 204, a download) leaves the current page in place.
      if (
        params.type === 'Document' &&
        typeof params.requestId === 'string' &&
        (params.canceled || params.errorText === 'net::ERR_ABORTED')
      ) {
        deviceReload.requestCanceled(params.requestId);
      }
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
    (params: {
      readonly frameId?: string;
      readonly url?: string;
      readonly loaderId?: string;
      readonly navigationType?: string;
    }) => {
      if (closed || !isMainFrame(params.frameId)) return;
      const loaderId =
        typeof params.loaderId === 'string' && params.loaderId.length > 0 ? params.loaderId : null;
      if (loaderId) {
        seenLoaderIds.add(loaderId);
        deviceReload.navigationStarted(loaderId, params.navigationType);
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
      deviceReload.loadingStopped();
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

  /** Publishes a new main-frame document, unless it belongs to an older navigation than the user's. */
  const publishMainDocument = (document: {
    readonly loaderId: string | null;
    readonly baseUrl: string | undefined;
    readonly unreachableUrl: string | null;
    readonly isErrorPage: boolean;
    readonly urlFragment: string | undefined;
  }) => {
    const { loaderId, baseUrl, unreachableUrl, isErrorPage } = document;
    if (!baseUrl || baseUrl === 'about:blank') return;

    // Chromium commits `chrome-error://chromewebdata/` for failed loads (including link clicks,
    // reloads, and history navigations). Never treat it as a successful commit or clear
    // `navigationError`; instead report the failure using `unreachableUrl` + network errorText.
    if (isErrorPage) {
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
    const committedUrl = `${baseUrl}${document.urlFragment ?? ''}`;

    if (pendingUserNav !== null) {
      const isPriorCommit =
        (loaderId !== null && pendingUserNav.priorLoaderIds.has(loaderId)) ||
        (pendingUserNav.loaderId !== null
          ? loaderId !== null && loaderId !== pendingUserNav.loaderId
          : !urlsMatchForNavigation(committedUrl, pendingUserNav.url));
      if (isPriorCommit) {
        return;
      }
      pendingUserNav = null;
    }

    lastMainDocFailure = null;
    handleMainFrameCommit(committedUrl);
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
      if (!params.frame) return;
      if (
        typeof params.frame.id === 'string' &&
        params.frame.id.length > 0 &&
        !frameIds.has(params.frame.id)
      ) {
        frameIds.add(params.frame.id);
        callbacks.onEvent({ kind: 'frame_attached', frameId: params.frame.id });
      }
      if (params.frame.parentId) return;
      if (params.frame.id) mainFrameId = params.frame.id;
      // Navigating away closes any open <select> menu or file chooser from the previous document.
      dismissSelect();
      dismissFileChooser();
      reportPageFocus(null);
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
      const isErrorPage =
        unreachableUrl !== null || baseUrl?.startsWith('chrome-error://') === true;
      publishMainDocument({
        loaderId,
        baseUrl,
        unreachableUrl,
        isErrorPage,
        urlFragment: params.frame.urlFragment,
      });
      // Last, because it may reload, which waits for the user navigation settled above.
      deviceReload.committed(loaderId, isErrorPage ? null : (baseUrl ?? null));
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
        const result = (await raceAgainstDialog(cdp.send('Page.navigate', { url }))) as
          | {
              readonly loaderId?: string;
              readonly errorText?: string;
            }
          | undefined;
        if (!result) return;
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
          deviceReload.settle();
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
          deviceReload.settle();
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
        await raceAgainstDialog(cdp.send('Page.navigateToHistoryEntry', { entryId: target.id }));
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
        await raceAgainstDialog(cdp.send('Page.navigateToHistoryEntry', { entryId: target.id }));
        return true;
      },
      catch: () => false,
    }).pipe(Effect.catch(() => Effect.succeed(false)));

  const reload = (hard: boolean): Effect.Effect<boolean> =>
    Effect.tryPromise({
      try: async () => {
        await raceAgainstDialog(cdp.send('Page.reload', { ignoreCache: hard }));
        return true;
      },
      catch: () => false,
    }).pipe(Effect.catch(() => Effect.succeed(false)));

  const startScreencast: LiveBrowserTarget['startScreencast'] = (options) =>
    Effect.tryPromise({
      try: () =>
        cdp.send('Page.startScreencast', {
          format: 'jpeg',
          quality: options.quality,
          maxWidth: options.maxWidth,
          maxHeight: options.maxHeight,
          everyNthFrame: options.everyNthFrame,
          // Absent from the published protocol. Chromium's default of 3 drops frames that are still being encoded,
          // which keeps large pages under 60 fps.
          maxFramesInFlight: SCREENCAST_FRAMES_IN_FLIGHT,
        } as Parameters<typeof cdp.send<'Page.startScreencast'>>[1]),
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

  let metricsRevision = 0;
  let activeMetricsCommand: CdpCommand = deviceMetricsCommand(currentViewport);
  const sendDeviceMetrics = () => {
    metricsRevision += 1;
    return sendCommand(activeMetricsCommand);
  };

  const captureScreenshot: LiveBrowserTarget['captureScreenshot'] = (quality) =>
    Effect.tryPromise({
      try: async () => {
        const startedAt = metricsRevision;
        // Chromium ends a capture by restoring the metrics it started with, undoing a resize made
        // meanwhile. `setViewport` cannot wait for it, because a capture of a page that navigates
        // away may never answer.
        const restoreViewport = () => {
          if (metricsRevision !== startedAt) void sendDeviceMetrics().catch(() => undefined);
        };
        // Never pass `clip.scale` (plan constraint / §4.4).
        const capture = cdp.send('Page.captureScreenshot', { format: 'jpeg', quality });
        void capture.then(restoreViewport, restoreViewport);
        const result = (await capture) as { readonly data?: string };
        if (typeof result.data !== 'string' || result.data.length === 0) return null;
        return new Uint8Array(Buffer.from(result.data, 'base64'));
      },
      catch: () => null,
    }).pipe(Effect.catch(() => Effect.succeed(null)));

  const sendIdentityCommand = (command: CdpCommand): Promise<unknown> =>
    held ? held.identitySession.send(command[0], command[1]) : sendCommand(command);

  const reloadForDevice: LiveBrowserTarget['reloadForDevice'] = () =>
    Effect.sync(() => deviceReload.request());

  const setViewport: LiveBrowserTarget['setViewport'] = (viewport) =>
    Effect.tryPromise({
      try: async () => {
        dismissSelect();
        const kind = deviceKind(viewport);
        const kindChanged = kind !== deviceKind(currentViewport);
        currentViewport = viewport;
        activeMetricsCommand = deviceMetricsCommand(viewport);
        deviceReload.setKind(kind);
        await Promise.all([
          sendDeviceMetrics(),
          ...(kindChanged
            ? deviceIdentityCommands(kind, connection.browserUserAgent).map(sendIdentityCommand)
            : []),
        ]);
      },
      catch: () => undefined,
    }).pipe(
      Effect.timeoutOption(Duration.millis(CDP_CONTROL_TIMEOUT_MS)),
      Effect.asVoid,
      Effect.catch(() => Effect.void),
    );

  const mirrorAgentDeviceMetrics: LiveBrowserTarget['mirrorAgentDeviceMetrics'] = (rawParams) =>
    Effect.tryPromise({
      try: async () => {
        activeMetricsCommand =
          rawParams === null
            ? deviceMetricsCommand(currentViewport)
            : ['Emulation.setDeviceMetricsOverride', rawParams];
        await sendDeviceMetrics();
      },
      catch: () => undefined,
    }).pipe(
      Effect.timeoutOption(Duration.millis(CDP_CONTROL_TIMEOUT_MS)),
      Effect.asVoid,
      Effect.catch(() => Effect.void),
    );

  const restoreDeviceState: LiveBrowserTarget['restoreDeviceState'] = (viewport, options) =>
    Effect.tryPromise({
      try: async () => {
        const kind = deviceKind(viewport);
        currentViewport = viewport;
        activeMetricsCommand = deviceMetricsCommand(viewport);
        deviceReload.setKind(kind);
        await cdp.send('Emulation.clearDeviceMetricsOverride').catch(() => undefined);
        await Promise.all([
          sendDeviceMetrics(),
          ...deviceIdentityCommands(kind, connection.browserUserAgent).map(sendIdentityCommand),
          cdp.send('Emulation.setFocusEmulationEnabled', { enabled: options.focused }),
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

  const unansweredMotion = new Set<Promise<void>>();
  /**
   * Sends a scroll or a pointer move without waiting for its answer, which takes the page a frame or more: one at a time
   * cannot keep up with sixty a second. Chromium still handles them, and whatever follows, in order. Past a few
   * unanswered ones it waits, and gives up on a page that stays silent rather than move it long after the fact.
   */
  const dispatchMotion = async (
    params: Parameters<typeof cdp.send<'Input.dispatchMouseEvent'>>[1],
  ): Promise<void> => {
    const giveUpAt = Date.now() + INPUT_TIMEOUT_MS;
    while (unansweredMotion.size >= MAX_UNANSWERED_MOTION) await Promise.race(unansweredMotion);
    if (closed || Date.now() >= giveUpAt) return;
    const answered: Promise<void> = raceAgainstDialog(
      cdp.send('Input.dispatchMouseEvent', params),
    ).then(
      () => void unansweredMotion.delete(answered),
      () => void unansweredMotion.delete(answered),
    );
    unansweredMotion.add(answered);
  };

  const dispatchMouse: LiveBrowserTarget['dispatchMouse'] = (input) =>
    Effect.tryPromise({
      try: async () => {
        if (input.action === 'move') {
          await dispatchMotion({
            type: 'mouseMoved',
            x: input.x,
            y: input.y,
            button: input.button,
            buttons: input.buttons,
            clickCount: input.clickCount,
            modifiers: input.modifiers,
          });
          return;
        }
        if (input.action === 'up' && input.button === 'left' && suppressNextLeftMouseUp) {
          suppressNextLeftMouseUp = false;
          return;
        }
        if (input.action === 'down') {
          suppressNextLeftMouseUp = false;
        }
        if (input.action === 'down' && input.button === 'left' && input.modifiers === 0) {
          dismissSelect();
          // Probe whether a same-origin native <select> sits at (x, y).
          let guardObjectId: string | null = null;
          try {
            const evalResult = (await raceAgainstDialog(
              cdp.send('Runtime.evaluate', {
                expression: `(${GUARD_SELECT_SCRIPT})(${JSON.stringify(input.x)}, ${JSON.stringify(input.y)}, ${SELECT_OPTION_LIMIT})`,
                returnByValue: false,
              }),
            )) as { readonly result?: { readonly objectId?: string } } | undefined;
            if (typeof evalResult?.result?.objectId === 'string') {
              guardObjectId = evalResult.result.objectId;
            }
          } catch {
            guardObjectId = null;
          }

          if (guardObjectId !== null) {
            let keptGuard = false;
            try {
              await raceAgainstDialog(
                cdp.send('Input.dispatchMouseEvent', {
                  type: 'mousePressed',
                  x: input.x,
                  y: input.y,
                  button: input.button,
                  buttons: input.buttons,
                  clickCount: input.clickCount,
                  modifiers: input.modifiers,
                }),
              );
              await cdp.send('Runtime.callFunctionOn', {
                objectId: guardObjectId,
                functionDeclaration: 'function() { this.stop(); }',
                returnByValue: true,
              });
              await raceAgainstDialog(
                cdp.send('Input.dispatchMouseEvent', {
                  type: 'mouseReleased',
                  x: input.x,
                  y: input.y,
                  button: input.button,
                  buttons: 0,
                  clickCount: input.clickCount,
                  modifiers: input.modifiers,
                }),
              );
              suppressNextLeftMouseUp = true;
              const offerResult = (await cdp.send('Runtime.callFunctionOn', {
                objectId: guardObjectId,
                functionDeclaration: OFFER_SELECT_SCRIPT,
                arguments: [{ value: SELECT_LABEL_LIMIT }, { value: SELECT_OPTION_LIMIT }],
                returnByValue: true,
              })) as {
                readonly result?: {
                  readonly value?: {
                    readonly options: readonly {
                      readonly label: string;
                      readonly disabled: boolean;
                    }[];
                    readonly selectedIndex: number;
                    readonly x: number;
                    readonly y: number;
                    readonly width: number;
                    readonly height: number;
                  } | null;
                };
              };
              const offered = offerResult.result?.value ?? null;
              if (offered && Array.isArray(offered.options) && offered.options.length > 0) {
                const selectId = randomUUID();
                activeSelect = { selectId, guardObjectId };
                keptGuard = true;
                callbacks.onEvent({
                  kind: 'select_menu',
                  menu: {
                    selectId,
                    x: offered.x,
                    y: offered.y,
                    width: offered.width,
                    height: offered.height,
                    selectedIndex: offered.selectedIndex,
                    options: offered.options,
                  },
                });
              }
            } finally {
              if (!keptGuard) {
                void cdp.send('Runtime.releaseObject', { objectId: guardObjectId }).catch(() => {});
              }
            }
            return;
          }
        }

        await raceAgainstDialog(
          cdp.send('Input.dispatchMouseEvent', {
            type: input.action === 'down' ? 'mousePressed' : 'mouseReleased',
            x: input.x,
            y: input.y,
            button: input.button,
            buttons: input.buttons,
            clickCount: input.clickCount,
            modifiers: input.modifiers,
          }),
        );
      },
      catch: () => undefined,
    }).pipe(
      Effect.timeoutOption(Duration.millis(INPUT_TIMEOUT_MS)),
      Effect.asVoid,
      Effect.catch(() => Effect.void),
    );

  const dispatchWheel: LiveBrowserTarget['dispatchWheel'] = (input) =>
    Effect.tryPromise({
      try: () => {
        dismissSelect();
        return dispatchMotion({
          type: 'mouseWheel',
          x: input.x,
          y: input.y,
          deltaX: input.deltaX,
          deltaY: input.deltaY,
          modifiers: input.modifiers,
        });
      },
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
        return raceAgainstDialog(
          cdp.send('Input.dispatchKeyEvent', {
            type,
            key: input.key,
            code: input.code,
            ...(hasText ? { text: input.text, unmodifiedText: input.text } : {}),
            windowsVirtualKeyCode: input.windowsVirtualKeyCode,
            nativeVirtualKeyCode: input.windowsVirtualKeyCode,
            modifiers: input.modifiers,
            autoRepeat: input.autoRepeat,
            ...(commands ? { commands: [...commands] } : {}),
          }),
        );
      },
      catch: () => undefined,
    }).pipe(
      Effect.timeoutOption(Duration.millis(INPUT_TIMEOUT_MS)),
      Effect.asVoid,
      Effect.catch(() => Effect.void),
    );

  const insertText: LiveBrowserTarget['insertText'] = (text) =>
    Effect.tryPromise({
      try: () => raceAgainstDialog(cdp.send('Input.insertText', { text })),
      catch: () => undefined,
    }).pipe(
      Effect.timeoutOption(Duration.millis(INPUT_TIMEOUT_MS)),
      Effect.asVoid,
      Effect.catch(() => Effect.void),
    );

  const replyDialog: LiveBrowserTarget['replyDialog'] = (dialogId, accept, promptText) =>
    Effect.tryPromise({
      try: async () => {
        if (!activeDialog || activeDialog.dialogId !== dialogId) return false;
        activeDialog = null;
        try {
          await cdp.send('Page.handleJavaScriptDialog', {
            accept,
            ...(promptText !== null ? { promptText } : {}),
          });
        } catch {
          // Dialog may have already closed if the page navigated or crashed.
        }
        callbacks.onEvent({ kind: 'dialog_closed', dialogId });
        return true;
      },
      catch: () => false,
    }).pipe(Effect.catch(() => Effect.succeed(false)));

  const replySelect: LiveBrowserTarget['replySelect'] = (selectId, index) =>
    Effect.tryPromise({
      try: async () => {
        if (!activeSelect || activeSelect.selectId !== selectId) return false;
        const { guardObjectId } = activeSelect;
        activeSelect = null;
        try {
          if (index !== null) {
            await cdp.send('Runtime.callFunctionOn', {
              objectId: guardObjectId,
              functionDeclaration: CHOOSE_SELECT_SCRIPT,
              arguments: [{ value: index }],
              returnByValue: true,
            });
          }
        } finally {
          void cdp.send('Runtime.releaseObject', { objectId: guardObjectId }).catch(() => {});
          callbacks.onEvent({ kind: 'select_menu_closed', selectId });
        }
        return true;
      },
      catch: () => false,
    }).pipe(Effect.catch(() => Effect.succeed(false)));

  const uploadFiles: LiveBrowserTarget['uploadFiles'] = (chooserId, files) =>
    Effect.suspend(() => {
      if (!activeFileChooser || activeFileChooser.chooserId !== chooserId) {
        return Effect.fail(
          new BrowserRejected({
            reason: 'file_chooser_not_open',
            message: 'No matching file chooser is currently open.',
          }),
        );
      }
      const { chooser } = activeFileChooser;
      activeFileChooser = null;
      return Effect.tryPromise({
        try: async () => {
          try {
            await chooser.setFiles(
              files.map((file) => ({
                name: file.name,
                mimeType: file.mimeType,
                buffer: file.buffer,
              })),
            );
            return { acceptedCount: files.length };
          } finally {
            callbacks.onEvent({ kind: 'file_chooser_closed', chooserId });
          }
        },
        catch: () =>
          new BrowserRejected({
            reason: 'file_chooser_not_open',
            message: 'The file chooser closed before files could be applied.',
          }),
      });
    });

  const cancelFileChooser: LiveBrowserTarget['cancelFileChooser'] = (chooserId) =>
    Effect.sync(() => {
      if (!activeFileChooser || activeFileChooser.chooserId !== chooserId) return false;
      activeFileChooser = null;
      callbacks.onEvent({ kind: 'file_chooser_closed', chooserId });
      return true;
    });

  const close = (): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (closed) return Effect.void;
      closed = true;
      if (activeDialog) {
        const pending = activeDialog;
        activeDialog = null;
        notifyDialogOpened();
        void cdp.send('Page.handleJavaScriptDialog', { accept: false }).catch(() => {});
        callbacks.onEvent({ kind: 'dialog_closed', dialogId: pending.dialogId });
      }
      dismissSelect();
      dismissFileChooser();
      return managed.close();
    });

  // For an adopted popup that already committed before we attached, seed its URL/title/readyState
  // (or report its load failure if Chromium already committed an internal error page).
  let isInitiallyLoaded = false;
  if (setupOptions.adopted) {
    if (setupOptions.getNavigationSeq) {
      currentNavigationSeq = Math.max(currentNavigationSeq, setupOptions.getNavigationSeq());
    }
    const initialFrame = frameTree.frameTree?.frame;
    const initialFrameUrl = initialFrame?.url;
    const initialUnreachableUrl =
      typeof initialFrame?.unreachableUrl === 'string' && initialFrame.unreachableUrl.length > 0
        ? initialFrame.unreachableUrl
        : null;
    if (
      (typeof initialFrameUrl === 'string' && initialFrameUrl.startsWith('chrome-error://')) ||
      initialUnreachableUrl !== null
    ) {
      isInitiallyLoaded = true;
      const failedUrl = initialUnreachableUrl ?? initialFrameUrl ?? '';
      const errorText = setupOptions.getInitialErrorText?.() || 'net::ERR_FAILED';
      callbacks.onEvent({
        kind: 'navigation_failed',
        url: failedUrl,
        errorText,
        navigationSeq: currentNavigationSeq,
      });
      callbacks.onEvent({
        kind: 'loading',
        isLoading: false,
        flushNow: true,
        navigationSeq: currentNavigationSeq,
      });
    } else {
      if (
        typeof initialFrameUrl === 'string' &&
        initialFrameUrl.length > 0 &&
        initialFrameUrl !== 'about:blank'
      ) {
        handleMainFrameCommit(initialFrameUrl);
      }
      try {
        const readyEval = (await cdp.send('Runtime.evaluate', {
          expression: 'document.readyState',
          returnByValue: true,
        })) as { readonly result?: { readonly value?: unknown } };
        isInitiallyLoaded = readyEval.result?.value === 'complete';
      } catch {
        isInitiallyLoaded = false;
      }
      if (isInitiallyLoaded) {
        callbacks.onEvent({
          kind: 'loading',
          isLoading: false,
          flushNow: true,
          navigationSeq: currentNavigationSeq,
        });
      }
    }
  }

  const syncNavigationSeq = (navigationSeq: number) => {
    if (navigationSeq > currentNavigationSeq) {
      currentNavigationSeq = navigationSeq;
    }
  };

  return {
    cdpTargetId: targetId,
    get mainFrameId() {
      return mainFrameId;
    },
    frameIds,
    isInitiallyLoaded,
    get viewport() {
      return currentViewport;
    },
    beginNavigation,
    syncNavigationSeq,
    navigate,
    goBack,
    goForward,
    reload,
    startScreencast,
    stopScreencast,
    ackScreencastFrame,
    captureScreenshot,
    setViewport,
    mirrorAgentDeviceMetrics,
    restoreDeviceState,
    reloadForDevice,
    setDebuggerWatch,
    freeze,
    thaw,
    dispatchMouse,
    dispatchWheel,
    dispatchKey,
    insertText,
    replyDialog,
    replySelect,
    uploadFiles,
    cancelFileChooser,
    close,
  };
}

const make = Effect.gen(function* () {
  const host = yield* ChromiumHost;
  let lastKnownUserAgent =
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/159.0.0.0 Safari/537.36';

  return BrowserTargetDriver.of({
    ensureReady: Effect.tap(host.ensureStarted, (conn) =>
      Effect.sync(() => {
        lastKnownUserAgent = conn.browserUserAgent;
      }),
    ).pipe(Effect.asVoid),
    wsEndpoint: Effect.map(host.currentConnection, (conn) => conn?.wsEndpoint ?? null),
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
          lastKnownUserAgent = connection.browserUserAgent;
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
    adoptTarget: (cdpTargetId, callbacks, options) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const connection = yield* host.currentConnection;
          if (!connection) {
            return yield* new BrowserLaunchFailed({
              reason: 'chromium_crashed',
              diagnostic: 'Chromium is not running.',
              status: 503,
            });
          }
          lastKnownUserAgent = connection.browserUserAgent;
          let acquiredPage: ManagedBrowserPage | null = null;
          let setupSucceeded = false;
          return yield* Effect.gen(function* () {
            const managed = yield* restore(
              connection.attachPage(cdpTargetId).pipe(
                Effect.tap((page) =>
                  Effect.sync(() => {
                    acquiredPage = page;
                  }),
                ),
              ),
            );
            const live = yield* restore(
              Effect.tryPromise({
                try: () =>
                  setupManagedPage(connection, managed, callbacks, {
                    adopted: true,
                    ...(options?.held ? { held: options.held } : {}),
                    ...(options?.getNavigationSeq
                      ? { getNavigationSeq: options.getNavigationSeq }
                      : {}),
                    ...(options?.getInitialErrorText
                      ? { getInitialErrorText: options.getInitialErrorText }
                      : {}),
                  }),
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
              Effect.suspend(() => {
                if (!setupSucceeded && acquiredPage !== null) {
                  options?.onAdoptCleanup?.();
                  return acquiredPage.close();
                }
                return Effect.void;
              }),
            ),
          );
        }),
      ),
    sendHeldPopupOverrides: (session, viewport) =>
      sendHeldPopupOverrides(session, lastKnownUserAgent, viewport),
    onCrash: (listener) => host.onCrash(listener),
    onPopupAttached: (listener) => host.onPopupAttached(listener),
    onTargetDestroyed: (listener) => host.onTargetDestroyed(listener),
    onDownloadEvent: (listener) => host.onDownloadEvent(listener),
  });
});

export class BrowserTargetDriver extends Context.Service<
  BrowserTargetDriver,
  BrowserTargetDriverShape
>()('isagi/runtime/browser/BrowserTargetDriver') {
  static readonly layerNoDeps = Layer.effect(BrowserTargetDriver, make);
  static readonly layer = BrowserTargetDriver.layerNoDeps.pipe(Layer.provide(ChromiumHost.layer));
}
