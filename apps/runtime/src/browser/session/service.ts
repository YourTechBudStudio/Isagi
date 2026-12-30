import { Context, Duration, Effect, Fiber, Layer, Queue, Scope, Semaphore, Stream } from 'effect';

import type {
  BrowserSessionFacts,
  BrowserStreamClientMessage,
  BrowserTargetId,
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
import {
  DEFAULT_BROWSER_VIEWPORT,
  durableTargetId,
  parseDurableTargetId,
  safeUrlForLog,
  type BrowserLiveState,
  type BrowserSessionRow,
  type BrowserViewerAttachment,
  type BrowserViewerHandle,
} from '../types.js';
import { presetViewport } from './presets.js';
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
import { canonicalizeUserBrowserUrl, isPersistableBrowserUrl } from './urls.js';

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

interface DurableTargetEntry {
  readonly sessionId: number;
  readonly worktreeId: number;
  generation: number;
  navigationSeq: number;
  liveTarget: LiveBrowserTarget | null;
  screencast: ScreencastController | null;
  state: BrowserLiveState;
  readonly viewers: Map<string, ViewerEntry>;
  lastActiveViewerId: string | null;
  devToolsAttachmentCount: number;
  hasActiveDialog: boolean;
  activeTransferCount: number;
  pendingPersistFiber: Fiber.Fiber<void, never> | null;
  pendingPatch: { readonly lastUrl?: string | null; readonly title?: string | null } | null;
  pendingResizeFiber: Fiber.Fiber<void, never> | null;
  /**
   * Orders viewport changes (pane resizes and presets) so the page's real metrics always match the
   * published `state.viewport`. Taken before the durable lock, never while holding it, because the
   * change waits on the page.
   */
  readonly viewportLock: Semaphore.Semaphore;
  activeNavigateFiber: Fiber.Fiber<void, never> | null;
}

type ServiceInternalEvent =
  | {
      readonly kind: 'target_event';
      readonly sessionId: number;
      readonly generation: number;
      readonly event: TargetEvent;
    }
  | {
      readonly kind: 'worktree_activation_change';
      readonly nextWorktreeId: number | null;
    }
  | { readonly kind: 'chromium_crashed' };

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
  readonly navigate: (
    targetId: BrowserTargetId,
    rawUrl: string,
  ) => Effect.Effect<{ readonly url: string }, BrowserDomainError | DatabaseError>;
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

function initialLiveState(row: BrowserSessionRow, cdpTargetId: string | null): BrowserLiveState {
  return {
    status: cdpTargetId ? 'ready' : 'idle',
    url: row.lastUrl,
    title: row.title,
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

const make = Effect.gen(function* () {
  const repository = yield* BrowserRepository;
  const driver = yield* BrowserTargetDriver;
  const eventBus = yield* InternalEvents;
  const serviceScope = yield* Effect.scope;

  const durableTargets = new Map<number, DurableTargetEntry>();
  const durableLocks = new Map<number, Semaphore.Semaphore>();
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

  const withDurableLock = <A, E, R>(
    sessionId: number,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> => lockForDurable(sessionId).withPermits(1)(effect);

  const broadcastState = (entry: DurableTargetEntry) => {
    for (const viewer of entry.viewers.values()) {
      try {
        viewer.handle.onState?.(entry.state);
      } catch {
        // isolate viewer callback errors
      }
    }
  };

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

  const activeUnpausedViewers = (entry: DurableTargetEntry): ViewerEntry[] => {
    const result: ViewerEntry[] = [];
    for (const viewer of entry.viewers.values()) {
      if (!viewer.paused) result.push(viewer);
    }
    return result;
  };

  const computeScreencastConfig = (entry: DurableTargetEntry): ScreencastConfig => {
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
    entry: () => DurableTargetEntry,
    liveTarget: LiveBrowserTarget,
  ): ScreencastController =>
    createScreencastController(serviceScope, liveTarget, (frame) => {
      const current = entry();
      let delivered = 0;
      for (const viewer of current.viewers.values()) {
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

  const thawEntryIfFrozen = (entry: DurableTargetEntry): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (!entry.liveTarget || entry.state.status !== 'frozen') return;
      yield* entry.liveTarget.thaw();
      entry.state = { ...entry.state, status: 'ready' };
      broadcastState(entry);
      yield* eventBus.publish({
        type: 'browser_session_changed',
        browserSessionId: entry.sessionId,
      });
    });

  const pushInitialFrameToViewer = (
    entry: DurableTargetEntry,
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

  const syncStreamingAndLifecycle = (entry: DurableTargetEntry): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (!entry.liveTarget || !entry.screencast) return;
      const unpaused = activeUnpausedViewers(entry);

      if (unpaused.length > 0) {
        // An unpaused viewer thaws a frozen target and starts/updates screencasting.
        yield* thawEntryIfFrozen(entry);
        const config = computeScreencastConfig(entry);
        yield* entry.screencast.start(config);
        return;
      }

      // Zero unpaused viewers: stop screencasting immediately.
      yield* entry.screencast.stop();

      // Freeze only when every condition in program design §4.4 holds.
      if (
        shouldFreezeTarget({
          worktreeId: entry.worktreeId,
          activeWorktreeId,
          activeUnpausedViewerCount: 0,
          devToolsAttachmentCount: entry.devToolsAttachmentCount,
          hasActiveDialog: entry.hasActiveDialog,
          activeTransferCount: entry.activeTransferCount,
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

  const cancelPendingResize = (entry: DurableTargetEntry): Effect.Effect<void> =>
    Effect.gen(function* () {
      const pending = entry.pendingResizeFiber;
      entry.pendingResizeFiber = null;
      if (pending) {
        yield* Fiber.interrupt(pending);
      }
    });

  const cancelPendingPersist = (entry: DurableTargetEntry): Effect.Effect<void> =>
    Effect.gen(function* () {
      const pendingFiber = entry.pendingPersistFiber;
      entry.pendingPersistFiber = null;
      entry.pendingPatch = null;
      if (pendingFiber) {
        yield* Fiber.interrupt(pendingFiber);
      }
    });

  const flushPendingNavigation = (entry: DurableTargetEntry): Effect.Effect<void> =>
    Effect.gen(function* () {
      const pendingFiber = entry.pendingPersistFiber;
      entry.pendingPersistFiber = null;
      if (pendingFiber) {
        yield* Fiber.interrupt(pendingFiber);
      }
      const patch = entry.pendingPatch;
      entry.pendingPatch = null;
      if (!patch) return;
      yield* repository.updateNavigation(entry.sessionId, patch).pipe(
        Effect.catch((error) =>
          Effect.logWarning('Failed to persist browser navigation').pipe(
            Effect.annotateLogs({
              browserSessionId: entry.sessionId,
              operation: error.operation,
            }),
          ),
        ),
      );
      yield* eventBus.publish({
        type: 'browser_session_changed',
        browserSessionId: entry.sessionId,
      });
    });

  const scheduleNavigationPersist = (
    entry: DurableTargetEntry,
    patch: { readonly lastUrl?: string | null; readonly title?: string | null },
    flushNow: boolean,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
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
              if (!toWrite) return;
              yield* repository.updateNavigation(entry.sessionId, toWrite).pipe(
                Effect.catch((error) =>
                  Effect.logWarning('Failed to persist debounced browser navigation').pipe(
                    Effect.annotateLogs({
                      browserSessionId: entry.sessionId,
                      operation: error.operation,
                    }),
                  ),
                ),
              );
              yield* eventBus.publish({
                type: 'browser_session_changed',
                browserSessionId: entry.sessionId,
              });
            }),
          ),
        ),
        serviceScope,
      );
      entry.pendingPersistFiber = fiber;
    });

  /**
   * Starts `liveTarget.navigate(url)` in a fiber owned by `serviceScope` so `attachViewer`,
   * `navigate`, and `restartTarget` NEVER block on remote servers (Goal Alignment Blocker).
   */
  const forkTargetNavigation = (
    entry: DurableTargetEntry,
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
                  targetId: durableTargetId(entry.sessionId),
                  url: safeUrlForLog(url),
                  reason: error.reason,
                }),
              );
              const current = durableTargets.get(entry.sessionId);
              if (current === entry && current.generation === generation) {
                current.state = { ...current.state, isLoading: false };
                broadcastState(current);
              }
            }),
          ),
        ),
        serviceScope,
      );
      entry.activeNavigateFiber = fiber;
    });

  /**
   * Records a start, target-create, or restart failure in `durableTargets` so the session
   * stays visible with a recoverable failed/crashed state and diagnostics (ADR 0006),
   * notifies viewers, and publishes `browser_session_changed`.
   */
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
        entry = {
          sessionId,
          worktreeId: row.worktreeId,
          generation: ++nextGeneration,
          navigationSeq: 0,
          liveTarget: null,
          screencast: null,
          state: { ...initialLiveState(row, null), ...statePatch },
          viewers: new Map(),
          lastActiveViewerId: null,
          devToolsAttachmentCount: 0,
          hasActiveDialog: false,
          activeTransferCount: 0,
          pendingPersistFiber: null,
          pendingPatch: null,
          pendingResizeFiber: null,
          viewportLock: Semaphore.makeUnsafe(1),
          activeNavigateFiber: null,
        };
        durableTargets.set(sessionId, entry);
      } else {
        if (entry.screencast) {
          yield* entry.screencast.stop();
          entry.screencast = null;
        }
        yield* cancelPendingResize(entry);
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

  // ADR 0011: one scope-owned queue + consumer fiber processes all target and crash callbacks
  // inside the runtime's Effect context (preserving RuntimeLogger and event ordering).
  const eventQueue = yield* Queue.unbounded<ServiceInternalEvent>();

  const handleInternalEvent = (message: ServiceInternalEvent): Effect.Effect<void> => {
    if (message.kind === 'worktree_activation_change') {
      return Effect.gen(function* () {
        activeWorktreeId = message.nextWorktreeId;
        const sessionIds = [...durableTargets.keys()];
        // Fork per-session freeze evaluation so a slow/hung target lock never stalls the shared
        // event-queue fiber for other browser panes.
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
        const entries = [...durableTargets.values()];
        for (const entry of entries) {
          if (entry.liveTarget === null && entry.state.status === 'crashed') continue;
          if (entry.screencast) {
            yield* entry.screencast.stop();
            entry.screencast = null;
          }
          yield* cancelPendingResize(entry);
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
          yield* eventBus.publish({
            type: 'browser_session_changed',
            browserSessionId: entry.sessionId,
          });
        }
      });
    }

    return Effect.gen(function* () {
      const entry = durableTargets.get(message.sessionId);
      if (!entry || entry.generation !== message.generation) return;
      const { event } = message;

      if (event.kind === 'screencast_frame') {
        if (entry.screencast) {
          yield* entry.screencast.onScreencastFrame(event.data, event.sessionId);
        } else if (entry.liveTarget) {
          yield* entry.liveTarget.ackScreencastFrame(event.sessionId);
        }
        return;
      }

      if (event.kind === 'clipboard') {
        // Route clipboard text to the last active unpaused viewer (never log `event.text`).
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
        // A pause reported just before the last detach is already resolved.
        const paused = event.paused && entry.devToolsAttachmentCount > 0;
        if (entry.state.debuggerPaused !== paused) {
          entry.state = { ...entry.state, debuggerPaused: paused };
          broadcastState(entry);
        }
        return;
      }

      // Ignore navigation events from an earlier navigation (e.g. a busy page's late title/history/commit
      // arriving after a newer `navigate` call).
      if (event.navigationSeq < entry.navigationSeq) return;

      switch (event.kind) {
        case 'committed': {
          const persistedUrl = isPersistableBrowserUrl(event.url) ? event.url : null;
          const nextUrl = persistedUrl ?? entry.state.url;
          const urlChanged = persistedUrl !== null && persistedUrl !== entry.state.url;
          // Reset title to null on main-frame commit so an empty title never keeps
          // the previous page's title; the subsequent `title` event fills in the new title.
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
              targetId: durableTargetId(entry.sessionId),
              url: safeUrlForLog(event.url),
              errorText: event.errorText,
            }),
          );
          return;
        }
      }
    });
  };

  // Subscribe to worktree activation synchronously during layer construction so the
  // startup-restored active worktree (`startup_restored`) is never missed.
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

  const makeTargetCallback =
    (sessionId: number, generation: number) =>
    (event: TargetEvent): void => {
      Queue.offerUnsafe(eventQueue, { kind: 'target_event', sessionId, generation, event });
    };

  const unsubscribeCrash = driver.onCrash(() => {
    Queue.offerUnsafe(eventQueue, { kind: 'chromium_crashed' });
  });

  yield* Scope.addFinalizer(
    serviceScope,
    Effect.gen(function* () {
      unsubscribeCrash();
      const entries = [...durableTargets.values()];
      durableTargets.clear();
      yield* Effect.all(
        entries.map((entry) =>
          Effect.gen(function* () {
            if (entry.screencast) {
              yield* entry.screencast.stop();
              entry.screencast = null;
            }
            yield* cancelPendingResize(entry);
            if (entry.activeNavigateFiber) {
              yield* Fiber.interrupt(entry.activeNavigateFiber);
              entry.activeNavigateFiber = null;
            }
            yield* flushPendingNavigation(entry);
            if (entry.liveTarget) {
              yield* entry.liveTarget.close();
              entry.liveTarget = null;
            }
            for (const viewer of entry.viewers.values()) {
              try {
                viewer.handle.onClose?.(1012, 'runtime_shutdown');
              } catch {
                // ignore
              }
            }
            entry.viewers.clear();
          }),
        ),
        { concurrency: 'unbounded' },
      );
    }),
  );

  const requireDurableSessionId = (
    targetId: BrowserTargetId,
  ): Effect.Effect<number, BrowserRejected> => {
    const id = parseDurableTargetId(targetId);
    if (id === null) {
      return Effect.fail(
        new BrowserRejected({
          reason: 'target_not_found',
          message: `Unknown browser target ${targetId}.`,
          targetId,
        }),
      );
    }
    return Effect.succeed(id);
  };

  const attachViewer: BrowserServiceShape['attachViewer'] = Effect.fn(
    'BrowserService.attachViewer',
  )(function* (targetId, viewer) {
    const sessionId = yield* requireDurableSessionId(targetId);

    // Fast path check before starting Chromium: if already live, skip `ensureReady`.
    const existingBeforeLock = durableTargets.get(sessionId);
    if (!existingBeforeLock?.liveTarget) {
      // Correction 2: start Chromium BEFORE acquiring `durableTargetLock(sessionId)`.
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

    const makeAttachment = (viewerId: string): BrowserViewerAttachment => {
      const detach = withDurableLock(
        sessionId,
        Effect.gen(function* () {
          const entry = durableTargets.get(sessionId);
          if (!entry) return;
          entry.viewers.delete(viewerId);
          if (entry.lastActiveViewerId === viewerId) {
            entry.lastActiveViewerId = null;
          }
          yield* syncStreamingAndLifecycle(entry);
        }),
      );

      const scheduleResponsiveResize = (
        entry: DurableTargetEntry,
        width: number,
        height: number,
      ): Effect.Effect<void> =>
        Effect.gen(function* () {
          const clamped = clampViewportDimensions(width, height);
          if (
            entry.state.viewport.presetId !== 'responsive' ||
            (entry.state.viewport.width === clamped.width &&
              entry.state.viewport.height === clamped.height)
          ) {
            return;
          }
          yield* cancelPendingResize(entry);
          const generation = entry.generation;
          const fiber = yield* Effect.sleep(Duration.millis(RESIZE_DEBOUNCE_MS)).pipe(
            Effect.andThen(
              entry.viewportLock.withPermits(1)(
                Effect.gen(function* () {
                  // Capture target & compute next viewport WITHOUT holding `durableTargetLock`
                  // across the CDP `setViewport` call so a hung `for(;;){}` page can never stall
                  // `deleteSurface` / `closeTargetsForSessions` / `restartTarget`.
                  const before = durableTargets.get(sessionId);
                  if (!before || before.generation !== generation || !before.liveTarget) return;
                  before.pendingResizeFiber = null;
                  if (before.state.viewport.presetId !== 'responsive') return;
                  if (
                    before.state.viewport.width === clamped.width &&
                    before.state.viewport.height === clamped.height
                  ) {
                    return;
                  }
                  const targetToResize = before.liveTarget;
                  const nextViewport = {
                    ...before.state.viewport,
                    width: clamped.width,
                    height: clamped.height,
                  };
                  yield* targetToResize.setViewport(nextViewport);

                  // Re-acquire `durableTargetLock` for generation check, state update, and
                  // screencast restart so a concurrent detach/pause `stop()` can never race
                  // with `start()` and leave streaming active with zero viewers.
                  yield* withDurableLock(
                    sessionId,
                    Effect.gen(function* () {
                      const after = durableTargets.get(sessionId);
                      if (
                        !after ||
                        after.generation !== generation ||
                        after.liveTarget !== targetToResize
                      ) {
                        return;
                      }
                      if (after.state.viewport.presetId !== 'responsive') return;
                      after.state = { ...after.state, viewport: nextViewport };
                      broadcastState(after);
                      if (after.screencast && activeUnpausedViewers(after).length > 0) {
                        yield* after.screencast.start(computeScreencastConfig(after));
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
        withDurableLock(
          sessionId,
          Effect.gen(function* () {
            const entry = durableTargets.get(sessionId);
            if (!entry) return;
            const viewerEntry = entry.viewers.get(viewerId);
            if (!viewerEntry || viewerEntry.paused === paused) return;
            const wasActive = entry.screencast?.isActive === true;
            viewerEntry.paused = paused;
            yield* syncStreamingAndLifecycle(entry);
            if (!paused && wasActive) {
              yield* pushInitialFrameToViewer(entry, viewerEntry.handle);
            }
            // Apply any size recorded while this viewer was paused when it resumes as active.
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
        );

      const setFrameCap = (maxWidth: number, maxHeight: number) =>
        withDurableLock(
          sessionId,
          Effect.gen(function* () {
            const entry = durableTargets.get(sessionId);
            if (!entry) return;
            const viewerEntry = entry.viewers.get(viewerId);
            if (!viewerEntry) return;
            viewerEntry.maxWidth = Math.max(1, Math.round(maxWidth));
            viewerEntry.maxHeight = Math.max(1, Math.round(maxHeight));
            if (entry.liveTarget && entry.screencast && activeUnpausedViewers(entry).length > 0) {
              yield* entry.screencast.start(computeScreencastConfig(entry));
            }
          }),
        );

      const applyActiveViewerSize = (entry: DurableTargetEntry, viewerEntry: ViewerEntry) => {
        entry.lastActiveViewerId = viewerId;
        if (
          entry.state.viewport.presetId === 'responsive' &&
          viewerEntry.lastCssWidth !== null &&
          viewerEntry.lastCssHeight !== null &&
          (entry.state.viewport.width !== viewerEntry.lastCssWidth ||
            entry.state.viewport.height !== viewerEntry.lastCssHeight)
        ) {
          return scheduleResponsiveResize(
            entry,
            viewerEntry.lastCssWidth,
            viewerEntry.lastCssHeight,
          );
        }
        return Effect.void;
      };

      const handleInput = (message: BrowserStreamClientMessage): Effect.Effect<void> =>
        Effect.gen(function* () {
          const entry = durableTargets.get(sessionId);
          if (!entry?.liveTarget) return;
          const viewerEntry = entry.viewers.get(viewerId);
          if (!viewerEntry) return;

          // Record the viewer's CSS size even while paused so resuming applies the right viewport.
          if (message.type === 'resize') {
            const clamped = clampViewportDimensions(message.width, message.height);
            viewerEntry.lastCssWidth = clamped.width;
            viewerEntry.lastCssHeight = clamped.height;
            if (viewerEntry.paused) return;
            entry.lastActiveViewerId = viewerId;
            yield* scheduleResponsiveResize(entry, clamped.width, clamped.height);
            return;
          }

          if (viewerEntry.paused) return;

          if (entry.state.status === 'frozen') {
            yield* withDurableLock(sessionId, thawEntryIfFrozen(entry));
          }

          const liveTarget = entry.liveTarget;
          if (!liveTarget) return;

          switch (message.type) {
            case 'mouse':
              yield* applyActiveViewerSize(entry, viewerEntry);
              yield* liveTarget.dispatchMouse(message);
              return;
            case 'wheel':
              yield* applyActiveViewerSize(entry, viewerEntry);
              yield* liveTarget.dispatchWheel(message);
              return;
            case 'key':
              yield* applyActiveViewerSize(entry, viewerEntry);
              yield* liveTarget.dispatchKey(message);
              return;
            case 'insertText':
              yield* applyActiveViewerSize(entry, viewerEntry);
              yield* liveTarget.insertText(message.text);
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

    const viewerEntry = toViewerEntry(viewer);

    // Creation through publication + viewer registration is interruption-safe:
    // - An interruption during `createTarget` or the post-create DB re-check closes any
    //   unpublished `liveTarget` so zero Chromium pages leak.
    // - Once `viewer` is registered, publishing the event, forking initial navigation,
    //   and returning `{ detach, ... }` execute uninterruptibly so a viewer is never orphaned.
    return yield* withDurableLock(
      sessionId,
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const existing = durableTargets.get(sessionId);
          if (existing && existing.liveTarget) {
            const wasActive = existing.screencast?.isActive === true;
            existing.viewers.set(viewer.id, viewerEntry);
            try {
              viewer.onState?.(existing.state);
            } catch {
              // ignore
            }
            yield* syncStreamingAndLifecycle(existing);
            if (!viewerEntry.paused && wasActive) {
              yield* pushInitialFrameToViewer(existing, viewer);
            }
            return makeAttachment(viewer.id);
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
          let acquiredTarget: LiveBrowserTarget | null = null;
          let published = false;
          return yield* Effect.gen(function* () {
            const targetResult = yield* restore(
              driver.createTarget({ onEvent: makeTargetCallback(sessionId, generation) }).pipe(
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

            // Race 1 (program design §4.3): re-read DB row before publishing into `durableTargets`.
            const stillPresent = yield* restore(repository.findById(sessionId));
            if (!stillPresent) {
              return yield* new BrowserRejected({
                reason: 'target_not_found',
                message: `Browser session ${sessionId} was deleted during launch.`,
                targetId,
              });
            }

            const entry: DurableTargetEntry = {
              sessionId,
              worktreeId: stillPresent.worktreeId,
              generation,
              navigationSeq: 0,
              liveTarget,
              screencast: null,
              state: initialLiveState(stillPresent, liveTarget.cdpTargetId),
              viewers: new Map([[viewer.id, viewerEntry]]),
              lastActiveViewerId: viewerEntry.paused ? null : viewer.id,
              devToolsAttachmentCount: 0,
              hasActiveDialog: false,
              activeTransferCount: 0,
              pendingPersistFiber: null,
              pendingPatch: null,
              pendingResizeFiber: null,
              viewportLock: Semaphore.makeUnsafe(1),
              activeNavigateFiber: null,
            };
            entry.screencast = makeScreencastController(() => entry, liveTarget);
            durableTargets.set(sessionId, entry);
            published = true;

            try {
              viewer.onState?.(entry.state);
            } catch {
              // ignore
            }

            yield* syncStreamingAndLifecycle(entry);

            yield* eventBus.publish({
              type: 'browser_session_changed',
              browserSessionId: sessionId,
            });

            // Fork initial navigation in `serviceScope` so `attachViewer` returns immediately
            // with its attachment handle without blocking on a slow/hanging remote server.
            if (stillPresent.lastUrl && entry.liveTarget) {
              yield* forkTargetNavigation(entry, entry.liveTarget, stillPresent.lastUrl);
            }

            return makeAttachment(viewer.id);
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

  const navigate: BrowserServiceShape['navigate'] = Effect.fn('BrowserService.navigate')(
    function* (targetId, rawUrl) {
      const sessionId = yield* requireDurableSessionId(targetId);
      const canonicalUrl = yield* canonicalizeUserBrowserUrl(rawUrl);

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
              existing.state = { ...existing.state, url: canonicalUrl };
            }
            yield* repository.updateNavigation(sessionId, { lastUrl: canonicalUrl });
            return false;
          }

          // Run state update, DB write, and navigation fork uninterruptibly so an interruption
          // cannot leave `isLoading: true` with no navigation in progress.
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
      const sessionId = yield* requireDurableSessionId(targetId);
      const entry = durableTargets.get(sessionId);
      if (!entry?.liveTarget) return { navigated: false };
      if (entry.state.status === 'frozen') {
        yield* withDurableLock(sessionId, thawEntryIfFrozen(entry));
      }
      const navigated = yield* entry.liveTarget.goBack();
      return { navigated };
    },
  );

  const goForward: BrowserServiceShape['goForward'] = Effect.fn('BrowserService.goForward')(
    function* (targetId) {
      const sessionId = yield* requireDurableSessionId(targetId);
      const entry = durableTargets.get(sessionId);
      if (!entry?.liveTarget) return { navigated: false };
      if (entry.state.status === 'frozen') {
        yield* withDurableLock(sessionId, thawEntryIfFrozen(entry));
      }
      const navigated = yield* entry.liveTarget.goForward();
      return { navigated };
    },
  );

  const reload: BrowserServiceShape['reload'] = Effect.fn('BrowserService.reload')(
    function* (targetId, hard) {
      const sessionId = yield* requireDurableSessionId(targetId);
      const entry = durableTargets.get(sessionId);
      if (!entry?.liveTarget) return { reloaded: false };
      if (entry.state.status === 'frozen') {
        yield* withDurableLock(sessionId, thawEntryIfFrozen(entry));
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
    const sessionId = yield* requireDurableSessionId(targetId);

    // Correction 2: start Chromium BEFORE taking `durableTargetLock(sessionId)`.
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
            if (previous.liveTarget) {
              const oldTarget = previous.liveTarget;
              previous.liveTarget = null;
              // Immediately transition out of `ready` so an interruption before the
              // replacement target is published can never project a dead target as `ready`.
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
            }
          }

          let acquiredTarget: LiveBrowserTarget | null = null;
          let published = false;
          return yield* Effect.gen(function* () {
            const generation = ++nextGeneration;
            const targetResult = yield* restore(
              driver.createTarget({ onEvent: makeTargetCallback(sessionId, generation) }).pipe(
                Effect.tap((t) =>
                  Effect.sync(() => {
                    acquiredTarget = t;
                  }),
                ),
              ),
            ).pipe(Effect.result);
            if (targetResult._tag === 'Failure') {
              // ADR 0006: keep entry in recoverable failed state and notify viewers rather than
              // reverting to idle and silently dropping viewers.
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

            const existingViewers = previous
              ? new Map(previous.viewers)
              : new Map<string, ViewerEntry>();
            const nextEntry: DurableTargetEntry = {
              sessionId,
              worktreeId: stillPresent.worktreeId,
              generation,
              navigationSeq: 0,
              liveTarget,
              screencast: null,
              state: initialLiveState(stillPresent, liveTarget.cdpTargetId),
              viewers: existingViewers,
              lastActiveViewerId: previous?.lastActiveViewerId ?? null,
              // DevTools was attached to the closed window; it attaches again to this one.
              devToolsAttachmentCount: 0,
              hasActiveDialog: false,
              activeTransferCount: 0,
              pendingPersistFiber: null,
              pendingPatch: null,
              pendingResizeFiber: null,
              viewportLock: Semaphore.makeUnsafe(1),
              activeNavigateFiber: null,
            };
            nextEntry.screencast = makeScreencastController(() => nextEntry, liveTarget);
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

  /** The pane size a page returns to when a device preset is turned off. */
  const responsiveSizeFor = (
    entry: DurableTargetEntry,
  ): { readonly width: number; readonly height: number } => {
    const lastActive =
      entry.lastActiveViewerId === null ? undefined : entry.viewers.get(entry.lastActiveViewerId);
    for (const viewer of [lastActive, ...activeUnpausedViewers(entry)]) {
      if (viewer && viewer.lastCssWidth !== null && viewer.lastCssHeight !== null) {
        return { width: viewer.lastCssWidth, height: viewer.lastCssHeight };
      }
    }
    return DEFAULT_BROWSER_VIEWPORT;
  };

  const setDevicePreset: BrowserServiceShape['setDevicePreset'] = Effect.fn(
    'BrowserService.setDevicePreset',
  )(function* (targetId, input) {
    const sessionId = yield* requireDurableSessionId(targetId);
    const notLive = new BrowserRejected({
      reason: 'target_not_found',
      message: `Browser target ${targetId} has no live page.`,
      targetId,
    });
    const entry = durableTargets.get(sessionId);
    if (!entry?.liveTarget) return yield* notLive;

    // Must finish once started: an abandoned request may not leave the page at a size its published
    // viewport does not name.
    return yield* entry.viewportLock.withPermits(1)(
      Effect.uninterruptible(
        Effect.gen(function* () {
          const target = entry.liveTarget;
          if (!target || durableTargets.get(sessionId) !== entry) return yield* notLive;
          yield* cancelPendingResize(entry);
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
              return viewport;
            }),
          );
        }),
      ),
    );
  });

  const findByCdpTarget = (cdpTargetId: string): DurableTargetEntry | null => {
    for (const entry of durableTargets.values()) {
      if (entry.liveTarget?.cdpTargetId === cdpTargetId) return entry;
    }
    return null;
  };

  /** Runs `change` under the session's lock if `cdpTargetId` is still its live window. */
  const withDevToolsEntry = <A>(
    cdpTargetId: string,
    fallback: A,
    change: (entry: DurableTargetEntry, target: LiveBrowserTarget) => Effect.Effect<A>,
  ): Effect.Effect<A> =>
    Effect.suspend(() => {
      const found = findByCdpTarget(cdpTargetId);
      if (!found) return Effect.succeed(fallback);
      return withDurableLock(
        found.sessionId,
        Effect.suspend(() => {
          const entry = durableTargets.get(found.sessionId);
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
          if (entry.liveTarget) {
            yield* entry.liveTarget.close();
            entry.liveTarget = null;
          }
          for (const viewer of entry.viewers.values()) {
            try {
              viewer.handle.onClose?.(4404, 'target_closed');
            } catch {
              // ignore
            }
          }
          entry.viewers.clear();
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
    navigate,
    goBack,
    goForward,
    reload,
    restartTarget,
    setDevicePreset,
    resolveDevToolsTarget: (cdpTargetId) =>
      Effect.sync(() => findByCdpTarget(cdpTargetId) !== null),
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
    Layer.provide([BrowserRepository.layer, BrowserTargetDriver.layer, InternalEvents.layer]),
  );
}

export { durableTargetId };
