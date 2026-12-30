import { Context, Duration, Effect, Fiber, Layer, Queue, Scope, Semaphore } from 'effect';

import type { BrowserSessionFacts, BrowserTargetId } from '@isagi/shared/contracts';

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
  type BrowserViewerHandle,
} from '../types.js';
import { BrowserRepository, type InsertBrowserSessionInput } from './repository.js';
import { deriveBrowserSessionFacts } from './row-mapper.js';
import { BrowserTargetDriver, type LiveBrowserTarget, type TargetEvent } from './target.js';
import { canonicalizeUserBrowserUrl, isPersistableBrowserUrl } from './urls.js';

const NAVIGATION_PERSIST_DEBOUNCE = Duration.millis(300);

interface DurableTargetEntry {
  readonly sessionId: number;
  generation: number;
  navigationSeq: number;
  liveTarget: LiveBrowserTarget | null;
  state: BrowserLiveState;
  readonly viewers: Map<string, BrowserViewerHandle>;
  pendingPersistFiber: Fiber.Fiber<void, never> | null;
  pendingPatch: { readonly lastUrl?: string | null; readonly title?: string | null } | null;
  activeNavigateFiber: Fiber.Fiber<void, never> | null;
}

type ServiceInternalEvent =
  | {
      readonly kind: 'target_event';
      readonly sessionId: number;
      readonly generation: number;
      readonly event: TargetEvent;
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
  ) => Effect.Effect<{ readonly detach: Effect.Effect<void> }, BrowserDomainError | DatabaseError>;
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
        viewer.onState?.(entry.state);
      } catch {
        // isolate viewer callback errors
      }
    }
  };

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
          generation: ++nextGeneration,
          navigationSeq: 0,
          liveTarget: null,
          state: { ...initialLiveState(row, null), ...statePatch },
          viewers: new Map(),
          pendingPersistFiber: null,
          pendingPatch: null,
          activeNavigateFiber: null,
        };
        durableTargets.set(sessionId, entry);
      } else {
        entry.liveTarget = null;
        entry.state = { ...entry.state, ...statePatch };
      }

      const toNotify = new Map(entry.viewers);
      if (extraViewer) toNotify.set(extraViewer.id, extraViewer);
      entry.viewers.clear();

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
    if (message.kind === 'chromium_crashed') {
      return Effect.gen(function* () {
        const entries = [...durableTargets.values()];
        for (const entry of entries) {
          if (entry.liveTarget === null && entry.state.status === 'crashed') continue;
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
              viewer.onState?.(entry.state);
              viewer.onError?.({
                code: 'chromium_crashed',
                reason: 'chromium_crashed',
                missingLibraries: [],
                diagnostic: entry.state.failureDiagnostic,
              });
              viewer.onClose?.(4410, 'chromium_crashed');
            } catch {
              // isolate viewer callback errors
            }
          }
          entry.viewers.clear();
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
      // Ignore events from an earlier navigation (e.g. a busy page's late title/history/commit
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
      }
    });
  };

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
                viewer.onClose?.(1012, 'runtime_shutdown');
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

    const detach = Effect.sync(() => {
      const entry = durableTargets.get(sessionId);
      entry?.viewers.delete(viewer.id);
    });

    // Creation through publication + viewer registration is interruption-safe:
    // - An interruption during `createTarget` or the post-create DB re-check closes any
    //   unpublished `liveTarget` so zero Chromium pages leak.
    // - Once `viewer` is registered, publishing the event, forking initial navigation,
    //   and returning `{ detach }` execute uninterruptibly so a viewer is never orphaned.
    return yield* withDurableLock(
      sessionId,
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const existing = durableTargets.get(sessionId);
          if (existing && existing.liveTarget) {
            existing.viewers.set(viewer.id, viewer);
            try {
              viewer.onState?.(existing.state);
            } catch {
              // ignore
            }
            return { detach };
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
              generation,
              navigationSeq: 0,
              liveTarget,
              state: initialLiveState(stillPresent, liveTarget.cdpTargetId),
              viewers: new Map([[viewer.id, viewer]]),
              pendingPersistFiber: null,
              pendingPatch: null,
              activeNavigateFiber: null,
            };
            durableTargets.set(sessionId, entry);
            published = true;

            try {
              viewer.onState?.(entry.state);
            } catch {
              // ignore
            }

            yield* eventBus.publish({
              type: 'browser_session_changed',
              browserSessionId: sessionId,
            });

            // Fork initial navigation in `serviceScope` so `attachViewer` returns immediately
            // with its `detach` handle without blocking on a slow/hanging remote server.
            if (stillPresent.lastUrl && entry.liveTarget) {
              yield* forkTargetNavigation(entry, entry.liveTarget, stillPresent.lastUrl);
            }

            return { detach };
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
              yield* cancelPendingPersist(existing);
              existing.navigationSeq += 1;
              existing.liveTarget!.beginNavigation(existing.navigationSeq, canonicalUrl);
              existing.state = { ...existing.state, url: canonicalUrl, isLoading: true };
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
      const navigated = yield* entry.liveTarget.goBack();
      return { navigated };
    },
  );

  const goForward: BrowserServiceShape['goForward'] = Effect.fn('BrowserService.goForward')(
    function* (targetId) {
      const sessionId = yield* requireDurableSessionId(targetId);
      const entry = durableTargets.get(sessionId);
      if (!entry?.liveTarget) return { navigated: false };
      const navigated = yield* entry.liveTarget.goForward();
      return { navigated };
    },
  );

  const reload: BrowserServiceShape['reload'] = Effect.fn('BrowserService.reload')(
    function* (targetId, hard) {
      const sessionId = yield* requireDurableSessionId(targetId);
      const entry = durableTargets.get(sessionId);
      if (!entry?.liveTarget) return { reloaded: false };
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
              : new Map<string, BrowserViewerHandle>();
            const nextEntry: DurableTargetEntry = {
              sessionId,
              generation,
              navigationSeq: 0,
              liveTarget,
              state: initialLiveState(stillPresent, liveTarget.cdpTargetId),
              viewers: existingViewers,
              pendingPersistFiber: null,
              pendingPatch: null,
              activeNavigateFiber: null,
            };
            durableTargets.set(sessionId, nextEntry);
            published = true;
            broadcastState(nextEntry);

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
              viewer.onClose?.(4404, 'target_closed');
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
