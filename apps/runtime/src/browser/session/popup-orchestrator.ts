import { randomUUID } from 'node:crypto';

import { Deferred, Effect, Fiber, PubSub, type Scope } from 'effect';

import type { BrowserControlMode, BrowserViewportState } from '@isagi/shared/contracts';

import { describeOperationalCause } from '../../platform/diagnostics/index.js';
import type { BrowserHostError } from '../errors.js';
import type { HeldPopupInfo, RawCdpSession } from '../host/popup-gate.js';
import {
  DEFAULT_BROWSER_VIEWPORT,
  ephemeralTargetId,
  type BrowserLiveState,
  type EphemeralOrigin,
  type PopupEvent,
} from '../types.js';
import type { OpenDialogState } from './bridges.js';
import {
  decidePopup,
  POPUP_COMMIT_FALLBACK_DELAY,
  POPUP_GESTURE_MATCH_WINDOW,
  POPUP_SIGNAL_TTL_MS,
  popupSignalMatchesPopup,
  type OpenerPopupSignal,
} from './popups.js';
import type { ScreencastController } from './screencast.js';
import type { BrowserTargetDriverShape, LiveBrowserTarget, TargetEvent } from './target.js';
import { isPersistableBrowserUrl } from './urls.js';

export interface PopupTargetEntry {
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
  readonly viewers: ReadonlyMap<string, unknown>;
  readonly frameIds: Set<string>;
  lastActiveViewerId: string | null;
  openDialog: OpenDialogState | null;
  openedAsPopup: boolean;
  closingByUs: boolean;
  destroyedByPage: boolean;
  popupClosedPublished: boolean;
  openerCdpTargetId: string | null;
  openerControlMode: BrowserControlMode | null;
  triggeringViewerId: string | null;
  popupReadyPublished: boolean;
  attachmentReceived: boolean;
  pendingCdpTargetId: string | null;
  pendingNavigateUrl: string | null;
  rawPopupErrorText: string | null;
  rawPopupSession: RawCdpSession | null;
  popupAdoptedDeferred: Deferred.Deferred<void> | null;
  closeRawPopup: (() => void) | null;
  unsubscribeRawPopupDialog: (() => void) | null;
  unsubscribeRawPopupNetwork: (() => void) | null;
  popupCommitFallbackFiber: Fiber.Fiber<void, never> | null;
}

interface WaitingHeldPopup {
  readonly popup: HeldPopupInfo;
  readonly deferred: Deferred.Deferred<OpenerPopupSignal | null>;
}

export interface PopupOrchestratorDeps<TEntry extends PopupTargetEntry> {
  readonly serviceScope: Scope.Scope;
  readonly driver: BrowserTargetDriverShape;
  readonly popupPubSub: PubSub.PubSub<PopupEvent>;
  readonly ephemeralTargets: Map<string, TEntry>;
  readonly durableTargets: Map<number, TEntry>;
  readonly nextGeneration: () => number;
  readonly isEntryRegistered: (entry: TEntry) => boolean;
  readonly withEntryLock: <A, E, R>(
    entry: TEntry,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  readonly findAnyByCdpTarget: (cdpTargetId: string) => TEntry | null;
  readonly getOpenerControlMode: (entry: TEntry) => BrowserControlMode;
  readonly createPendingPopupEntry: (input: {
    readonly ephemId: string;
    readonly worktreeId: number;
    readonly generation: number;
    readonly url: string | null;
    readonly isLoading: boolean;
    readonly viewport: BrowserViewportState;
    readonly openerCdpTargetId: string | null;
    readonly openerControlMode: BrowserControlMode;
    readonly triggeringViewerId: string | null;
    readonly pendingCdpTargetId: string;
    readonly rawPopupSession: RawCdpSession;
    readonly popupAdoptedDeferred: Deferred.Deferred<void>;
    readonly closeRawPopup: () => void;
  }) => TEntry;
  readonly scheduleEphemeralIdleExpiry: (entry: TEntry) => Effect.Effect<void>;
  readonly disposeEntryLocked: (
    entry: TEntry,
    closeCode: number,
    closeReason: string,
  ) => Effect.Effect<void>;
  readonly makeTargetCallback: (entry: TEntry, generation: number) => (event: TargetEvent) => void;
  readonly makeScreencastController: (
    entry: TEntry,
    liveTarget: LiveBrowserTarget,
  ) => ScreencastController;
  readonly broadcastState: (entry: TEntry) => void;
  readonly syncStreamingAndLifecycle: (entry: TEntry) => Effect.Effect<void>;
  readonly forkTargetNavigation: (
    entry: TEntry,
    liveTarget: LiveBrowserTarget,
    url: string,
  ) => Effect.Effect<void>;
  readonly applyPendingResponsiveResize: (entry: TEntry) => Effect.Effect<void>;
  readonly publishSessionChanged: (browserSessionId: number) => Effect.Effect<void>;
  readonly clearPendingRawPopup: (entry: TEntry) => void;
  readonly recordPopupAdoptFailure: (entry: TEntry, error: BrowserHostError) => Effect.Effect<void>;
  readonly enqueueRawPopupDialog: (
    entry: TEntry,
    generation: number,
    dialog: OpenDialogState,
  ) => void;
}

export interface PopupOrchestrator<TEntry extends PopupTargetEntry> {
  readonly recordOpenerSignal: (signal: OpenerPopupSignal) => Effect.Effect<void>;
  readonly handlePopupAttached: (popup: HeldPopupInfo) => Effect.Effect<void>;
  readonly cancelPopupCommitFallback: (entry: TEntry) => Effect.Effect<void>;
  readonly publishPopupReadyIfNeeded: (entry: TEntry) => Effect.Effect<void>;
}

/**
 * Owns popup signal matching, held-popup decision/release, 2 s commit-fallback publishing, and
 * asynchronous Playwright adoption (including applying pending resize/navigation once bound).
 */
export function createPopupOrchestrator<TEntry extends PopupTargetEntry>(
  deps: PopupOrchestratorDeps<TEntry>,
): PopupOrchestrator<TEntry> {
  const recentSignals: OpenerPopupSignal[] = [];
  const waitingHeldPopups = new Set<WaitingHeldPopup>();

  const pruneRecentSignals = (nowMs: number) => {
    while (
      recentSignals.length > 0 &&
      nowMs - recentSignals[0]!.createdAtMs > POPUP_SIGNAL_TTL_MS
    ) {
      recentSignals.shift();
    }
  };

  const matchSignalForPopup = (popup: HeldPopupInfo): OpenerPopupSignal | null => {
    const nowMs = Date.now();
    pruneRecentSignals(nowMs);
    for (let i = 0; i < recentSignals.length; i++) {
      const sig = recentSignals[i]!;
      if (popupSignalMatchesPopup(popup, sig)) {
        recentSignals.splice(i, 1);
        return sig;
      }
    }
    return null;
  };

  const recordOpenerSignal = (signal: OpenerPopupSignal): Effect.Effect<void> =>
    Effect.gen(function* () {
      for (const waiting of [...waitingHeldPopups]) {
        if (popupSignalMatchesPopup(waiting.popup, signal)) {
          waitingHeldPopups.delete(waiting);
          yield* Deferred.succeed(waiting.deferred, signal);
          return;
        }
      }
      recentSignals.push(signal);
      pruneRecentSignals(signal.createdAtMs);
    });

  const cancelPopupCommitFallback = (entry: TEntry): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (entry.popupCommitFallbackFiber) {
        const fiber = entry.popupCommitFallbackFiber;
        entry.popupCommitFallbackFiber = null;
        yield* Effect.ignore(Fiber.interrupt(fiber));
      }
    });

  const publishPopupReadyIfNeeded = (entry: TEntry): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (
        entry.kind !== 'ephemeral' ||
        entry.ephemeralOrigin !== 'pending_popup' ||
        entry.ephemeralId === null ||
        entry.popupReadyPublished ||
        entry.attachmentReceived ||
        !deps.isEntryRegistered(entry)
      ) {
        return;
      }
      entry.popupReadyPublished = true;
      yield* cancelPopupCommitFallback(entry);
      yield* PubSub.publish(deps.popupPubSub, {
        kind: 'popup_ready',
        ephemeralTargetId: ephemeralTargetId(entry.ephemeralId),
        worktreeId: entry.worktreeId,
        url: isPersistableBrowserUrl(entry.state.url) ? entry.state.url : null,
        title: entry.state.title,
      });
    });

  const executePopupDecision = (
    popup: HeldPopupInfo,
    signal: OpenerPopupSignal | null,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const openerCdpId = popup.openerId ?? signal?.openerCdpTargetId ?? null;
      const openerEntry = openerCdpId ? deps.findAnyByCdpTarget(openerCdpId) : null;
      const openerIsSidebar =
        openerEntry?.kind === 'ephemeral' && openerEntry.ephemeralOrigin === 'sidebar_preview';

      const decision = decidePopup({
        openerCdpTargetId: openerEntry ? openerCdpId : null,
        openerIsSidebar,
        openerUrl: openerEntry?.state.url ?? null,
        popupInitialUrl: popup.initialUrl,
        signal,
      });

      if (decision.action === 'discard') {
        popup.safeDiscard();
        return;
      }

      if (decision.action === 'load_in_place') {
        popup.safeDiscard();
        if (openerEntry?.liveTarget) {
          openerEntry.navigationSeq += 1;
          openerEntry.liveTarget.beginNavigation(openerEntry.navigationSeq, decision.url);
          openerEntry.state = {
            ...openerEntry.state,
            url: decision.url,
            isLoading: true,
            navigationError: null,
          };
          deps.broadcastState(openerEntry);
          yield* deps.forkTargetNavigation(openerEntry, openerEntry.liveTarget, decision.url);
        }
        return;
      }

      if (!openerEntry) {
        popup.safeDiscard();
        return;
      }

      // Send overrides WITHOUT awaiting replies before releasing (program design §4.3).
      // A device page's popup is the same device. Otherwise the popup follows its own pane's size.
      const openerViewport = openerEntry.state.viewport;
      const viewport =
        openerViewport.presetId === 'responsive' ? DEFAULT_BROWSER_VIEWPORT : openerViewport;
      const held = deps.driver.sendHeldPopupOverrides(popup.session, viewport);
      const worktreeId = openerEntry.worktreeId;
      const openerControlMode = deps.getOpenerControlMode(openerEntry);
      const triggeringViewerId = openerEntry.lastActiveViewerId;
      const ephemId = randomUUID();
      const generation = deps.nextGeneration();
      const popupAdoptedDeferred = yield* Deferred.make<void>();

      const entry = deps.createPendingPopupEntry({
        ephemId,
        worktreeId,
        generation,
        url: isPersistableBrowserUrl(decision.url) ? decision.url : null,
        isLoading: !decision.deliberateBlank,
        viewport,
        openerCdpTargetId: openerCdpId,
        openerControlMode,
        triggeringViewerId,
        pendingCdpTargetId: popup.targetId,
        rawPopupSession: popup.session,
        popupAdoptedDeferred,
        closeRawPopup: popup.safeDiscard,
      });

      // Listen on the raw held session BEFORE releasing so an alert() during initial load
      // (before Playwright binds the target) is captured and opens the surface immediately.
      entry.unsubscribeRawPopupDialog = popup.session.on(
        'Page.javascriptDialogOpening',
        (params) => {
          if (entry.liveTarget !== null || entry.openDialog !== null) return;
          const rawType = typeof params.type === 'string' ? params.type : 'alert';
          const dialogType =
            rawType === 'confirm' || rawType === 'prompt' || rawType === 'beforeunload'
              ? rawType
              : 'alert';
          deps.enqueueRawPopupDialog(entry, generation, {
            dialogId: randomUUID(),
            dialogType,
            message: typeof params.message === 'string' ? params.message : '',
            defaultPrompt: typeof params.defaultPrompt === 'string' ? params.defaultPrompt : '',
          });
        },
      );
      // Capture main-document network errors (e.g. ERR_CONNECTION_REFUSED) that fire before
      // Playwright binds `setupManagedPage` so the error page reports the exact errorText.
      const stopWatchingFailures = popup.session.on('Network.loadingFailed', (params) => {
        if (entry.liveTarget !== null) return;
        if (params.type !== 'Document' || params.canceled === true) return;
        if (
          typeof params.errorText === 'string' &&
          params.errorText &&
          params.errorText !== 'net::ERR_ABORTED'
        ) {
          entry.rawPopupErrorText = params.errorText;
        }
      });
      entry.unsubscribeRawPopupNetwork = () => {
        stopWatchingFailures();
        held.stopWatching();
      };

      deps.ephemeralTargets.set(ephemId, entry);
      yield* deps.scheduleEphemeralIdleExpiry(entry);

      // Release the held popup so Chromium proceeds with the navigation and Playwright binds it.
      popup.release();

      // Start the 2 s commit fallback immediately on release (not after `adoptTarget`, which waits
      // for Playwright's page binding and would stall slow servers). Clear `popupCommitFallbackFiber`
      // inside the timer fiber before publishing so `cancelPopupCommitFallback` never self-interrupts.
      if (decision.deliberateBlank) {
        yield* publishPopupReadyIfNeeded(entry);
      } else {
        const fallbackFiber = yield* Effect.sleep(POPUP_COMMIT_FALLBACK_DELAY).pipe(
          Effect.andThen(
            Effect.gen(function* () {
              entry.popupCommitFallbackFiber = null;
              yield* publishPopupReadyIfNeeded(entry);
            }),
          ),
          Effect.forkIn(deps.serviceScope),
        );
        entry.popupCommitFallbackFiber = fallbackFiber;
      }

      // Bind Playwright + CDP session in a forked fiber so we never block the event queue.
      yield* Effect.forkIn(
        Effect.gen(function* () {
          let cleanedUpByUs = false;
          const adoptedResult = yield* deps.driver
            .adoptTarget(
              popup.targetId,
              { onEvent: deps.makeTargetCallback(entry, generation) },
              {
                held,
                getNavigationSeq: () => entry.navigationSeq,
                getInitialErrorText: () => entry.rawPopupErrorText,
                onAdoptCleanup: () => {
                  // Disassociate the target BEFORE `adoptTarget` closes it on setup failure so
                  // the resulting `target_destroyed` event is never mistaken for page self-close.
                  cleanedUpByUs = true;
                  entry.pendingCdpTargetId = null;
                },
              },
            )
            .pipe(Effect.result);

          if (adoptedResult._tag === 'Failure') {
            const failure = adoptedResult.failure;
            const wasDestroyed =
              !cleanedUpByUs &&
              (entry.destroyedByPage ||
                (failure._tag === 'BrowserLaunchFailed' && failure.targetDestroyed === true));
            if (!wasDestroyed) {
              yield* Effect.logWarning('Failed to adopt popup target').pipe(
                Effect.annotateLogs({
                  cdpTargetId: popup.targetId,
                  reason: failure._tag === 'BrowserLaunchFailed' ? failure.reason : failure._tag,
                  ...(failure.diagnostic ? { diagnostic: failure.diagnostic } : {}),
                  cause: describeOperationalCause(failure),
                }),
              );
            }
            let publishClosedSessionId: number | null = null;
            yield* deps.withEntryLock(
              entry,
              Effect.gen(function* () {
                if (!deps.isEntryRegistered(entry)) return;
                if (entry.kind === 'ephemeral' && entry.ephemeralId !== null) {
                  deps.ephemeralTargets.delete(entry.ephemeralId);
                  yield* deps.disposeEntryLocked(entry, 4404, 'popup_adopt_failed');
                  return;
                }
                if (entry.kind === 'durable' && entry.sessionId !== null) {
                  if (entry.closingByUs) return;
                  if (wasDestroyed) {
                    deps.clearPendingRawPopup(entry);
                    if (!entry.popupClosedPublished) {
                      entry.popupClosedPublished = true;
                      publishClosedSessionId = entry.sessionId;
                    }
                    return;
                  }
                  yield* deps.recordPopupAdoptFailure(entry, failure);
                }
              }),
            );
            if (publishClosedSessionId !== null) {
              yield* PubSub.publish(deps.popupPubSub, {
                kind: 'popup_closed',
                browserSessionId: publishClosedSessionId,
              });
            }
            return;
          }

          const liveTarget = adoptedResult.success;
          let durableSessionIdToNotify: number | null = null;

          yield* deps.withEntryLock(
            entry,
            Effect.gen(function* () {
              if (!deps.isEntryRegistered(entry) || entry.attachmentReceived) {
                yield* liveTarget.close();
                return;
              }
              deps.clearPendingRawPopup(entry);
              entry.liveTarget = liveTarget;
              for (const fid of liveTarget.frameIds) {
                entry.frameIds.add(fid);
              }

              // Align navigationSeq with any navigation sent via `rawPopupSession` while pending.
              liveTarget.syncNavigationSeq(entry.navigationSeq);
              entry.pendingNavigateUrl = null;

              const stillLoading = !liveTarget.isInitiallyLoaded && entry.state.isLoading;

              entry.screencast = deps.makeScreencastController(entry, liveTarget);
              entry.state = {
                ...entry.state,
                status: 'ready',
                devToolsTargetId: liveTarget.cdpTargetId,
                isLoading: stillLoading,
              };
              deps.broadcastState(entry);

              // Apply any viewer resize received while the popup was still pending.
              yield* deps.applyPendingResponsiveResize(entry);
              yield* deps.syncStreamingAndLifecycle(entry);

              if (entry.kind === 'durable' && entry.sessionId !== null) {
                durableSessionIdToNotify = entry.sessionId;
              }
            }),
          );

          if (durableSessionIdToNotify !== null) {
            yield* deps.publishSessionChanged(durableSessionIdToNotify);
          }
        }).pipe(
          Effect.ensuring(
            Effect.suspend(() => {
              const adopted = entry.popupAdoptedDeferred;
              entry.popupAdoptedDeferred = null;
              return adopted ? Deferred.succeed(adopted, undefined) : Effect.void;
            }),
          ),
        ),
        deps.serviceScope,
      );
    });

  const handlePopupAttached = (popup: HeldPopupInfo): Effect.Effect<void> =>
    Effect.gen(function* () {
      const immediate = matchSignalForPopup(popup);
      if (immediate !== null) {
        yield* executePopupDecision(popup, immediate);
        return;
      }

      // Wait up to 50 ms for the opener's `Page.windowOpen` or `Page.frameRequestedNavigation`
      // event (which can arrive slightly after `Target.attachedToTarget`).
      const deferred = yield* Deferred.make<OpenerPopupSignal | null>();
      const waiting: WaitingHeldPopup = { popup, deferred };
      waitingHeldPopups.add(waiting);

      yield* Effect.forkIn(
        Deferred.await(deferred).pipe(
          Effect.timeoutOrElse({
            duration: POPUP_GESTURE_MATCH_WINDOW,
            orElse: () => Effect.succeed<OpenerPopupSignal | null>(null),
          }),
          Effect.ensuring(
            Effect.sync(() => {
              waitingHeldPopups.delete(waiting);
            }),
          ),
          Effect.flatMap((matched) => executePopupDecision(popup, matched)),
        ),
        deps.serviceScope,
      );
    });

  return {
    recordOpenerSignal,
    handlePopupAttached,
    cancelPopupCommitFallback,
    publishPopupReadyIfNeeded,
  };
}
