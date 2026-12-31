import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';

import {
  Context,
  Duration,
  Effect,
  Fiber,
  Layer,
  PubSub,
  Queue,
  Scope,
  Semaphore,
  Stream,
} from 'effect';

import type {
  BrowserSessionFacts,
  BrowserStreamClientMessage,
  BrowserTargetId,
  CreateEphemeralBrowserInput,
  BrowserViewportState,
  SetBrowserDevicePresetInput,
} from '@isagi/shared/contracts';

import { InternalEvents } from '../../platform/events/index.js';
import type { DatabaseError, RuntimeDrizzleDatabase } from '../../platform/persistence/index.js';
import {
  BrowserHostSetupRequired,
  BrowserRejected,
  BrowserUnavailable,
  type BrowserDomainError,
  type BrowserHostError,
} from '../errors.js';
import type { HeldPopupInfo, RawCdpSession } from '../host/popup-gate.js';
import type { ChromiumDownloadEvent } from '../host/process.js';
import {
  DEFAULT_BROWSER_VIEWPORT,
  durableTargetId,
  ephemeralTargetId,
  parseDurableTargetId,
  parseEphemeralTargetId,
  safeUrlForLog,
  type BrowserLiveState,
  type BrowserSessionRow,
  type BrowserViewerAttachment,
  type BrowserViewerHandle,
  type EphemeralOrigin,
  type PopupEvent,
} from '../types.js';
import type {
  OpenDialogState,
  OpenFileChooserState,
  OpenSelectMenuState,
  ParsedUploadFile,
  TrackedDownloadState,
} from './bridges.js';
import { createDownloadTracker } from './download-tracker.js';
import { BrowserDownloadsStore } from './downloads-gc.js';
import { deviceKind } from './emulation.js';
import { createPopupOrchestrator } from './popup-orchestrator.js';
import {
  EPHEMERAL_IDLE_EXPIRY,
  isTrustedPopupInput,
  TRUSTED_POPUP_TRIGGER_TTL_MS,
} from './popups.js';
import { presetViewport } from './presets.js';
import {
  clearLivePrompts as clearEntryLivePrompts,
  notifyViewers,
  replayOpenPromptsToViewer,
} from './prompts.js';
import { BrowserRepository, type InsertBrowserSessionInput } from './repository.js';
import { deriveBrowserSessionFacts } from './row-mapper.js';
import {
  clampViewportDimensions,
  createScreencastController,
  DEFAULT_QUALITY,
  RENDER_SCALE,
  RESIZE_DEBOUNCE_MS,
  shouldFreezeTarget,
  type ScreencastConfig,
  type ScreencastController,
} from './screencast.js';
import { BrowserTargetDriver, type LiveBrowserTarget, type TargetEvent } from './target.js';
import { artifactBrowserUrl, canonicalizeUserBrowserUrl, isPersistableBrowserUrl } from './urls.js';

const NAVIGATION_PERSIST_DEBOUNCE = Duration.millis(300);

interface ViewerEntry {
  readonly handle: BrowserViewerHandle;
  paused: boolean;
  maxWidth: number | null;
  maxHeight: number | null;
  lastCssWidth: number | null;
  lastCssHeight: number | null;
  quality: number;
}

interface TargetEntry {
  kind: 'durable' | 'ephemeral';
  sessionId: number | null;
  ephemeralId: string | null;
  ephemeralOrigin: EphemeralOrigin | null;
  worktreeId: number;
  generation: number;
  navigationSeq: number;
  liveTarget: LiveBrowserTarget | null;
  screencast: ScreencastController | null;
  state: BrowserLiveState;
  readonly viewers: Map<string, ViewerEntry>;
  readonly frameIds: Set<string>;
  lastTrustedPopupTriggerAtMs: number;
  lastActiveViewerId: string | null;
  devToolsAttachmentCount: number;
  openDialog: OpenDialogState | null;
  openSelectMenu: OpenSelectMenuState | null;
  openFileChooser: OpenFileChooserState | null;
  readonly downloads: Map<string, TrackedDownloadState>;
  openedAsPopup: boolean;
  closingByUs: boolean;
  destroyedByPage: boolean;
  popupClosedPublished: boolean;
  openerCdpTargetId: string | null;
  triggeringViewerId: string | null;
  popupReadyPublished: boolean;
  attachmentReceived: boolean;
  pendingCdpTargetId: string | null;
  pendingNavigateUrl: string | null;
  rawPopupErrorText: string | null;
  rawPopupSession: RawCdpSession | null;
  closeRawPopup: (() => void) | null;
  unsubscribeRawPopupDialog: (() => void) | null;
  unsubscribeRawPopupNetwork: (() => void) | null;
  popupCommitFallbackFiber: Fiber.Fiber<void, never> | null;
  idleExpiryFiber: Fiber.Fiber<void, never> | null;
  pendingPersistFiber: Fiber.Fiber<void, never> | null;
  pendingPatch: { readonly lastUrl?: string | null; readonly title?: string | null } | null;
  pendingResizeFiber: Fiber.Fiber<void, never> | null;
  /**
   * Orders viewport changes (pane resizes and presets) so the page's real metrics always match the
   * published `state.viewport`. Taken before the target lock, never while holding it, because the
   * change waits on the page.
   */
  readonly viewportLock: Semaphore.Semaphore;
  activeNavigateFiber: Fiber.Fiber<void, never> | null;
}

type ServiceInternalEvent =
  | {
      readonly kind: 'target_event';
      readonly entry: TargetEntry;
      readonly generation: number;
      readonly event: TargetEvent;
    }
  | {
      readonly kind: 'worktree_activation_change';
      readonly nextWorktreeId: number | null;
    }
  | { readonly kind: 'chromium_crashed' }
  | { readonly kind: 'popup_attached'; readonly popup: HeldPopupInfo }
  | { readonly kind: 'target_destroyed'; readonly cdpTargetId: string }
  | { readonly kind: 'download_event'; readonly event: ChromiumDownloadEvent }
  | { readonly kind: 'downloads_expired'; readonly downloadIds: readonly string[] };

export interface BrowserServiceShape {
  readonly factsForSessions: (
    rows: readonly BrowserSessionRow[],
  ) => Effect.Effect<readonly BrowserSessionFacts[]>;
  readonly insertInTransaction: (
    db: RuntimeDrizzleDatabase,
    input: InsertBrowserSessionInput,
  ) => BrowserSessionRow;
  readonly validateUserUrl: (rawUrl: string) => Effect.Effect<string, BrowserRejected>;
  readonly attachViewer: (
    targetId: BrowserTargetId,
    viewer: BrowserViewerHandle,
  ) => Effect.Effect<BrowserViewerAttachment, BrowserDomainError | DatabaseError>;
  readonly createEphemeral: (input: {
    readonly worktreeId: number;
    readonly url: string;
    readonly origin?: EphemeralOrigin;
  }) => Effect.Effect<
    { readonly targetId: BrowserTargetId; readonly url: string; readonly title: string | null },
    BrowserDomainError
  >;
  /** Opens a chat artifact as an ephemeral sidebar page. */
  readonly createArtifactPreview: (
    input: CreateEphemeralBrowserInput,
  ) => Effect.Effect<
    { readonly targetId: BrowserTargetId; readonly url: string; readonly title: string | null },
    BrowserDomainError
  >;
  /**
   * The sidebar page a promotion is about to move, or `null` when it is already gone. Refuses a target that exists but
   * is not this worktree's sidebar page.
   */
  readonly findSidebarPreview: (
    targetId: BrowserTargetId,
    worktreeId: number,
  ) => Effect.Effect<
    { readonly url: string | null; readonly title: string | null } | null,
    BrowserRejected
  >;
  readonly closeEphemeral: (
    targetId: BrowserTargetId,
  ) => Effect.Effect<{ readonly closed: boolean }, BrowserRejected>;
  readonly rebindEphemeralToDurable: (
    ephemeralTargetId: BrowserTargetId,
    row: BrowserSessionRow,
  ) => Effect.Effect<{ readonly rebound: boolean }>;
  readonly navigate: (
    targetId: BrowserTargetId,
    rawUrl: string,
  ) => Effect.Effect<{ readonly url: string }, BrowserRejected | DatabaseError>;
  readonly goBack: (
    targetId: BrowserTargetId,
  ) => Effect.Effect<{ readonly navigated: boolean }, BrowserRejected>;
  readonly goForward: (
    targetId: BrowserTargetId,
  ) => Effect.Effect<{ readonly navigated: boolean }, BrowserRejected>;
  readonly reload: (
    targetId: BrowserTargetId,
    hard: boolean,
  ) => Effect.Effect<{ readonly reloaded: boolean }, BrowserRejected>;
  readonly restartTarget: (
    targetId: BrowserTargetId,
  ) => Effect.Effect<{ readonly restarted: boolean }, BrowserDomainError | DatabaseError>;
  /**
   * Applies a device preset, a custom size or `responsive` to a live page, for every viewer. Never
   * saved: losing the window resets it. Rejects a page with no live window.
   */
  readonly setDevicePreset: (
    targetId: BrowserTargetId,
    input: SetBrowserDevicePresetInput,
  ) => Effect.Effect<BrowserViewportState, BrowserRejected>;
  readonly uploadFiles: (
    targetId: BrowserTargetId,
    chooserId: string,
    files: readonly ParsedUploadFile[],
  ) => Effect.Effect<{ readonly acceptedCount: number }, BrowserRejected>;
  readonly openDownload: (downloadId: string) => Effect.Effect<
    {
      readonly stream: Readable;
      readonly byteSize: number;
      readonly fileName: string;
    },
    BrowserRejected
  >;
  readonly popupEvents: Stream.Stream<PopupEvent>;
  readonly announcePopupOpened: (
    browserSessionId: number,
    placement: {
      readonly worktreeId: number;
      readonly surfaceId: number;
      readonly paneId: number;
    },
  ) => Effect.Effect<void>;
  /** Whether DevTools may attach to this Chromium target: only a live durable page's window. */
  readonly resolveDevToolsTarget: (cdpTargetId: string) => Effect.Effect<boolean>;
  /** Counts a DevTools connection, thawing the page. False when the page is not live. */
  readonly onDevToolsAttach: (cdpTargetId: string) => Effect.Effect<boolean>;
  /** Ends one counted connection. A no-op for a window that has since been replaced. */
  readonly onDevToolsDetach: (cdpTargetId: string) => Effect.Effect<void>;
  readonly closeTargetsForSessions: (sessionIds: readonly number[]) => Effect.Effect<void>;
  readonly deleteSessionsInTransaction: (
    db: RuntimeDrizzleDatabase,
    sessionIds: readonly number[],
  ) => Effect.Effect<void>;
  readonly deleteWorktreeSessionsInTransaction: (
    db: RuntimeDrizzleDatabase,
    worktreeIds: readonly number[],
  ) => Effect.Effect<void>;
  readonly deleteProjectSessionsInTransaction: (
    db: RuntimeDrizzleDatabase,
    projectId: number,
  ) => Effect.Effect<void>;
}

function initialLiveState(
  url: string | null,
  title: string | null,
  cdpTargetId: string | null,
): BrowserLiveState {
  return {
    status: cdpTargetId ? 'ready' : 'idle',
    url,
    title,
    canGoBack: false,
    canGoForward: false,
    isLoading: false,
    devToolsTargetId: cdpTargetId,
    debuggerPaused: false,
    viewport: DEFAULT_BROWSER_VIEWPORT,
    navigationError: null,
    failureReason: null,
    failureDiagnostic: null,
    missingLibraries: [],
  };
}

function hostErrorToFailureProjection(error: BrowserHostError): {
  readonly statePatch: Pick<
    BrowserLiveState,
    | 'status'
    | 'isLoading'
    | 'devToolsTargetId'
    | 'debuggerPaused'
    | 'failureReason'
    | 'failureDiagnostic'
    | 'missingLibraries'
  >;
  readonly viewerError: {
    readonly code:
      | 'browser_unavailable'
      | 'browser_launch_failed'
      | 'browser_host_setup_required'
      | 'chromium_crashed';
    readonly reason: string;
    readonly missingLibraries: readonly string[];
    readonly diagnostic: string | null;
  };
} {
  if (error instanceof BrowserUnavailable) {
    return {
      statePatch: {
        status: 'failed',
        isLoading: false,
        devToolsTargetId: null,
        debuggerPaused: false,
        failureReason: 'browser_unavailable',
        failureDiagnostic: error.diagnostic,
        missingLibraries: [],
      },
      viewerError: {
        code: 'browser_unavailable',
        reason: 'browser_unavailable',
        missingLibraries: [],
        diagnostic: error.diagnostic,
      },
    };
  }
  if (error instanceof BrowserHostSetupRequired) {
    return {
      statePatch: {
        status: 'failed',
        isLoading: false,
        devToolsTargetId: null,
        debuggerPaused: false,
        failureReason: error.reason,
        failureDiagnostic: error.diagnostic,
        missingLibraries: [...error.missingLibraries],
      },
      viewerError: {
        code: 'browser_host_setup_required',
        reason: error.reason,
        missingLibraries: [...error.missingLibraries],
        diagnostic: error.diagnostic,
      },
    };
  }
  const crashed = error.reason === 'chromium_crashed';
  return {
    statePatch: {
      status: crashed ? 'crashed' : 'failed',
      isLoading: false,
      devToolsTargetId: null,
      debuggerPaused: false,
      failureReason: crashed ? 'chromium_crashed' : 'launch_failed',
      failureDiagnostic: error.diagnostic,
      missingLibraries: [],
    },
    viewerError: {
      code: crashed ? 'chromium_crashed' : 'browser_launch_failed',
      reason: error.reason,
      missingLibraries: [],
      diagnostic: error.diagnostic,
    },
  };
}

function targetIdOfEntry(entry: TargetEntry): BrowserTargetId {
  if (entry.kind === 'durable' && entry.sessionId !== null) {
    return durableTargetId(entry.sessionId);
  }
  return ephemeralTargetId(entry.ephemeralId ?? '00000000');
}

function activeTransferCountOf(entry: TargetEntry): number {
  let count = 0;
  for (const download of entry.downloads.values()) {
    if (download.state === 'started') count += 1;
  }
  return count;
}

const make = Effect.gen(function* () {
  const repository = yield* BrowserRepository;
  const driver = yield* BrowserTargetDriver;
  const downloadsStore = yield* BrowserDownloadsStore;
  const eventBus = yield* InternalEvents;
  const serviceScope = yield* Effect.scope;

  const durableTargets = new Map<number, TargetEntry>();
  const ephemeralTargets = new Map<string, TargetEntry>();
  const durableLocks = new Map<number, Semaphore.Semaphore>();
  const ephemeralLocks = new Map<string, Semaphore.Semaphore>();
  const popupPubSub = yield* PubSub.unbounded<PopupEvent>();

  let activeWorktreeId: number | null = null;
  let nextGeneration = 0;

  const lockForDurable = (sessionId: number): Semaphore.Semaphore => {
    let lock = durableLocks.get(sessionId);
    if (!lock) {
      lock = Semaphore.makeUnsafe(1);
      durableLocks.set(sessionId, lock);
    }
    return lock;
  };

  const lockForEphemeral = (ephemeralId: string): Semaphore.Semaphore => {
    let lock = ephemeralLocks.get(ephemeralId);
    if (!lock) {
      lock = Semaphore.makeUnsafe(1);
      ephemeralLocks.set(ephemeralId, lock);
    }
    return lock;
  };

  const withDurableLock = <A, E, R>(
    sessionId: number,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> => lockForDurable(sessionId).withPermits(1)(effect);

  const withEphemeralLock = <A, E, R>(
    ephemeralId: string,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> => lockForEphemeral(ephemeralId).withPermits(1)(effect);

  const withEntryLock = <A, E, R>(
    entry: TargetEntry,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> => {
    if (entry.kind === 'durable' && entry.sessionId !== null) {
      return withDurableLock(entry.sessionId, effect);
    }
    if (entry.kind === 'ephemeral' && entry.ephemeralId !== null) {
      return withEphemeralLock(entry.ephemeralId, effect);
    }
    return effect;
  };

  const isEntryRegistered = (entry: TargetEntry): boolean => {
    if (entry.kind === 'durable' && entry.sessionId !== null) {
      return durableTargets.get(entry.sessionId) === entry;
    }
    if (entry.kind === 'ephemeral' && entry.ephemeralId !== null) {
      return ephemeralTargets.get(entry.ephemeralId) === entry;
    }
    return false;
  };

  const lookupEntryByTargetId = (targetId: BrowserTargetId): TargetEntry | null => {
    const durableId = parseDurableTargetId(targetId);
    if (durableId !== null) return durableTargets.get(durableId) ?? null;
    const ephemId = parseEphemeralTargetId(targetId);
    if (ephemId !== null) return ephemeralTargets.get(ephemId) ?? null;
    return null;
  };

  const findDurableByCdpTarget = (cdpTargetId: string): TargetEntry | null => {
    for (const entry of durableTargets.values()) {
      if (entry.liveTarget?.cdpTargetId === cdpTargetId) return entry;
    }
    return null;
  };

  const findAnyByCdpTarget = (cdpTargetId: string): TargetEntry | null => {
    for (const entry of durableTargets.values()) {
      if (
        entry.liveTarget?.cdpTargetId === cdpTargetId ||
        entry.pendingCdpTargetId === cdpTargetId ||
        entry.state.devToolsTargetId === cdpTargetId
      ) {
        return entry;
      }
    }
    for (const entry of ephemeralTargets.values()) {
      if (
        entry.liveTarget?.cdpTargetId === cdpTargetId ||
        entry.pendingCdpTargetId === cdpTargetId ||
        entry.state.devToolsTargetId === cdpTargetId
      ) {
        return entry;
      }
    }
    return null;
  };

  const findAnyByFrameId = (frameId: string): TargetEntry | null => {
    if (!frameId) return null;
    const matches = (entry: TargetEntry) =>
      entry.frameIds.has(frameId) ||
      entry.liveTarget?.frameIds.has(frameId) === true ||
      entry.liveTarget?.mainFrameId === frameId ||
      entry.liveTarget?.cdpTargetId === frameId ||
      entry.pendingCdpTargetId === frameId ||
      entry.state.devToolsTargetId === frameId;
    for (const entry of ephemeralTargets.values()) {
      if (matches(entry)) return entry;
    }
    for (const entry of durableTargets.values()) {
      if (matches(entry)) return entry;
    }
    return null;
  };

  const broadcastState = (entry: TargetEntry) =>
    notifyViewers(entry.viewers, (v) => v.onState?.(entry.state));
  const broadcastDialog = (entry: TargetEntry, dialog: OpenDialogState) =>
    notifyViewers(entry.viewers, (v) => v.onDialog?.(dialog));
  const broadcastDialogClosed = (entry: TargetEntry, dialogId: string) =>
    notifyViewers(entry.viewers, (v) => v.onDialogClosed?.(dialogId));
  const broadcastSelectMenu = (entry: TargetEntry, menu: OpenSelectMenuState) =>
    notifyViewers(entry.viewers, (v) => v.onSelectMenu?.(menu));
  const broadcastSelectMenuClosed = (entry: TargetEntry, selectId: string) =>
    notifyViewers(entry.viewers, (v) => v.onSelectMenuClosed?.(selectId));
  const broadcastFileChooser = (entry: TargetEntry, chooser: OpenFileChooserState) =>
    notifyViewers(entry.viewers, (v) => v.onFileChooser?.(chooser));
  const broadcastFileChooserClosed = (entry: TargetEntry, chooserId: string) =>
    notifyViewers(entry.viewers, (v) => v.onFileChooserClosed?.(chooserId));
  const broadcastDownload = (entry: TargetEntry, download: TrackedDownloadState) =>
    notifyViewers(entry.viewers, (v) => v.onDownload?.(download));
  const clearLivePrompts = (entry: TargetEntry, cancelInFlightDownloads: boolean) =>
    clearEntryLivePrompts(entry, downloadsStore, cancelInFlightDownloads);

  const toViewerEntry = (handle: BrowserViewerHandle): ViewerEntry => ({
    handle,
    paused: handle.paused === true,
    maxWidth:
      typeof handle.maxWidth === 'number' && Number.isFinite(handle.maxWidth) && handle.maxWidth > 0
        ? Math.round(handle.maxWidth)
        : null,
    maxHeight:
      typeof handle.maxHeight === 'number' &&
      Number.isFinite(handle.maxHeight) &&
      handle.maxHeight > 0
        ? Math.round(handle.maxHeight)
        : null,
    lastCssWidth: null,
    lastCssHeight: null,
    quality:
      typeof handle.quality === 'number' && Number.isFinite(handle.quality) && handle.quality > 0
        ? Math.min(100, Math.max(1, Math.round(handle.quality)))
        : DEFAULT_QUALITY,
  });

  const activeUnpausedViewers = (entry: TargetEntry): ViewerEntry[] => {
    const result: ViewerEntry[] = [];
    for (const viewer of entry.viewers.values()) {
      if (!viewer.paused) result.push(viewer);
    }
    return result;
  };

  const selectResponsiveViewer = (entry: TargetEntry): ViewerEntry | undefined => {
    const lastActive =
      entry.lastActiveViewerId === null ? undefined : entry.viewers.get(entry.lastActiveViewerId);
    if (
      lastActive &&
      !lastActive.paused &&
      lastActive.lastCssWidth !== null &&
      lastActive.lastCssHeight !== null
    ) {
      return lastActive;
    }
    return activeUnpausedViewers(entry).find(
      (candidate) => candidate.lastCssWidth !== null && candidate.lastCssHeight !== null,
    );
  };

  const computeScreencastConfig = (entry: TargetEntry): ScreencastConfig => {
    const baseMaxWidth = Math.max(1, Math.round(entry.state.viewport.width * RENDER_SCALE));
    const baseMaxHeight = Math.max(1, Math.round(entry.state.viewport.height * RENDER_SCALE));
    const unpaused = activeUnpausedViewers(entry);

    // A device keeps its exact 2x frames however small a viewer draws it (§4.4).
    const honorsCaps = entry.state.viewport.presetId === 'responsive';
    let cappedWidth = 0;
    let cappedHeight = 0;
    let hasCap = false;
    let quality = DEFAULT_QUALITY;

    for (const viewer of unpaused) {
      if (honorsCaps && viewer.maxWidth !== null && viewer.maxHeight !== null) {
        hasCap = true;
        cappedWidth = Math.max(cappedWidth, viewer.maxWidth);
        cappedHeight = Math.max(cappedHeight, viewer.maxHeight);
      }
      quality = Math.max(quality, viewer.quality);
    }

    return {
      maxWidth: hasCap ? Math.max(1, Math.min(baseMaxWidth, cappedWidth)) : baseMaxWidth,
      maxHeight: hasCap ? Math.max(1, Math.min(baseMaxHeight, cappedHeight)) : baseMaxHeight,
      quality,
    };
  };

  const makeScreencastController = (
    entry: TargetEntry,
    liveTarget: LiveBrowserTarget,
  ): ScreencastController =>
    createScreencastController(serviceScope, liveTarget, (frame) => {
      let delivered = 0;
      for (const viewer of entry.viewers.values()) {
        if (viewer.paused || !viewer.handle.onFrame) continue;
        delivered += 1;
        try {
          viewer.handle.onFrame(frame);
        } catch {
          // isolate viewer callback errors
        }
      }
      return delivered;
    });

  const thawEntryIfFrozen = (entry: TargetEntry): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (!entry.liveTarget || entry.state.status !== 'frozen') return;
      yield* entry.liveTarget.thaw();
      entry.state = { ...entry.state, status: 'ready' };
      broadcastState(entry);
      if (entry.kind === 'durable' && entry.sessionId !== null) {
        yield* eventBus.publish({
          type: 'browser_session_changed',
          browserSessionId: entry.sessionId,
        });
      }
    });

  const pushInitialFrameToViewer = (
    entry: TargetEntry,
    viewer: BrowserViewerHandle,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (!entry.screencast || !entry.screencast.isActive) return;
      const cached = entry.screencast.lastFrame;
      if (cached && cached.byteLength > 0) {
        try {
          viewer.onFrame?.({ data: cached, ack: Effect.void });
        } catch {
          // isolate viewer callback errors
        }
        return;
      }
      yield* entry.screencast.pushCrispStill();
    });

  const syncStreamingAndLifecycle = (entry: TargetEntry): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (!entry.liveTarget || !entry.screencast) return;
      const unpaused = activeUnpausedViewers(entry);

      if (unpaused.length > 0) {
        yield* thawEntryIfFrozen(entry);
        const config = computeScreencastConfig(entry);
        yield* entry.screencast.start(config);
        return;
      }

      yield* entry.screencast.stop();

      // Only durable targets freeze on inactive worktrees.
      if (
        entry.kind === 'durable' &&
        entry.sessionId !== null &&
        shouldFreezeTarget({
          worktreeId: entry.worktreeId,
          activeWorktreeId,
          activeUnpausedViewerCount: 0,
          devToolsAttachmentCount: entry.devToolsAttachmentCount,
          hasActiveDialog: entry.openDialog !== null,
          activeTransferCount: activeTransferCountOf(entry),
          status: entry.state.status,
        })
      ) {
        yield* entry.liveTarget.freeze();
        entry.state = { ...entry.state, status: 'frozen' };
        broadcastState(entry);
        yield* eventBus.publish({
          type: 'browser_session_changed',
          browserSessionId: entry.sessionId,
        });
      }
    });

  const cancelPendingResize = (entry: TargetEntry): Effect.Effect<void> =>
    Effect.gen(function* () {
      const pending = entry.pendingResizeFiber;
      entry.pendingResizeFiber = null;
      if (pending) {
        yield* Fiber.interrupt(pending);
      }
    });

  const cancelPendingPersist = (entry: TargetEntry): Effect.Effect<void> =>
    Effect.gen(function* () {
      const pendingFiber = entry.pendingPersistFiber;
      entry.pendingPersistFiber = null;
      entry.pendingPatch = null;
      if (pendingFiber) {
        yield* Fiber.interrupt(pendingFiber);
      }
    });

  const cancelIdleExpiry = (entry: TargetEntry): Effect.Effect<void> =>
    Effect.gen(function* () {
      const fiber = entry.idleExpiryFiber;
      entry.idleExpiryFiber = null;
      if (fiber) {
        yield* Fiber.interrupt(fiber);
      }
    });

  const flushPendingNavigation = (entry: TargetEntry): Effect.Effect<void> =>
    Effect.gen(function* () {
      const pendingFiber = entry.pendingPersistFiber;
      entry.pendingPersistFiber = null;
      if (pendingFiber) {
        yield* Fiber.interrupt(pendingFiber);
      }
      const patch = entry.pendingPatch;
      entry.pendingPatch = null;
      if (!patch || entry.kind !== 'durable' || entry.sessionId === null) return;
      const sessionId = entry.sessionId;
      yield* repository.updateNavigation(sessionId, patch).pipe(
        Effect.catch((error) =>
          Effect.logWarning('Failed to persist browser navigation').pipe(
            Effect.annotateLogs({
              browserSessionId: sessionId,
              operation: error.operation,
            }),
          ),
        ),
      );
      yield* eventBus.publish({
        type: 'browser_session_changed',
        browserSessionId: sessionId,
      });
    });

  const scheduleNavigationPersist = (
    entry: TargetEntry,
    patch: { readonly lastUrl?: string | null; readonly title?: string | null },
    flushNow: boolean,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (entry.kind !== 'durable' || entry.sessionId === null) return;
      entry.pendingPatch = {
        ...(entry.pendingPatch ?? {}),
        ...patch,
      };

      if (flushNow) {
        yield* flushPendingNavigation(entry);
        return;
      }

      const previous = entry.pendingPersistFiber;
      entry.pendingPersistFiber = null;
      if (previous) {
        yield* Fiber.interrupt(previous);
      }

      const fiber = yield* Effect.forkIn(
        Effect.sleep(NAVIGATION_PERSIST_DEBOUNCE).pipe(
          Effect.andThen(
            Effect.gen(function* () {
              entry.pendingPersistFiber = null;
              const toWrite = entry.pendingPatch;
              entry.pendingPatch = null;
              if (!toWrite || entry.kind !== 'durable' || entry.sessionId === null) return;
              const sessionId = entry.sessionId;
              yield* repository.updateNavigation(sessionId, toWrite).pipe(
                Effect.catch((error) =>
                  Effect.logWarning('Failed to persist debounced browser navigation').pipe(
                    Effect.annotateLogs({
                      browserSessionId: sessionId,
                      operation: error.operation,
                    }),
                  ),
                ),
              );
              yield* eventBus.publish({
                type: 'browser_session_changed',
                browserSessionId: sessionId,
              });
            }),
          ),
        ),
        serviceScope,
      );
      entry.pendingPersistFiber = fiber;
    });

  const forkTargetNavigation = (
    entry: TargetEntry,
    liveTarget: LiveBrowserTarget,
    url: string,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const prior = entry.activeNavigateFiber;
      entry.activeNavigateFiber = null;
      if (prior) {
        yield* Fiber.interrupt(prior);
      }
      const generation = entry.generation;
      const fiber = yield* Effect.forkIn(
        liveTarget.navigate(url).pipe(
          Effect.catch((error) =>
            Effect.gen(function* () {
              yield* Effect.logWarning('Browser navigation failed').pipe(
                Effect.annotateLogs({
                  browserSessionId: entry.sessionId,
                  targetId: targetIdOfEntry(entry),
                  url: safeUrlForLog(url),
                  reason: error.reason,
                }),
              );
              if (isEntryRegistered(entry) && entry.generation === generation) {
                entry.state = { ...entry.state, isLoading: false };
                broadcastState(entry);
              }
            }),
          ),
        ),
        serviceScope,
      );
      entry.activeNavigateFiber = fiber;
    });

  const clearPendingRawPopup = (entry: TargetEntry) => {
    entry.unsubscribeRawPopupDialog?.();
    entry.unsubscribeRawPopupDialog = null;
    entry.unsubscribeRawPopupNetwork?.();
    entry.unsubscribeRawPopupNetwork = null;
    entry.closeRawPopup = null;
    entry.rawPopupSession = null;
    entry.rawPopupErrorText = null;
  };

  const disposeEntryLocked = (
    entry: TargetEntry,
    closeCode: number,
    closeReason: string,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      entry.closingByUs = true;
      const closeRaw = entry.closeRawPopup;
      clearPendingRawPopup(entry);
      entry.pendingNavigateUrl = null;
      yield* cancelIdleExpiry(entry);
      yield* popupOrchestrator.cancelPopupCommitFallback(entry);
      if (entry.screencast) {
        yield* entry.screencast.stop();
        entry.screencast = null;
      }
      yield* cancelPendingResize(entry);
      if (entry.activeNavigateFiber) {
        yield* Fiber.interrupt(entry.activeNavigateFiber);
        entry.activeNavigateFiber = null;
      }
      yield* cancelPendingPersist(entry);
      clearLivePrompts(entry, true);
      downloadTracker.forgetEntryDownloads(entry);
      if (entry.liveTarget) {
        const target = entry.liveTarget;
        entry.liveTarget = null;
        yield* target.close();
      } else if (closeRaw) {
        closeRaw();
      }
      for (const viewer of entry.viewers.values()) {
        try {
          viewer.handle.onClose?.(closeCode, closeReason);
        } catch {
          // ignore
        }
      }
      entry.viewers.clear();
      entry.lastActiveViewerId = null;
    });

  const scheduleEphemeralIdleExpiry = (entry: TargetEntry): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (entry.kind !== 'ephemeral' || entry.ephemeralId === null) return;
      yield* cancelIdleExpiry(entry);
      const ephemId = entry.ephemeralId;
      const fiber = yield* Effect.sleep(EPHEMERAL_IDLE_EXPIRY).pipe(
        Effect.andThen(
          withEphemeralLock(
            ephemId,
            Effect.gen(function* () {
              const current = ephemeralTargets.get(ephemId);
              if (current !== entry) return;
              if (current.viewers.size > 0) return;
              current.idleExpiryFiber = null;
              ephemeralTargets.delete(ephemId);
              yield* disposeEntryLocked(current, 4404, 'ephemeral_expired');
            }),
          ),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            if (!ephemeralTargets.has(ephemId)) {
              ephemeralLocks.delete(ephemId);
            }
          }),
        ),
        Effect.forkIn(serviceScope),
      );
      entry.idleExpiryFiber = fiber;
    });

  const createEmptyEntry = (input: {
    readonly kind: 'durable' | 'ephemeral';
    readonly sessionId: number | null;
    readonly ephemeralId: string | null;
    readonly ephemeralOrigin: EphemeralOrigin | null;
    readonly worktreeId: number;
    readonly generation: number;
    readonly liveTarget: LiveBrowserTarget | null;
    readonly state: BrowserLiveState;
    readonly openedAsPopup?: boolean;
    readonly openerCdpTargetId?: string | null;
    readonly triggeringViewerId?: string | null;
  }): TargetEntry => ({
    kind: input.kind,
    sessionId: input.sessionId,
    ephemeralId: input.ephemeralId,
    ephemeralOrigin: input.ephemeralOrigin,
    worktreeId: input.worktreeId,
    generation: input.generation,
    navigationSeq: 0,
    liveTarget: input.liveTarget,
    screencast: null,
    state: input.state,
    viewers: new Map(),
    frameIds: new Set(input.liveTarget?.frameIds ?? []),
    lastTrustedPopupTriggerAtMs: 0,
    lastActiveViewerId: null,
    devToolsAttachmentCount: 0,
    openDialog: null,
    openSelectMenu: null,
    openFileChooser: null,
    downloads: new Map(),
    openedAsPopup: input.openedAsPopup === true,
    closingByUs: false,
    destroyedByPage: false,
    popupClosedPublished: false,
    openerCdpTargetId: input.openerCdpTargetId ?? null,
    triggeringViewerId: input.triggeringViewerId ?? null,
    popupReadyPublished: false,
    attachmentReceived: false,
    pendingCdpTargetId: null,
    pendingNavigateUrl: null,
    rawPopupErrorText: null,
    rawPopupSession: null,
    closeRawPopup: null,
    unsubscribeRawPopupDialog: null,
    unsubscribeRawPopupNetwork: null,
    popupCommitFallbackFiber: null,
    idleExpiryFiber: null,
    pendingPersistFiber: null,
    pendingPatch: null,
    pendingResizeFiber: null,
    viewportLock: Semaphore.makeUnsafe(1),
    activeNavigateFiber: null,
  });

  const recordTargetFailure = (
    sessionId: number,
    row: BrowserSessionRow,
    error: BrowserHostError,
    extraViewer?: BrowserViewerHandle,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const { statePatch, viewerError } = hostErrorToFailureProjection(error);
      let entry = durableTargets.get(sessionId);
      if (!entry) {
        entry = createEmptyEntry({
          kind: 'durable',
          sessionId,
          ephemeralId: null,
          ephemeralOrigin: null,
          worktreeId: row.worktreeId,
          generation: ++nextGeneration,
          liveTarget: null,
          state: { ...initialLiveState(row.lastUrl, row.title, null), ...statePatch },
        });
        durableTargets.set(sessionId, entry);
      } else {
        if (entry.screencast) {
          yield* entry.screencast.stop();
          entry.screencast = null;
        }
        yield* cancelPendingResize(entry);
        clearLivePrompts(entry, true);
        entry.liveTarget = null;
        entry.state = { ...entry.state, ...statePatch };
      }

      const toNotify = new Map<string, BrowserViewerHandle>();
      for (const [id, v] of entry.viewers) {
        toNotify.set(id, v.handle);
      }
      if (extraViewer) toNotify.set(extraViewer.id, extraViewer);
      entry.viewers.clear();
      entry.lastActiveViewerId = null;

      for (const viewer of toNotify.values()) {
        try {
          viewer.onState?.(entry.state);
          viewer.onError?.(viewerError);
          viewer.onClose?.(4410, viewerError.reason);
        } catch {
          // isolate viewer callback errors
        }
      }

      yield* eventBus.publish({
        type: 'browser_session_changed',
        browserSessionId: sessionId,
      });
    });

  // ADR 0011: one scope-owned queue + consumer fiber processes all target, popup, download,
  // and crash callbacks inside the runtime's Effect context.
  const eventQueue = yield* Queue.unbounded<ServiceInternalEvent>();

  const makeTargetCallback =
    (entry: TargetEntry, generation: number) =>
    (event: TargetEvent): void => {
      Queue.offerUnsafe(eventQueue, { kind: 'target_event', entry, generation, event });
    };

  const downloadTracker = createDownloadTracker<TargetEntry>({
    downloadsStore,
    findOwnerByFrameId: findAnyByFrameId,
    findOpenerByCdpTarget: findAnyByCdpTarget,
    disposeAttachmentPopup: (popupEntry, ephemId) =>
      Effect.forkIn(
        withEphemeralLock(
          ephemId,
          Effect.gen(function* () {
            if (ephemeralTargets.get(ephemId) !== popupEntry) return;
            ephemeralTargets.delete(ephemId);
            yield* disposeEntryLocked(popupEntry, 4404, 'attachment_popup_closed');
          }),
        ),
        serviceScope,
      ).pipe(Effect.asVoid),
    broadcastDownload,
    settlePopupLoading: (entry) =>
      Effect.gen(function* () {
        if (!entry.state.isLoading && entry.state.status === 'ready') return;
        entry.state = {
          ...entry.state,
          status: entry.liveTarget ? 'ready' : entry.state.status,
          isLoading: false,
        };
        broadcastState(entry);
        // If a slow attachment popup converted its initial navigation into a download before
        // committing any document, commit `about:blank` so Playwright binds the target and the
        // pane settles to `ready` instead of staying `idle`.
        if (!entry.liveTarget && entry.rawPopupSession) {
          void entry.rawPopupSession.send('Page.navigate', { url: 'about:blank' }).catch(() => {});
        }
        if (entry.kind === 'durable' && entry.sessionId !== null) {
          yield* eventBus.publish({
            type: 'browser_session_changed',
            browserSessionId: entry.sessionId,
          });
        }
      }),
  });

  const applyPendingResponsiveResize = (entry: TargetEntry): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (entry.state.viewport.presetId !== 'responsive' || !entry.liveTarget) return;
      const desired = responsiveSizeFor(entry);
      if (
        desired.width === entry.state.viewport.width &&
        desired.height === entry.state.viewport.height
      ) {
        return;
      }
      const nextViewport = {
        ...entry.state.viewport,
        width: desired.width,
        height: desired.height,
      };
      const target = entry.liveTarget;
      const generation = entry.generation;
      entry.state = { ...entry.state, viewport: nextViewport };
      broadcastState(entry);
      yield* Effect.forkIn(
        entry.viewportLock.withPermits(1)(
          Effect.gen(function* () {
            if (
              !isEntryRegistered(entry) ||
              entry.generation !== generation ||
              entry.liveTarget !== target ||
              entry.state.viewport.presetId !== 'responsive'
            ) {
              return;
            }
            yield* target.setViewport(nextViewport);
            if (entry.screencast && activeUnpausedViewers(entry).length > 0) {
              yield* entry.screencast.start(computeScreencastConfig(entry), { restart: true });
            }
          }),
        ),
        serviceScope,
      );
    });

  const popupOrchestrator = createPopupOrchestrator<TargetEntry>({
    serviceScope,
    driver,
    popupPubSub,
    ephemeralTargets,
    durableTargets,
    nextGeneration: () => ++nextGeneration,
    isEntryRegistered,
    withEntryLock,
    findAnyByCdpTarget,
    createPendingPopupEntry: (input) => {
      const entry = createEmptyEntry({
        kind: 'ephemeral',
        sessionId: null,
        ephemeralId: input.ephemId,
        ephemeralOrigin: 'pending_popup',
        worktreeId: input.worktreeId,
        generation: input.generation,
        liveTarget: null,
        state: {
          ...initialLiveState(input.url, null, null),
          isLoading: input.isLoading,
          viewport: input.viewport,
        },
        openedAsPopup: true,
        openerCdpTargetId: input.openerCdpTargetId,
        triggeringViewerId: input.triggeringViewerId,
      });
      entry.pendingCdpTargetId = input.pendingCdpTargetId;
      entry.rawPopupSession = input.rawPopupSession;
      entry.closeRawPopup = input.closeRawPopup;
      return entry;
    },
    scheduleEphemeralIdleExpiry,
    disposeEntryLocked,
    makeTargetCallback,
    makeScreencastController,
    broadcastState,
    syncStreamingAndLifecycle,
    forkTargetNavigation,
    applyPendingResponsiveResize,
    publishSessionChanged: (browserSessionId) =>
      eventBus.publish({ type: 'browser_session_changed', browserSessionId }),
    clearPendingRawPopup,
    recordPopupAdoptFailure: (entry, error) =>
      Effect.gen(function* () {
        const closeRaw = entry.closeRawPopup;
        // Clear `pendingCdpTargetId` BEFORE closing the raw page so Chromium's resulting
        // `target_destroyed` event cannot match this entry or delete its surface.
        entry.pendingCdpTargetId = null;
        clearPendingRawPopup(entry);
        entry.pendingNavigateUrl = null;
        closeRaw?.();
        if (entry.sessionId === null) return;
        const row = yield* repository
          .findById(entry.sessionId)
          .pipe(Effect.catch(() => Effect.succeed(null)));
        if (!row) {
          durableTargets.delete(entry.sessionId);
          return;
        }
        yield* recordTargetFailure(entry.sessionId, row, error);
      }),
    enqueueRawPopupDialog: (entry, generation, dialog) => {
      Queue.offerUnsafe(eventQueue, {
        kind: 'target_event',
        entry,
        generation,
        event: { kind: 'dialog', dialog },
      });
    },
  });

  const handleInternalEvent = (message: ServiceInternalEvent): Effect.Effect<void> => {
    if (message.kind === 'popup_attached') {
      return popupOrchestrator.handlePopupAttached(message.popup);
    }

    if (message.kind === 'download_event') {
      return downloadTracker.handleDownloadEvent(message.event);
    }

    if (message.kind === 'downloads_expired') {
      return downloadTracker.handleDownloadsExpired(message.downloadIds);
    }

    if (message.kind === 'target_destroyed') {
      return Effect.gen(function* () {
        const entry = findAnyByCdpTarget(message.cdpTargetId);
        if (!entry || entry.closingByUs) return;
        entry.destroyedByPage = true;

        if (entry.kind === 'ephemeral' && entry.ephemeralId !== null) {
          const ephemId = entry.ephemeralId;
          yield* withEphemeralLock(
            ephemId,
            Effect.gen(function* () {
              if (ephemeralTargets.get(ephemId) !== entry) return;
              ephemeralTargets.delete(ephemId);
              entry.liveTarget = null;
              yield* disposeEntryLocked(entry, 4404, 'target_closed');
            }),
          ).pipe(Effect.forkIn(serviceScope));
          return;
        }

        if (entry.kind === 'durable' && entry.sessionId !== null && entry.openedAsPopup) {
          const sessionId = entry.sessionId;
          if (entry.popupClosedPublished) return;
          entry.popupClosedPublished = true;
          clearPendingRawPopup(entry);
          entry.liveTarget = null;
          clearLivePrompts(entry, true);
          yield* PubSub.publish(popupPubSub, {
            kind: 'popup_closed',
            browserSessionId: sessionId,
          });
        }
      });
    }

    if (message.kind === 'worktree_activation_change') {
      return Effect.gen(function* () {
        activeWorktreeId = message.nextWorktreeId;
        const sessionIds = [...durableTargets.keys()];
        for (const sessionId of sessionIds) {
          yield* withDurableLock(
            sessionId,
            Effect.gen(function* () {
              const entry = durableTargets.get(sessionId);
              if (!entry || !entry.liveTarget) return;
              yield* syncStreamingAndLifecycle(entry);
            }),
          ).pipe(Effect.forkIn(serviceScope));
        }
      });
    }

    if (message.kind === 'chromium_crashed') {
      return Effect.gen(function* () {
        // Ephemeral targets die cleanly on crash.
        for (const [ephemId, ephem] of [...ephemeralTargets.entries()]) {
          ephemeralTargets.delete(ephemId);
          ephem.liveTarget = null;
          yield* disposeEntryLocked(ephem, 4410, 'chromium_crashed');
        }

        const entries = [...durableTargets.values()];
        for (const entry of entries) {
          if (
            entry.liveTarget === null &&
            entry.rawPopupSession === null &&
            entry.state.status === 'crashed'
          ) {
            continue;
          }
          clearPendingRawPopup(entry);
          entry.pendingNavigateUrl = null;
          if (entry.screencast) {
            yield* entry.screencast.stop();
            entry.screencast = null;
          }
          yield* cancelPendingResize(entry);
          clearLivePrompts(entry, true);
          entry.liveTarget = null;
          if (entry.activeNavigateFiber) {
            const navFiber = entry.activeNavigateFiber;
            entry.activeNavigateFiber = null;
            yield* Fiber.interrupt(navFiber);
          }
          entry.state = {
            ...entry.state,
            status: 'crashed',
            isLoading: false,
            devToolsTargetId: null,
            debuggerPaused: false,
            failureReason: 'chromium_crashed',
            failureDiagnostic: 'Chromium exited unexpectedly.',
            missingLibraries: [],
          };
          for (const viewer of [...entry.viewers.values()]) {
            try {
              viewer.handle.onState?.(entry.state);
              viewer.handle.onError?.({
                code: 'chromium_crashed',
                reason: 'chromium_crashed',
                missingLibraries: [],
                diagnostic: entry.state.failureDiagnostic,
              });
              viewer.handle.onClose?.(4410, 'chromium_crashed');
            } catch {
              // isolate viewer callback errors
            }
          }
          entry.viewers.clear();
          entry.lastActiveViewerId = null;
          if (entry.sessionId !== null) {
            yield* eventBus.publish({
              type: 'browser_session_changed',
              browserSessionId: entry.sessionId,
            });
          }
        }
      });
    }

    return Effect.gen(function* () {
      const { entry, generation, event } = message;
      if (!isEntryRegistered(entry) || entry.generation !== generation) return;

      if (event.kind === 'screencast_frame') {
        if (entry.screencast) {
          yield* entry.screencast.onScreencastFrame(event.data, event.sessionId);
        } else if (entry.liveTarget) {
          yield* entry.liveTarget.ackScreencastFrame(event.sessionId);
        }
        return;
      }

      if (event.kind === 'clipboard') {
        const preferred =
          entry.lastActiveViewerId !== null
            ? entry.viewers.get(entry.lastActiveViewerId)
            : undefined;
        const recipient =
          preferred && !preferred.paused ? preferred : activeUnpausedViewers(entry)[0];
        if (recipient) {
          try {
            recipient.handle.onClipboard?.(event.text);
          } catch {
            // isolate viewer callback errors
          }
        }
        return;
      }

      if (event.kind === 'debugger') {
        const paused = event.paused && entry.devToolsAttachmentCount > 0;
        if (entry.state.debuggerPaused !== paused) {
          entry.state = { ...entry.state, debuggerPaused: paused };
          broadcastState(entry);
        }
        return;
      }

      if (event.kind === 'window_open') {
        const cdpId = entry.liveTarget?.cdpTargetId;
        if (cdpId) {
          yield* popupOrchestrator.recordOpenerSignal({
            openerCdpTargetId: cdpId,
            kind: 'window_open',
            url: event.url,
            userGesture: event.userGesture,
            createdAtMs: Date.now(),
          });
        }
        return;
      }

      if (event.kind === 'frame_attached') {
        entry.frameIds.add(event.frameId);
        return;
      }

      if (event.kind === 'frame_detached') {
        entry.frameIds.delete(event.frameId);
        return;
      }

      if (event.kind === 'frame_requested_navigation') {
        const cdpId = entry.liveTarget?.cdpTargetId;
        if (cdpId && (event.disposition === 'newTab' || event.disposition === 'newWindow')) {
          const hasTrustedTrigger =
            Date.now() - entry.lastTrustedPopupTriggerAtMs <= TRUSTED_POPUP_TRIGGER_TTL_MS;
          if (hasTrustedTrigger) {
            entry.lastTrustedPopupTriggerAtMs = 0;
          }
          yield* popupOrchestrator.recordOpenerSignal({
            openerCdpTargetId: cdpId,
            kind: 'frame_requested_navigation',
            url: event.url,
            userGesture: hasTrustedTrigger,
            createdAtMs: Date.now(),
          });
        }
        return;
      }

      if (event.kind === 'dialog') {
        entry.openDialog = event.dialog;
        broadcastDialog(entry, event.dialog);
        // If a pending popup calls alert() while loading, publish its surface immediately so
        // the viewer can answer the dialog instead of stalling the popup and its opener.
        yield* popupOrchestrator.publishPopupReadyIfNeeded(entry);
        return;
      }

      if (event.kind === 'dialog_closed') {
        if (entry.openDialog?.dialogId === event.dialogId) {
          entry.openDialog = null;
          broadcastDialogClosed(entry, event.dialogId);
          yield* withEntryLock(entry, syncStreamingAndLifecycle(entry)).pipe(
            Effect.forkIn(serviceScope),
          );
        }
        return;
      }

      if (event.kind === 'select_menu') {
        entry.openSelectMenu = event.menu;
        broadcastSelectMenu(entry, event.menu);
        return;
      }

      if (event.kind === 'select_menu_closed') {
        if (entry.openSelectMenu?.selectId === event.selectId) {
          entry.openSelectMenu = null;
          broadcastSelectMenuClosed(entry, event.selectId);
        }
        return;
      }

      if (event.kind === 'file_chooser') {
        entry.openFileChooser = event.chooser;
        broadcastFileChooser(entry, event.chooser);
        return;
      }

      if (event.kind === 'file_chooser_closed') {
        if (entry.openFileChooser?.chooserId === event.chooserId) {
          entry.openFileChooser = null;
          broadcastFileChooserClosed(entry, event.chooserId);
        }
        return;
      }

      // Ignore navigation events from an earlier navigation.
      if (event.navigationSeq < entry.navigationSeq) return;

      switch (event.kind) {
        case 'committed': {
          const persistedUrl = isPersistableBrowserUrl(event.url) ? event.url : null;
          const nextUrl = persistedUrl ?? entry.state.url;
          const urlChanged = persistedUrl !== null && persistedUrl !== entry.state.url;
          const titleChanged = entry.state.title !== null;

          entry.state = {
            ...entry.state,
            url: nextUrl,
            title: null,
            navigationError: null,
          };
          broadcastState(entry);

          if (urlChanged || titleChanged) {
            const patch: { lastUrl?: string | null; title?: string | null } = {};
            if (urlChanged) patch.lastUrl = persistedUrl;
            if (titleChanged) patch.title = null;
            yield* scheduleNavigationPersist(entry, patch, false);
          }

          yield* popupOrchestrator.publishPopupReadyIfNeeded(entry);
          return;
        }
        case 'history': {
          if (
            entry.state.canGoBack !== event.canGoBack ||
            entry.state.canGoForward !== event.canGoForward
          ) {
            entry.state = {
              ...entry.state,
              canGoBack: event.canGoBack,
              canGoForward: event.canGoForward,
            };
            broadcastState(entry);
          }
          return;
        }
        case 'loading': {
          if (entry.state.isLoading !== event.isLoading) {
            entry.state = { ...entry.state, isLoading: event.isLoading };
            broadcastState(entry);
          }
          if (event.flushNow && entry.pendingPatch !== null) {
            yield* flushPendingNavigation(entry);
          }
          return;
        }
        case 'title': {
          if (event.title !== entry.state.title) {
            entry.state = { ...entry.state, title: event.title };
            broadcastState(entry);
            yield* scheduleNavigationPersist(entry, { title: event.title }, false);
          }
          return;
        }
        case 'navigation_failed': {
          entry.state = {
            ...entry.state,
            isLoading: false,
            navigationError: { url: event.url, errorText: event.errorText },
          };
          broadcastState(entry);
          yield* Effect.logWarning('Browser page load failed').pipe(
            Effect.annotateLogs({
              browserSessionId: entry.sessionId,
              targetId: targetIdOfEntry(entry),
              url: safeUrlForLog(event.url),
              errorText: event.errorText,
            }),
          );
          yield* popupOrchestrator.publishPopupReadyIfNeeded(entry);
          return;
        }
      }
    });
  };

  // Subscribe to worktree activation synchronously during layer construction.
  const activationStream = yield* eventBus.subscribe(['worktree_activation_change']);
  yield* Stream.runForEach(activationStream, (event) =>
    Effect.sync(() => {
      Queue.offerUnsafe(eventQueue, {
        kind: 'worktree_activation_change',
        nextWorktreeId: event.nextWorktreeId,
      });
    }),
  ).pipe(Effect.forkIn(serviceScope));

  yield* Effect.forever(Queue.take(eventQueue).pipe(Effect.flatMap(handleInternalEvent))).pipe(
    Effect.forkIn(serviceScope),
  );

  const unsubscribeCrash = driver.onCrash(() => {
    Queue.offerUnsafe(eventQueue, { kind: 'chromium_crashed' });
  });
  const unsubscribePopup = driver.onPopupAttached((popup) => {
    Queue.offerUnsafe(eventQueue, { kind: 'popup_attached', popup });
  });
  const unsubscribeDestroyed = driver.onTargetDestroyed((cdpTargetId) => {
    Queue.offerUnsafe(eventQueue, { kind: 'target_destroyed', cdpTargetId });
  });
  const unsubscribeDownload = driver.onDownloadEvent((event) => {
    Queue.offerUnsafe(eventQueue, { kind: 'download_event', event });
  });
  const unsubscribeExpired = downloadsStore.onExpired((downloadIds) => {
    Queue.offerUnsafe(eventQueue, { kind: 'downloads_expired', downloadIds });
  });

  yield* Scope.addFinalizer(
    serviceScope,
    Effect.gen(function* () {
      unsubscribeCrash();
      unsubscribePopup();
      unsubscribeDestroyed();
      unsubscribeDownload();
      unsubscribeExpired();
      const allEntries = [...ephemeralTargets.values(), ...durableTargets.values()];
      ephemeralTargets.clear();
      durableTargets.clear();
      yield* Effect.all(
        allEntries.map((entry) =>
          Effect.gen(function* () {
            yield* flushPendingNavigation(entry);
            yield* disposeEntryLocked(entry, 1012, 'runtime_shutdown');
          }),
        ),
        { concurrency: 'unbounded' },
      );
    }),
  );

  const makeAttachmentForEntry = (
    initialEntry: TargetEntry,
    viewerId: string,
  ): BrowserViewerAttachment => {
    const resolveEntry = (): TargetEntry | null => {
      if (initialEntry.kind === 'durable' && initialEntry.sessionId !== null) {
        return durableTargets.get(initialEntry.sessionId) ?? null;
      }
      if (initialEntry.kind === 'ephemeral' && initialEntry.ephemeralId !== null) {
        return ephemeralTargets.get(initialEntry.ephemeralId) ?? null;
      }
      return null;
    };

    const withCurrentLock = <A, E, R>(
      effect: (entry: TargetEntry) => Effect.Effect<A, E, R>,
      fallback: A,
    ): Effect.Effect<A, E, R> =>
      Effect.suspend(() => {
        const current = resolveEntry();
        if (!current) return Effect.succeed(fallback);
        return withEntryLock(
          current,
          Effect.suspend(() => {
            const latest = resolveEntry();
            if (!latest) return Effect.succeed(fallback);
            return effect(latest);
          }),
        );
      });

    const adoptFallbackViewerViewport = (entry: TargetEntry): Effect.Effect<void> => {
      const next = selectResponsiveViewer(entry);
      if (!next || next.lastCssWidth === null || next.lastCssHeight === null) {
        return Effect.void;
      }
      entry.lastActiveViewerId = next.handle.id;
      if (!entry.liveTarget || entry.state.viewport.presetId !== 'responsive') {
        return Effect.void;
      }
      return scheduleResponsiveResize(entry, next.lastCssWidth, next.lastCssHeight);
    };

    const detach = withCurrentLock(
      (entry) =>
        Effect.gen(function* () {
          entry.viewers.delete(viewerId);
          const wasActiveViewer = entry.lastActiveViewerId === viewerId;
          if (wasActiveViewer) {
            entry.lastActiveViewerId = null;
          }
          yield* syncStreamingAndLifecycle(entry);
          if (wasActiveViewer) {
            yield* adoptFallbackViewerViewport(entry);
          }
          if (entry.kind === 'ephemeral' && entry.viewers.size === 0) {
            yield* scheduleEphemeralIdleExpiry(entry);
          }
        }),
      undefined,
    );

    const scheduleResponsiveResize = (
      entry: TargetEntry,
      width: number,
      height: number,
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (entry.state.viewport.presetId !== 'responsive') {
          return;
        }
        const clamped = clampViewportDimensions(width, height);
        // Always cancel any pending debounce and defer the equal-size check until inside
        // `viewportLock`: an in-flight `setViewport` publishes `entry.state.viewport` before
        // releasing that lock, so comparing outside it could trust a stale size.
        yield* cancelPendingResize(entry);
        const generation = entry.generation;
        const fiber = yield* Effect.sleep(Duration.millis(RESIZE_DEBOUNCE_MS)).pipe(
          Effect.andThen(
            entry.viewportLock.withPermits(1)(
              Effect.gen(function* () {
                if (
                  !isEntryRegistered(entry) ||
                  entry.generation !== generation ||
                  !entry.liveTarget
                ) {
                  return;
                }
                entry.pendingResizeFiber = null;
                if (entry.state.viewport.presetId !== 'responsive') return;
                if (
                  entry.state.viewport.width === clamped.width &&
                  entry.state.viewport.height === clamped.height
                ) {
                  return;
                }
                const targetToResize = entry.liveTarget;
                const nextViewport = {
                  ...entry.state.viewport,
                  width: clamped.width,
                  height: clamped.height,
                };
                yield* targetToResize.setViewport(nextViewport);

                yield* withEntryLock(
                  entry,
                  Effect.gen(function* () {
                    if (
                      !isEntryRegistered(entry) ||
                      entry.generation !== generation ||
                      entry.liveTarget !== targetToResize
                    ) {
                      return;
                    }
                    if (entry.state.viewport.presetId !== 'responsive') return;
                    entry.state = { ...entry.state, viewport: nextViewport };
                    broadcastState(entry);
                    if (entry.screencast && activeUnpausedViewers(entry).length > 0) {
                      yield* entry.screencast.start(computeScreencastConfig(entry));
                    }
                  }),
                );
              }),
            ),
          ),
          Effect.forkIn(serviceScope),
        );
        entry.pendingResizeFiber = fiber;
      });

    const setPaused = (paused: boolean) =>
      withCurrentLock(
        (entry) =>
          Effect.gen(function* () {
            const viewerEntry = entry.viewers.get(viewerId);
            if (!viewerEntry || viewerEntry.paused === paused) return;
            const wasActive = entry.screencast?.isActive === true;
            viewerEntry.paused = paused;
            yield* syncStreamingAndLifecycle(entry);
            if (paused && entry.lastActiveViewerId === viewerId) {
              // Hand ownership to another unpaused viewer with a known size; if none exists,
              // keep current ownership so resuming a sole viewer still restores its size.
              yield* adoptFallbackViewerViewport(entry);
            }
            if (!paused && wasActive) {
              yield* pushInitialFrameToViewer(entry, viewerEntry.handle);
            }
            if (
              !paused &&
              entry.liveTarget &&
              entry.state.viewport.presetId === 'responsive' &&
              viewerEntry.lastCssWidth !== null &&
              viewerEntry.lastCssHeight !== null &&
              (entry.lastActiveViewerId === null ||
                entry.lastActiveViewerId === viewerId ||
                activeUnpausedViewers(entry).length === 1)
            ) {
              entry.lastActiveViewerId = viewerId;
              yield* scheduleResponsiveResize(
                entry,
                viewerEntry.lastCssWidth,
                viewerEntry.lastCssHeight,
              );
            }
          }),
        undefined,
      );

    const setFrameCap = (maxWidth: number, maxHeight: number) =>
      withCurrentLock(
        (entry) =>
          Effect.gen(function* () {
            const viewerEntry = entry.viewers.get(viewerId);
            if (!viewerEntry) return;
            viewerEntry.maxWidth = Math.max(1, Math.round(maxWidth));
            viewerEntry.maxHeight = Math.max(1, Math.round(maxHeight));
            if (entry.liveTarget && entry.screencast && activeUnpausedViewers(entry).length > 0) {
              yield* entry.screencast.start(computeScreencastConfig(entry));
            }
          }),
        undefined,
      );

    const applyActiveViewerSize = (entry: TargetEntry, viewerEntry: ViewerEntry) => {
      entry.lastActiveViewerId = viewerId;
      if (
        entry.state.viewport.presetId === 'responsive' &&
        viewerEntry.lastCssWidth !== null &&
        viewerEntry.lastCssHeight !== null &&
        (entry.state.viewport.width !== viewerEntry.lastCssWidth ||
          entry.state.viewport.height !== viewerEntry.lastCssHeight)
      ) {
        return scheduleResponsiveResize(entry, viewerEntry.lastCssWidth, viewerEntry.lastCssHeight);
      }
      return Effect.void;
    };

    const handleInput = (message: BrowserStreamClientMessage): Effect.Effect<void> =>
      Effect.gen(function* () {
        const entry = resolveEntry();
        if (!entry) return;
        const viewerEntry = entry.viewers.get(viewerId);
        if (!viewerEntry) return;

        // Allow answering an early popup dialog even while Playwright is still waiting on it.
        if (
          message.type === 'dialogReply' &&
          !entry.liveTarget &&
          entry.rawPopupSession &&
          entry.openDialog?.dialogId === message.dialogId
        ) {
          const session = entry.rawPopupSession;
          const dialogId = message.dialogId;
          entry.openDialog = null;
          yield* Effect.tryPromise({
            try: () =>
              session.send('Page.handleJavaScriptDialog', {
                accept: message.accept,
                ...(message.promptText !== null ? { promptText: message.promptText } : {}),
              }),
            catch: () => undefined,
          }).pipe(Effect.ignore);
          broadcastDialogClosed(entry, dialogId);
          return;
        }

        if (message.type === 'resize') {
          const clamped = clampViewportDimensions(message.width, message.height);
          viewerEntry.lastCssWidth = clamped.width;
          viewerEntry.lastCssHeight = clamped.height;
          if (viewerEntry.paused) return;
          entry.lastActiveViewerId = viewerId;
          if (entry.liveTarget) {
            yield* scheduleResponsiveResize(entry, clamped.width, clamped.height);
          }
          return;
        }

        if (!entry.liveTarget) return;

        if (viewerEntry.paused) return;

        if (entry.state.status === 'frozen') {
          yield* withEntryLock(entry, thawEntryIfFrozen(entry));
        }

        const liveTarget = entry.liveTarget;
        if (!liveTarget) return;

        switch (message.type) {
          case 'mouse':
            if (isTrustedPopupInput(message)) {
              entry.lastTrustedPopupTriggerAtMs = Date.now();
            }
            yield* applyActiveViewerSize(entry, viewerEntry);
            yield* liveTarget.dispatchMouse(message);
            return;
          case 'wheel':
            yield* applyActiveViewerSize(entry, viewerEntry);
            yield* liveTarget.dispatchWheel(message);
            return;
          case 'key':
            if (isTrustedPopupInput(message)) {
              entry.lastTrustedPopupTriggerAtMs = Date.now();
            }
            yield* applyActiveViewerSize(entry, viewerEntry);
            yield* liveTarget.dispatchKey(message);
            return;
          case 'insertText':
            yield* applyActiveViewerSize(entry, viewerEntry);
            yield* liveTarget.insertText(message.text);
            return;
          case 'dialogReply':
            yield* liveTarget.replyDialog(message.dialogId, message.accept, message.promptText);
            return;
          case 'selectReply':
            yield* liveTarget.replySelect(message.selectId, message.index);
            return;
          case 'fileChooserCancel':
            yield* liveTarget.cancelFileChooser(message.chooserId);
            return;
          case 'ack':
          case 'pause':
          case 'resume':
          case 'frameCap':
            return;
        }
      });

    return { detach, setPaused, setFrameCap, handleInput };
  };

  const attachViewer: BrowserServiceShape['attachViewer'] = Effect.fn(
    'BrowserService.attachViewer',
  )(function* (targetId, viewer) {
    const viewerEntry = toViewerEntry(viewer);

    // Ephemeral attach path.
    const ephemId = parseEphemeralTargetId(targetId);
    if (ephemId !== null) {
      return yield* withEphemeralLock(
        ephemId,
        Effect.gen(function* () {
          const entry = ephemeralTargets.get(ephemId);
          if (!entry || !entry.liveTarget) {
            return yield* new BrowserRejected({
              reason: 'target_not_found',
              message: `Ephemeral browser target ${targetId} was not found.`,
              targetId,
            });
          }
          yield* cancelIdleExpiry(entry);
          const wasActive = entry.screencast?.isActive === true;
          entry.viewers.set(viewer.id, viewerEntry);
          if (!viewerEntry.paused) {
            entry.lastActiveViewerId = viewer.id;
          }
          try {
            viewer.onState?.(entry.state);
          } catch {
            // ignore
          }
          replayOpenPromptsToViewer(entry, viewer);
          yield* syncStreamingAndLifecycle(entry);
          if (!viewerEntry.paused && wasActive) {
            yield* pushInitialFrameToViewer(entry, viewer);
          }
          return makeAttachmentForEntry(entry, viewer.id);
        }),
      );
    }

    const sessionId = parseDurableTargetId(targetId);
    if (sessionId === null) {
      return yield* new BrowserRejected({
        reason: 'target_not_found',
        message: `Unknown browser target ${targetId}.`,
        targetId,
      });
    }

    // Fast path check before starting Chromium: if already live or adopting a popup, skip `ensureReady`.
    const existingBeforeLock = durableTargets.get(sessionId);
    if (!existingBeforeLock?.liveTarget && !existingBeforeLock?.rawPopupSession) {
      const readyResult = yield* driver.ensureReady.pipe(Effect.result);
      if (readyResult._tag === 'Failure') {
        const failure = readyResult.failure;
        const row = yield* repository.findById(sessionId);
        if (!row) {
          return yield* new BrowserRejected({
            reason: 'target_not_found',
            message: `Browser session ${sessionId} was not found.`,
            targetId,
          });
        }
        yield* withDurableLock(sessionId, recordTargetFailure(sessionId, row, failure, viewer));
        return yield* failure;
      }
    }

    return yield* withDurableLock(
      sessionId,
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const existing = durableTargets.get(sessionId);
          if (existing && (existing.liveTarget || existing.rawPopupSession)) {
            const wasActive = existing.screencast?.isActive === true;
            existing.viewers.set(viewer.id, viewerEntry);
            try {
              viewer.onState?.(existing.state);
            } catch {
              // ignore
            }
            replayOpenPromptsToViewer(existing, viewer);
            yield* syncStreamingAndLifecycle(existing);
            if (!viewerEntry.paused && wasActive) {
              yield* pushInitialFrameToViewer(existing, viewer);
            }
            return makeAttachmentForEntry(existing, viewer.id);
          }

          const row = yield* restore(repository.findById(sessionId));
          if (!row) {
            return yield* new BrowserRejected({
              reason: 'target_not_found',
              message: `Browser session ${sessionId} was not found.`,
              targetId,
            });
          }

          const generation = ++nextGeneration;
          const entry = createEmptyEntry({
            kind: 'durable',
            sessionId,
            ephemeralId: null,
            ephemeralOrigin: null,
            worktreeId: row.worktreeId,
            generation,
            liveTarget: null,
            state: initialLiveState(row.lastUrl, row.title, null),
          });
          let acquiredTarget: LiveBrowserTarget | null = null;
          let published = false;
          return yield* Effect.gen(function* () {
            const targetResult = yield* restore(
              driver.createTarget({ onEvent: makeTargetCallback(entry, generation) }).pipe(
                Effect.tap((t) =>
                  Effect.sync(() => {
                    acquiredTarget = t;
                  }),
                ),
              ),
            ).pipe(Effect.result);
            if (targetResult._tag === 'Failure') {
              yield* recordTargetFailure(sessionId, row, targetResult.failure, viewer);
              return yield* targetResult.failure;
            }
            const liveTarget = targetResult.success;

            const stillPresent = yield* restore(repository.findById(sessionId));
            if (!stillPresent) {
              return yield* new BrowserRejected({
                reason: 'target_not_found',
                message: `Browser session ${sessionId} was deleted during launch.`,
                targetId,
              });
            }

            entry.liveTarget = liveTarget;
            entry.state = initialLiveState(
              stillPresent.lastUrl,
              stillPresent.title,
              liveTarget.cdpTargetId,
            );
            entry.viewers.set(viewer.id, viewerEntry);
            entry.lastActiveViewerId = viewerEntry.paused ? null : viewer.id;
            entry.screencast = makeScreencastController(entry, liveTarget);
            durableTargets.set(sessionId, entry);
            published = true;

            try {
              viewer.onState?.(entry.state);
            } catch {
              // ignore
            }
            replayOpenPromptsToViewer(entry, viewer);
            yield* syncStreamingAndLifecycle(entry);

            yield* eventBus.publish({
              type: 'browser_session_changed',
              browserSessionId: sessionId,
            });

            if (stillPresent.lastUrl && entry.liveTarget) {
              yield* forkTargetNavigation(entry, entry.liveTarget, stillPresent.lastUrl);
            }

            return makeAttachmentForEntry(entry, viewer.id);
          }).pipe(
            Effect.ensuring(
              Effect.suspend(() =>
                !published && acquiredTarget !== null ? acquiredTarget.close() : Effect.void,
              ),
            ),
          );
        }),
      ),
    );
  });

  const createEphemeral: BrowserServiceShape['createEphemeral'] = Effect.fn(
    'BrowserService.createEphemeral',
  )(function* (input) {
    const canonicalUrl = yield* canonicalizeUserBrowserUrl(input.url);
    yield* driver.ensureReady;

    const ephemId = randomUUID();
    const origin: EphemeralOrigin = input.origin ?? 'sidebar_preview';
    const generation = ++nextGeneration;
    const entry = createEmptyEntry({
      kind: 'ephemeral',
      sessionId: null,
      ephemeralId: ephemId,
      ephemeralOrigin: origin,
      worktreeId: input.worktreeId,
      generation,
      liveTarget: null,
      state: initialLiveState(canonicalUrl, null, null),
    });

    // One step: a request dropped in between would leave a window nothing tracks.
    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const liveTarget = yield* driver.createTarget({
          onEvent: makeTargetCallback(entry, generation),
        });
        entry.liveTarget = liveTarget;
        entry.state = initialLiveState(canonicalUrl, null, liveTarget.cdpTargetId);
        entry.screencast = makeScreencastController(entry, liveTarget);
        ephemeralTargets.set(ephemId, entry);

        // Start the 10 s idle-expiry fiber immediately at creation (program design §4.7).
        yield* scheduleEphemeralIdleExpiry(entry);
        yield* forkTargetNavigation(entry, liveTarget, canonicalUrl);
      }),
    );

    return {
      targetId: ephemeralTargetId(ephemId),
      url: canonicalUrl,
      title: null,
    };
  });

  const createArtifactPreview: BrowserServiceShape['createArtifactPreview'] = Effect.fn(
    'BrowserService.createArtifactPreview',
  )(function* (input) {
    const url = yield* artifactBrowserUrl(input.artifact, { fragment: input.fragment });
    return yield* createEphemeral({ worktreeId: input.worktreeId, url, origin: 'sidebar_preview' });
  });

  const findSidebarPreview: BrowserServiceShape['findSidebarPreview'] = Effect.fn(
    'BrowserService.findSidebarPreview',
  )(function* (targetId, worktreeId) {
    const ephemId = parseEphemeralTargetId(targetId);
    const entry = ephemId === null ? null : (ephemeralTargets.get(ephemId) ?? null);
    if (
      ephemId === null ||
      (entry !== null &&
        (entry.ephemeralOrigin !== 'sidebar_preview' || entry.worktreeId !== worktreeId))
    ) {
      return yield* new BrowserRejected({
        reason: 'target_not_found',
        message: `Browser target ${targetId} is not a sidebar page of worktree ${worktreeId}.`,
        targetId,
      });
    }
    if (!entry?.liveTarget) return null;
    const { url, title } = entry.state;
    return { url: isPersistableBrowserUrl(url) ? url : null, title };
  });

  const closeEphemeral: BrowserServiceShape['closeEphemeral'] = Effect.fn(
    'BrowserService.closeEphemeral',
  )(function* (targetId) {
    const ephemId = parseEphemeralTargetId(targetId);
    if (ephemId === null) {
      return yield* new BrowserRejected({
        reason: 'target_not_found',
        message: `Unknown ephemeral browser target ${targetId}.`,
        targetId,
      });
    }
    const closed = yield* withEphemeralLock(
      ephemId,
      Effect.gen(function* () {
        const entry = ephemeralTargets.get(ephemId);
        if (!entry) return false;
        ephemeralTargets.delete(ephemId);
        yield* disposeEntryLocked(entry, 4404, 'target_closed');
        return true;
      }),
    );
    ephemeralLocks.delete(ephemId);
    return { closed };
  });

  const rebindEphemeralToDurable: BrowserServiceShape['rebindEphemeralToDurable'] = Effect.fn(
    'BrowserService.rebindEphemeralToDurable',
  )(function* (targetId, row) {
    const ephemId = parseEphemeralTargetId(targetId);
    if (ephemId === null) return { rebound: false };

    // Strict lock ordering: ephemeral-target -> durable-target (program design §3.7).
    const rebound = yield* withEphemeralLock(
      ephemId,
      withDurableLock(
        row.id,
        Effect.gen(function* () {
          const entry = ephemeralTargets.get(ephemId);
          if (!entry || (!entry.liveTarget && !entry.rawPopupSession)) return false;
          yield* cancelIdleExpiry(entry);
          yield* popupOrchestrator.cancelPopupCommitFallback(entry);
          ephemeralTargets.delete(ephemId);

          entry.kind = 'durable';
          entry.sessionId = row.id;
          entry.ephemeralId = null;
          entry.ephemeralOrigin = null;
          entry.worktreeId = row.worktreeId;
          durableTargets.set(row.id, entry);

          // The page may have moved on since the row was written, and none of that was saved while it was ephemeral.
          const { url, title } = entry.state;
          const lastUrl = isPersistableBrowserUrl(url) ? url : row.lastUrl;
          if (lastUrl !== row.lastUrl || title !== row.title) {
            yield* scheduleNavigationPersist(entry, { lastUrl, title }, true);
          }

          broadcastState(entry);
          yield* syncStreamingAndLifecycle(entry);
          yield* eventBus.publish({
            type: 'browser_session_changed',
            browserSessionId: row.id,
          });
          return true;
        }),
      ),
    );
    ephemeralLocks.delete(ephemId);
    return { rebound };
  });

  const navigate: BrowserServiceShape['navigate'] = Effect.fn('BrowserService.navigate')(
    function* (targetId, rawUrl) {
      const canonicalUrl = yield* canonicalizeUserBrowserUrl(rawUrl);

      const ephemId = parseEphemeralTargetId(targetId);
      if (ephemId !== null) {
        yield* withEphemeralLock(
          ephemId,
          Effect.gen(function* () {
            const existing = ephemeralTargets.get(ephemId);
            if (!existing || !existing.liveTarget) {
              return yield* new BrowserRejected({
                reason: 'target_not_found',
                message: `Ephemeral browser target ${targetId} was not found.`,
                targetId,
              });
            }
            existing.navigationSeq += 1;
            existing.liveTarget.beginNavigation(existing.navigationSeq, canonicalUrl);
            existing.state = {
              ...existing.state,
              url: canonicalUrl,
              isLoading: true,
              navigationError: null,
            };
            broadcastState(existing);
            yield* forkTargetNavigation(existing, existing.liveTarget, canonicalUrl);
          }),
        );
        return { url: canonicalUrl };
      }

      const sessionId = parseDurableTargetId(targetId);
      if (sessionId === null) {
        return yield* new BrowserRejected({
          reason: 'target_not_found',
          message: `Unknown browser target ${targetId}.`,
          targetId,
        });
      }

      const isLive = yield* withDurableLock(
        sessionId,
        Effect.gen(function* () {
          const existing = durableTargets.get(sessionId);
          if (!existing || !existing.liveTarget) {
            const row = yield* repository.findById(sessionId);
            if (!row) {
              return yield* new BrowserRejected({
                reason: 'target_not_found',
                message: `Browser session ${sessionId} was not found.`,
                targetId,
              });
            }
            if (existing) {
              yield* cancelPendingPersist(existing);
              existing.navigationSeq += 1;
              if (existing.rawPopupSession) {
                existing.pendingNavigateUrl = canonicalUrl;
                existing.rawPopupErrorText = null;
                existing.state = {
                  ...existing.state,
                  url: canonicalUrl,
                  isLoading: true,
                  navigationError: null,
                };
                broadcastState(existing);
                // Navigate the held popup directly via its raw CDP session so Chromium aborts the
                // slow initial request immediately and commits `canonicalUrl` once.
                void existing.rawPopupSession.send('Page.navigate', { url: canonicalUrl }).then(
                  (res) => {
                    const errText = (res as { readonly errorText?: unknown } | undefined)
                      ?.errorText;
                    if (typeof errText === 'string' && errText.length > 0) {
                      existing.rawPopupErrorText = errText;
                    }
                  },
                  () => {},
                );
              } else {
                existing.state = { ...existing.state, url: canonicalUrl };
              }
            }
            yield* repository.updateNavigation(sessionId, { lastUrl: canonicalUrl });
            return Boolean(existing?.rawPopupSession);
          }

          yield* Effect.uninterruptible(
            Effect.gen(function* () {
              yield* thawEntryIfFrozen(existing);
              yield* cancelPendingPersist(existing);
              existing.navigationSeq += 1;
              existing.liveTarget!.beginNavigation(existing.navigationSeq, canonicalUrl);
              existing.state = {
                ...existing.state,
                url: canonicalUrl,
                isLoading: true,
                navigationError: null,
              };
              broadcastState(existing);
              yield* repository.updateNavigation(sessionId, { lastUrl: canonicalUrl });
              yield* forkTargetNavigation(existing, existing.liveTarget!, canonicalUrl);
            }),
          );
          return true;
        }),
      );

      yield* eventBus.publish({
        type: 'browser_session_changed',
        browserSessionId: sessionId,
      });

      yield* Effect.logInfo('Navigated browser target').pipe(
        Effect.annotateLogs({
          browserSessionId: sessionId,
          targetId,
          url: safeUrlForLog(canonicalUrl),
          live: isLive,
        }),
      );

      return { url: canonicalUrl };
    },
  );

  const goBack: BrowserServiceShape['goBack'] = Effect.fn('BrowserService.goBack')(
    function* (targetId) {
      const entry = lookupEntryByTargetId(targetId);
      if (!entry) {
        if (parseDurableTargetId(targetId) === null && parseEphemeralTargetId(targetId) === null) {
          return yield* new BrowserRejected({
            reason: 'target_not_found',
            message: `Unknown browser target ${targetId}.`,
            targetId,
          });
        }
        return { navigated: false };
      }
      if (!entry.liveTarget) return { navigated: false };
      if (entry.state.status === 'frozen') {
        yield* withEntryLock(entry, thawEntryIfFrozen(entry));
      }
      const navigated = yield* entry.liveTarget.goBack();
      return { navigated };
    },
  );

  const goForward: BrowserServiceShape['goForward'] = Effect.fn('BrowserService.goForward')(
    function* (targetId) {
      const entry = lookupEntryByTargetId(targetId);
      if (!entry) {
        if (parseDurableTargetId(targetId) === null && parseEphemeralTargetId(targetId) === null) {
          return yield* new BrowserRejected({
            reason: 'target_not_found',
            message: `Unknown browser target ${targetId}.`,
            targetId,
          });
        }
        return { navigated: false };
      }
      if (!entry.liveTarget) return { navigated: false };
      if (entry.state.status === 'frozen') {
        yield* withEntryLock(entry, thawEntryIfFrozen(entry));
      }
      const navigated = yield* entry.liveTarget.goForward();
      return { navigated };
    },
  );

  const reload: BrowserServiceShape['reload'] = Effect.fn('BrowserService.reload')(
    function* (targetId, hard) {
      const entry = lookupEntryByTargetId(targetId);
      if (!entry) {
        if (parseDurableTargetId(targetId) === null && parseEphemeralTargetId(targetId) === null) {
          return yield* new BrowserRejected({
            reason: 'target_not_found',
            message: `Unknown browser target ${targetId}.`,
            targetId,
          });
        }
        return { reloaded: false };
      }
      if (!entry.liveTarget) {
        if (entry.rawPopupSession) {
          const reloadUrl = entry.pendingNavigateUrl ?? entry.state.url;
          if (!reloadUrl) return { reloaded: false };
          entry.navigationSeq += 1;
          entry.pendingNavigateUrl = reloadUrl;
          entry.rawPopupErrorText = null;
          entry.state = {
            ...entry.state,
            isLoading: true,
            navigationError: null,
          };
          broadcastState(entry);
          void entry.rawPopupSession.send('Page.navigate', { url: reloadUrl }).then(
            (res) => {
              const errText = (res as { readonly errorText?: unknown } | undefined)?.errorText;
              if (typeof errText === 'string' && errText.length > 0) {
                entry.rawPopupErrorText = errText;
              }
            },
            () => {},
          );
          return { reloaded: true };
        }
        return { reloaded: false };
      }
      if (entry.state.status === 'frozen') {
        yield* withEntryLock(entry, thawEntryIfFrozen(entry));
      }
      if (entry.state.navigationError !== null) {
        entry.state = { ...entry.state, navigationError: null };
        broadcastState(entry);
      }
      const reloaded = yield* entry.liveTarget.reload(hard);
      return { reloaded };
    },
  );

  const restartTarget: BrowserServiceShape['restartTarget'] = Effect.fn(
    'BrowserService.restartTarget',
  )(function* (targetId) {
    const sessionId = parseDurableTargetId(targetId);
    if (sessionId === null) {
      return yield* new BrowserRejected({
        reason: 'target_not_found',
        message: `Unknown durable browser target ${targetId}.`,
        targetId,
      });
    }

    const readyResult = yield* driver.ensureReady.pipe(Effect.result);
    if (readyResult._tag === 'Failure') {
      const row = yield* repository.findById(sessionId);
      if (!row) {
        return yield* new BrowserRejected({
          reason: 'target_not_found',
          message: `Browser session ${sessionId} was not found.`,
          targetId,
        });
      }
      yield* withDurableLock(sessionId, recordTargetFailure(sessionId, row, readyResult.failure));
      return yield* readyResult.failure;
    }

    return yield* withDurableLock(
      sessionId,
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const row = yield* restore(repository.findById(sessionId));
          if (!row) {
            return yield* new BrowserRejected({
              reason: 'target_not_found',
              message: `Browser session ${sessionId} was not found.`,
              targetId,
            });
          }

          let closedPreviousLiveTarget = false;
          const previous = durableTargets.get(sessionId);
          if (previous) {
            if (previous.screencast) {
              yield* previous.screencast.stop();
              previous.screencast = null;
            }
            yield* cancelPendingResize(previous);
            if (previous.activeNavigateFiber) {
              yield* Fiber.interrupt(previous.activeNavigateFiber);
              previous.activeNavigateFiber = null;
            }
            yield* flushPendingNavigation(previous);
            clearLivePrompts(previous, true);
            if (previous.liveTarget) {
              const oldTarget = previous.liveTarget;
              previous.closingByUs = true;
              previous.liveTarget = null;
              previous.state = {
                ...previous.state,
                status: 'failed',
                isLoading: false,
                devToolsTargetId: null,
                debuggerPaused: false,
                failureReason: 'launch_failed',
                failureDiagnostic: 'Target restart was interrupted before completion.',
                missingLibraries: [],
              };
              closedPreviousLiveTarget = true;
              yield* oldTarget.close();
            } else if (previous.rawPopupSession || previous.closeRawPopup) {
              previous.closingByUs = true;
              const closeRaw = previous.closeRawPopup;
              clearPendingRawPopup(previous);
              previous.pendingNavigateUrl = null;
              closeRaw?.();
            }
          }

          const generation = ++nextGeneration;
          const nextEntry = createEmptyEntry({
            kind: 'durable',
            sessionId,
            ephemeralId: null,
            ephemeralOrigin: null,
            worktreeId: row.worktreeId,
            generation,
            liveTarget: null,
            state: initialLiveState(row.lastUrl, row.title, null),
            openedAsPopup: previous?.openedAsPopup ?? false,
          });
          // Preserve completed downloads across restart while the pane exists.
          if (previous) {
            downloadTracker.rebindCompletedDownloads(previous, nextEntry);
          }

          let acquiredTarget: LiveBrowserTarget | null = null;
          let published = false;
          return yield* Effect.gen(function* () {
            const targetResult = yield* restore(
              driver.createTarget({ onEvent: makeTargetCallback(nextEntry, generation) }).pipe(
                Effect.tap((t) =>
                  Effect.sync(() => {
                    acquiredTarget = t;
                  }),
                ),
              ),
            ).pipe(Effect.result);
            if (targetResult._tag === 'Failure') {
              yield* recordTargetFailure(sessionId, row, targetResult.failure);
              return yield* targetResult.failure;
            }
            const liveTarget = targetResult.success;

            const stillPresent = yield* restore(repository.findById(sessionId));
            if (!stillPresent) {
              durableTargets.delete(sessionId);
              return yield* new BrowserRejected({
                reason: 'target_not_found',
                message: `Browser session ${sessionId} was deleted during restart.`,
                targetId,
              });
            }

            nextEntry.liveTarget = liveTarget;
            nextEntry.state = initialLiveState(
              stillPresent.lastUrl,
              stillPresent.title,
              liveTarget.cdpTargetId,
            );
            if (previous) {
              for (const [vid, v] of previous.viewers) {
                nextEntry.viewers.set(vid, v);
              }
              nextEntry.lastActiveViewerId = previous.lastActiveViewerId;
            }
            nextEntry.screencast = makeScreencastController(nextEntry, liveTarget);
            durableTargets.set(sessionId, nextEntry);
            published = true;
            broadcastState(nextEntry);
            if (nextEntry.viewers.size > 0) {
              yield* syncStreamingAndLifecycle(nextEntry);
            }

            yield* eventBus.publish({
              type: 'browser_session_changed',
              browserSessionId: sessionId,
            });

            if (stillPresent.lastUrl) {
              yield* forkTargetNavigation(nextEntry, liveTarget, stillPresent.lastUrl);
            }

            return { restarted: true };
          }).pipe(
            Effect.ensuring(
              Effect.suspend(() =>
                !published && acquiredTarget !== null ? acquiredTarget.close() : Effect.void,
              ),
            ),
            Effect.onInterrupt(() =>
              Effect.gen(function* () {
                if (published || !closedPreviousLiveTarget) return;
                const current = durableTargets.get(sessionId);
                if (current && current.liveTarget === null) {
                  broadcastState(current);
                  yield* eventBus.publish({
                    type: 'browser_session_changed',
                    browserSessionId: sessionId,
                  });
                }
              }),
            ),
          );
        }),
      ),
    );
  });

  const responsiveSizeFor = (
    entry: TargetEntry,
  ): { readonly width: number; readonly height: number } => {
    const viewer = selectResponsiveViewer(entry);
    return viewer && viewer.lastCssWidth !== null && viewer.lastCssHeight !== null
      ? { width: viewer.lastCssWidth, height: viewer.lastCssHeight }
      : DEFAULT_BROWSER_VIEWPORT;
  };

  const setDevicePreset: BrowserServiceShape['setDevicePreset'] = Effect.fn(
    'BrowserService.setDevicePreset',
  )(function* (targetId, input) {
    const sessionId = parseDurableTargetId(targetId);
    const notLive = new BrowserRejected({
      reason: 'target_not_found',
      message: `Browser target ${targetId} has no live page.`,
      targetId,
    });
    if (sessionId === null) return yield* notLive;
    const entry = durableTargets.get(sessionId);
    if (!entry?.liveTarget) return yield* notLive;

    return yield* entry.viewportLock.withPermits(1)(
      Effect.uninterruptible(
        Effect.gen(function* () {
          const target = entry.liveTarget;
          if (!target || durableTargets.get(sessionId) !== entry) return yield* notLive;
          yield* cancelPendingResize(entry);
          const kindBefore = deviceKind(entry.state.viewport);
          const viewport = presetViewport(input, responsiveSizeFor(entry));
          yield* target.setViewport(viewport);
          return yield* withDurableLock(
            sessionId,
            Effect.gen(function* () {
              if (durableTargets.get(sessionId) !== entry || entry.liveTarget !== target) {
                return yield* notLive;
              }
              entry.state = { ...entry.state, viewport };
              broadcastState(entry);
              if (entry.screencast && activeUnpausedViewers(entry).length > 0) {
                yield* entry.screencast.start(computeScreencastConfig(entry), { restart: true });
              }
              // Sites choose their page when it is requested, so a new kind of device needs a new request.
              if (deviceKind(viewport) !== kindBefore) {
                yield* thawEntryIfFrozen(entry);
                yield* target.reloadForDevice();
              }
              return viewport;
            }),
          );
        }),
      ),
    );
  });

  const uploadFiles: BrowserServiceShape['uploadFiles'] = Effect.fn('BrowserService.uploadFiles')(
    function* (targetId, chooserId, files) {
      const entry = lookupEntryByTargetId(targetId);
      if (!entry?.liveTarget) {
        return yield* new BrowserRejected({
          reason: 'target_not_found',
          message: `Browser target ${targetId} was not found.`,
          targetId,
        });
      }
      return yield* entry.liveTarget.uploadFiles(chooserId, files);
    },
  );

  const openDownload: BrowserServiceShape['openDownload'] = Effect.fn(
    'BrowserService.openDownload',
  )(function* (downloadId) {
    return yield* downloadTracker.openDownload(downloadId);
  });

  const announcePopupOpened: BrowserServiceShape['announcePopupOpened'] = (
    browserSessionId,
    placement,
  ) =>
    Effect.sync(() => {
      const entry = durableTargets.get(browserSessionId);
      if (!entry || !entry.openerCdpTargetId || !entry.triggeringViewerId) return;
      const opener = findAnyByCdpTarget(entry.openerCdpTargetId);
      if (!opener) return;
      const clickingViewer = opener.viewers.get(entry.triggeringViewerId);
      if (!clickingViewer) return;
      try {
        clickingViewer.handle.onPopupOpened?.(placement);
      } catch {
        // isolate viewer callback errors
      }
    });

  /** Runs `change` under the session's lock if `cdpTargetId` is still its live durable window. */
  const withDevToolsEntry = <A>(
    cdpTargetId: string,
    fallback: A,
    change: (entry: TargetEntry, target: LiveBrowserTarget) => Effect.Effect<A>,
  ): Effect.Effect<A> =>
    Effect.suspend(() => {
      const found = findDurableByCdpTarget(cdpTargetId);
      if (!found || found.sessionId === null) return Effect.succeed(fallback);
      const sessionId = found.sessionId;
      return withDurableLock(
        sessionId,
        Effect.suspend(() => {
          const entry = durableTargets.get(sessionId);
          const target = entry?.liveTarget;
          if (!entry || !target || target.cdpTargetId !== cdpTargetId) {
            return Effect.succeed(fallback);
          }
          return change(entry, target);
        }),
      );
    });

  const onDevToolsAttach: BrowserServiceShape['onDevToolsAttach'] = (cdpTargetId) =>
    withDevToolsEntry(cdpTargetId, false, (entry, target) =>
      Effect.gen(function* () {
        entry.devToolsAttachmentCount += 1;
        yield* thawEntryIfFrozen(entry);
        if (entry.devToolsAttachmentCount === 1) yield* target.setDebuggerWatch(true);
        return true;
      }),
    );

  const onDevToolsDetach: BrowserServiceShape['onDevToolsDetach'] = (cdpTargetId) =>
    withDevToolsEntry(cdpTargetId, undefined, (entry, target) =>
      Effect.gen(function* () {
        entry.devToolsAttachmentCount = Math.max(0, entry.devToolsAttachmentCount - 1);
        if (entry.devToolsAttachmentCount > 0) return;
        yield* target.setDebuggerWatch(false);
        if (entry.state.debuggerPaused) {
          entry.state = { ...entry.state, debuggerPaused: false };
          broadcastState(entry);
        }
        yield* syncStreamingAndLifecycle(entry);
      }),
    );

  const closeTargetsForSessions: BrowserServiceShape['closeTargetsForSessions'] = Effect.fn(
    'BrowserService.closeTargetsForSessions',
  )(function* (sessionIds) {
    for (const sessionId of new Set(sessionIds)) {
      yield* withDurableLock(
        sessionId,
        Effect.gen(function* () {
          const entry = durableTargets.get(sessionId);
          durableTargets.delete(sessionId);
          if (!entry) return;
          yield* disposeEntryLocked(entry, 4404, 'target_closed');
        }),
      );
      durableLocks.delete(sessionId);
    }
  });

  return BrowserService.of({
    factsForSessions: (rows) =>
      Effect.sync(() =>
        rows.map((row) =>
          deriveBrowserSessionFacts(row, durableTargets.get(row.id)?.state ?? null),
        ),
      ),
    insertInTransaction: (db, input) => repository.insertInTransaction(db, input),
    validateUserUrl: (rawUrl) => canonicalizeUserBrowserUrl(rawUrl),
    attachViewer,
    createEphemeral,
    createArtifactPreview,
    findSidebarPreview,
    closeEphemeral,
    rebindEphemeralToDurable,
    navigate,
    goBack,
    goForward,
    reload,
    restartTarget,
    setDevicePreset,
    uploadFiles,
    openDownload,
    popupEvents: Stream.fromPubSub(popupPubSub),
    announcePopupOpened,
    resolveDevToolsTarget: (cdpTargetId) =>
      Effect.sync(() => findDurableByCdpTarget(cdpTargetId) !== null),
    onDevToolsAttach,
    onDevToolsDetach,
    closeTargetsForSessions,
    deleteSessionsInTransaction: (db, sessionIds) => {
      const deletedIds = repository.deleteByIdsInTransaction(db, sessionIds);
      return deletedIds.length === 0 ? Effect.void : closeTargetsForSessions(deletedIds);
    },
    deleteWorktreeSessionsInTransaction: (db, worktreeIds) => {
      const deletedIds = repository.deleteByWorktreeIdsInTransaction(db, worktreeIds);
      return deletedIds.length === 0 ? Effect.void : closeTargetsForSessions(deletedIds);
    },
    deleteProjectSessionsInTransaction: (db, projectId) => {
      const deletedIds = repository.deleteByProjectIdInTransaction(db, projectId);
      return deletedIds.length === 0 ? Effect.void : closeTargetsForSessions(deletedIds);
    },
  });
});

export class BrowserService extends Context.Service<BrowserService, BrowserServiceShape>()(
  'isagi/runtime/browser/BrowserService',
) {
  static readonly layerNoDeps = Layer.effect(BrowserService, make);
  static readonly layer = BrowserService.layerNoDeps.pipe(
    Layer.provide([
      BrowserRepository.layer,
      BrowserTargetDriver.layer,
      BrowserDownloadsStore.layer,
      InternalEvents.layer,
    ]),
  );
}

export { durableTargetId, ephemeralTargetId };
