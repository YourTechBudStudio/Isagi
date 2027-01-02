import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';

import {
  Clock,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  PubSub,
  Queue,
  Scope,
  Semaphore,
  Stream,
} from 'effect';

import {
  BROWSER_CDP_CLOSE_CODES,
  type BrowserControlMode,
  type BrowserControlState,
  type BrowserPageFocus,
  type BrowserSessionFacts,
  type BrowserStreamAgentCursorMessage,
  type BrowserStreamClientMessage,
  type BrowserTargetId,
  type BrowserViewportState,
  type CreateEphemeralBrowserInput,
  type ReleaseBrowserControlOutput,
  type RespondBrowserControlRequestOutput,
  type SetBrowserDevicePresetInput,
  type TakeBrowserControlOutput,
} from '@isagi/shared/contracts';

import { InternalEvents } from '../../platform/events/index.js';
import type { DatabaseError, RuntimeDrizzleDatabase } from '../../platform/persistence/index.js';
import {
  BrowserCdpUnauthorized,
  BrowserControlHeldByAgent,
  BrowserControlHeldByHuman,
  BrowserHostSetupRequired,
  BrowserLaunchFailed,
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
  type AgentCdpCursorSample,
  type AgentCdpLease,
  type AttachEvictorResult,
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
import {
  AGENT_DEPARTURE_WAIT_TIMEOUT_MS,
  createPaneControlStore,
  HUMAN_IDLE_TIMEOUT_MS,
  isDeliberateKey,
  POPUP_ADOPTION_WAIT_TIMEOUT_MS,
  type ActiveAgentCdpHandle,
  type BrowserControlRequestDomainEvent,
  type BrowserControlRequestFinalEvent,
  type DepartingAgentCdp,
  type PaneControlRecord,
  type PendingControlRequest,
} from './control.js';
import { createDownloadTracker } from './download-tracker.js';
import { BrowserDownloadsStore } from './downloads-gc.js';
import { deviceKind } from './emulation.js';
import { COARSEST_MOTION_DETAIL, type MotionDetailLevel } from './motion-detail.js';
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
  MAX_FRAME_HEIGHT,
  MAX_FRAME_WIDTH,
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
  left: boolean;
  maxWidth: number | null;
  maxHeight: number | null;
  lastCssWidth: number | null;
  lastCssHeight: number | null;
  quality: number;
  motionDetail: MotionDetailLevel;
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
  pageFocus: BrowserPageFocus | null;
  readonly downloads: Map<string, TrackedDownloadState>;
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
  idleExpiryFiber: Fiber.Fiber<void, never> | null;
  pendingPersistFiber: Fiber.Fiber<void, never> | null;
  pendingPatch: { readonly lastUrl?: string | null; readonly title?: string | null } | null;
  pendingResizeFiber: Fiber.Fiber<void, never> | null;
  /** Unclamped viewport set by an active agent CDP session; overrides viewer projection & screencast only. */
  agentViewportOverride: BrowserViewportState | null;
  lastAgentCursor: BrowserStreamAgentCursorMessage | null;
  cursorClickSeq: number;
  pendingCoalescedCursor: BrowserStreamAgentCursorMessage | null;
  cursorCoalesceFiber: Fiber.Fiber<void, never> | null;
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
  | { readonly kind: 'downloads_expired'; readonly downloadIds: readonly string[] }
  | {
      readonly kind: 'agent_lease_renew';
      readonly sessionId: number;
      readonly connectionId: string;
    }
  | {
      readonly kind: 'agent_cursor_coalesce';
      readonly entry: TargetEntry;
      readonly sessionId: number;
      readonly connectionId: string;
    };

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
    options?: { readonly initialControl?: BrowserControlMode },
  ) => Effect.Effect<{ readonly rebound: boolean }>;
  readonly initializeControl: (
    sessionId: number,
    initialMode: BrowserControlMode,
  ) => Effect.Effect<BrowserControlState>;
  readonly ensureLiveTarget: (
    sessionId: number,
  ) => Effect.Effect<void, BrowserDomainError | DatabaseError>;
  readonly controlStateForSession: (sessionId: number) => Effect.Effect<BrowserControlState>;
  readonly cdpEndpointForSession: (
    sessionId: number,
  ) => Effect.Effect<
    { readonly path: string; readonly token: string },
    BrowserRejected | DatabaseError
  >;
  readonly takeControl: (
    sessionId: number,
  ) => Effect.Effect<TakeBrowserControlOutput, BrowserRejected | DatabaseError>;
  readonly releaseControl: (
    sessionId: number,
    actor: 'human' | 'agent',
  ) => Effect.Effect<
    ReleaseBrowserControlOutput,
    BrowserRejected | BrowserControlHeldByHuman | BrowserControlHeldByAgent | DatabaseError
  >;
  readonly requestControl: (
    sessionId: number,
    timeoutSeconds: number,
  ) => Effect.Effect<
    Stream.Stream<BrowserControlRequestDomainEvent>,
    BrowserRejected | BrowserControlHeldByAgent | DatabaseError
  >;
  readonly respondControlRequest: (
    sessionId: number,
    requestId: string,
    decision: 'allow' | 'deny',
  ) => Effect.Effect<RespondBrowserControlRequestOutput, BrowserRejected | DatabaseError>;
  readonly acquireAgentCdpLease: (
    sessionId: number,
    token: string,
  ) => Effect.Effect<
    AgentCdpLease,
    | BrowserDomainError
    | BrowserControlHeldByHuman
    | BrowserControlHeldByAgent
    | BrowserCdpUnauthorized
    | DatabaseError
  >;
  readonly navigate: (
    targetId: BrowserTargetId,
    rawUrl: string,
  ) => Effect.Effect<
    { readonly url: string },
    BrowserRejected | BrowserControlHeldByAgent | DatabaseError
  >;
  readonly goBack: (
    targetId: BrowserTargetId,
  ) => Effect.Effect<{ readonly navigated: boolean }, BrowserRejected | BrowserControlHeldByAgent>;
  readonly goForward: (
    targetId: BrowserTargetId,
  ) => Effect.Effect<{ readonly navigated: boolean }, BrowserRejected | BrowserControlHeldByAgent>;
  readonly reload: (
    targetId: BrowserTargetId,
    hard: boolean,
  ) => Effect.Effect<{ readonly reloaded: boolean }, BrowserRejected | BrowserControlHeldByAgent>;
  readonly restartTarget: (
    targetId: BrowserTargetId,
  ) => Effect.Effect<
    { readonly restarted: boolean },
    BrowserDomainError | BrowserControlHeldByAgent | DatabaseError
  >;
  /**
   * Applies a device preset, a custom size or `responsive` to a live page, for every viewer. Never
   * saved: losing the window resets it. Rejects a page with no live window.
   */
  readonly setDevicePreset: (
    targetId: BrowserTargetId,
    input: SetBrowserDevicePresetInput,
  ) => Effect.Effect<BrowserViewportState, BrowserRejected | BrowserControlHeldByAgent>;
  readonly uploadFiles: (
    targetId: BrowserTargetId,
    chooserId: string,
    files: readonly ParsedUploadFile[],
  ) => Effect.Effect<
    { readonly acceptedCount: number },
    BrowserRejected | BrowserControlHeldByAgent
  >;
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

export interface BrowserServiceOptions {
  readonly agentLeaseMs?: number | undefined;
}

const make = Effect.fnUntraced(function* (serviceOptions?: BrowserServiceOptions) {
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
  const controlStore = createPaneControlStore(serviceScope, serviceOptions);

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

  const effectiveViewport = (entry: TargetEntry): BrowserViewportState =>
    entry.agentViewportOverride ?? entry.state.viewport;

  const projectedState = (entry: TargetEntry): BrowserLiveState =>
    entry.agentViewportOverride
      ? { ...entry.state, viewport: entry.agentViewportOverride }
      : entry.state;

  const projectedControl = (entry: TargetEntry): BrowserControlState | null =>
    entry.kind === 'durable' && entry.sessionId !== null
      ? controlStore.project(entry.sessionId)
      : null;

  const isAgentControlled = (entry: TargetEntry): boolean =>
    entry.kind === 'durable' &&
    entry.sessionId !== null &&
    controlStore.getMode(entry.sessionId) === 'agent';

  const broadcastState = (entry: TargetEntry) => {
    const state = projectedState(entry);
    const control = projectedControl(entry);
    notifyViewers(entry.viewers, (v) => v.onState?.(state, control));
  };
  const broadcastAgentCursor = (entry: TargetEntry, cursor: BrowserStreamAgentCursorMessage) =>
    notifyViewers(entry.viewers, (v) => v.onAgentCursor?.(cursor));
  const clearAgentCursor = (entry: TargetEntry | undefined): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (!entry) return;
      const fiber = entry.cursorCoalesceFiber;
      entry.cursorCoalesceFiber = null;
      entry.pendingCoalescedCursor = null;
      if (fiber) {
        yield* Effect.ignore(Fiber.interrupt(fiber));
      }
      if (entry.lastAgentCursor?.visible) {
        const hidden: BrowserStreamAgentCursorMessage = {
          ...entry.lastAgentCursor,
          visible: false,
        };
        entry.lastAgentCursor = hidden;
        broadcastAgentCursor(entry, hidden);
      }
    });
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
    left: false,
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
    motionDetail: 0,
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
    const viewport = effectiveViewport(entry);
    const baseMaxWidth = Math.min(
      MAX_FRAME_WIDTH,
      Math.max(1, Math.round(viewport.width * RENDER_SCALE)),
    );
    const baseMaxHeight = Math.min(
      MAX_FRAME_HEIGHT,
      Math.max(1, Math.round(viewport.height * RENDER_SCALE)),
    );
    const unpaused = activeUnpausedViewers(entry);

    // A device keeps its exact 2x frames however small a viewer draws it (§4.4).
    const honorsCaps = viewport.presetId === 'responsive';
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
      maxWidth: hasCap
        ? Math.min(MAX_FRAME_WIDTH, Math.max(1, Math.min(baseMaxWidth, cappedWidth)))
        : baseMaxWidth,
      maxHeight: hasCap
        ? Math.min(MAX_FRAME_HEIGHT, Math.max(1, Math.min(baseMaxHeight, cappedHeight)))
        : baseMaxHeight,
      quality,
    };
  };

  /** All viewers share one capture, so like its size this follows the most capable: a slow viewer never blurs another's. */
  const sharpestMotionDetail = (entry: TargetEntry): MotionDetailLevel => {
    const viewers = activeUnpausedViewers(entry);
    return viewers.reduce<MotionDetailLevel>(
      (level, viewer) => (viewer.motionDetail < level ? viewer.motionDetail : level),
      viewers.length > 0 ? COARSEST_MOTION_DETAIL : 0,
    );
  };

  const makeScreencastController = (
    entry: TargetEntry,
    liveTarget: LiveBrowserTarget,
  ): ScreencastController =>
    createScreencastController(serviceScope, liveTarget, (frame) => {
      for (const viewer of entry.viewers.values()) {
        if (viewer.paused || !viewer.handle.onFrame) continue;
        try {
          viewer.handle.onFrame(frame);
        } catch {
          // isolate viewer callback errors
        }
      }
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
          viewer.onFrame?.({ data: cached });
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
        yield* entry.screencast.setMotionDetail(sharpestMotionDetail(entry));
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
          hasAgentControl: controlStore.getMode(entry.sessionId) === 'agent',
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
      yield* clearAgentCursor(entry);
      if (entry.popupAdoptedDeferred) {
        const adopted = entry.popupAdoptedDeferred;
        entry.popupAdoptedDeferred = null;
        yield* Deferred.succeed(adopted, undefined);
      }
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
    readonly openerControlMode?: BrowserControlMode | null;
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
    pageFocus: null,
    openFileChooser: null,
    downloads: new Map(),
    openedAsPopup: input.openedAsPopup === true,
    closingByUs: false,
    destroyedByPage: false,
    popupClosedPublished: false,
    openerCdpTargetId: input.openerCdpTargetId ?? null,
    openerControlMode: input.openerControlMode ?? null,
    triggeringViewerId: input.triggeringViewerId ?? null,
    popupReadyPublished: false,
    attachmentReceived: false,
    pendingCdpTargetId: null,
    pendingNavigateUrl: null,
    rawPopupErrorText: null,
    rawPopupSession: null,
    popupAdoptedDeferred: null,
    closeRawPopup: null,
    unsubscribeRawPopupDialog: null,
    unsubscribeRawPopupNetwork: null,
    popupCommitFallbackFiber: null,
    idleExpiryFiber: null,
    pendingPersistFiber: null,
    pendingPatch: null,
    pendingResizeFiber: null,
    agentViewportOverride: null,
    lastAgentCursor: null,
    cursorClickSeq: 0,
    pendingCoalescedCursor: null,
    cursorCoalesceFiber: null,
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

      const control = controlStore.project(sessionId);
      for (const viewer of toNotify.values()) {
        try {
          viewer.onState?.(projectedState(entry), control);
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
      if (isAgentControlled(entry)) return;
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
              entry.state.viewport.presetId !== 'responsive' ||
              isAgentControlled(entry)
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
    getOpenerControlMode: (opener) =>
      opener.kind === 'durable' && opener.sessionId !== null
        ? controlStore.getMode(opener.sessionId)
        : 'unclaimed',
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
        openerControlMode: input.openerControlMode,
        triggeringViewerId: input.triggeringViewerId,
      });
      entry.pendingCdpTargetId = input.pendingCdpTargetId;
      entry.rawPopupSession = input.rawPopupSession;
      entry.popupAdoptedDeferred = input.popupAdoptedDeferred;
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

    if (message.kind === 'agent_lease_renew') {
      return controlStore.renewLease(message.sessionId, message.connectionId);
    }

    if (message.kind === 'agent_cursor_coalesce') {
      return Effect.gen(function* () {
        const { entry, sessionId, connectionId } = message;
        if (entry.cursorCoalesceFiber !== null) return;
        const fiber = yield* Effect.sleep(Duration.millis(16)).pipe(
          Effect.andThen(
            Effect.sync(() => {
              entry.cursorCoalesceFiber = null;
              const pending = entry.pendingCoalescedCursor;
              entry.pendingCoalescedCursor = null;
              if (!pending) return;
              if (!controlStore.isActiveNonDeparting(sessionId, connectionId)) return;
              entry.lastAgentCursor = pending;
              broadcastAgentCursor(entry, pending);
            }),
          ),
          Effect.forkIn(serviceScope),
        );
        entry.cursorCoalesceFiber = fiber;
      });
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
          entry.agentViewportOverride = null;
          yield* clearAgentCursor(entry);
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
          if (entry.sessionId !== null) {
            const record = controlStore.get(entry.sessionId);
            if (record && record.mode === 'agent') {
              const { evictFn } = controlStore.stampAndPrepareEvict(
                record,
                BROWSER_CDP_CLOSE_CODES.TERMINAL_ERROR,
                'chromium_crashed',
              );
              record.activeAgentCdp = null;
              const dep = record.departing;
              record.departing = null;
              yield* controlStore.toUnclaimed(record);
              if (evictFn) evictFn();
              if (dep) yield* Deferred.succeed(dep.done, undefined);
            }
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
          const control = projectedControl(entry);
          for (const viewer of [...entry.viewers.values()]) {
            try {
              viewer.handle.onState?.(projectedState(entry), control);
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

      if (event.kind === 'page_focus') {
        entry.pageFocus = event.focus;
        notifyViewers(entry.viewers, (v) => v.onPageFocus?.(event.focus));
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
      yield* controlStore.disposeAll(BROWSER_CDP_CLOSE_CODES.RUNTIME_SHUTDOWN, 'runtime_shutdown');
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

  const failIfAgentControlled = (
    sessionId: number,
  ): Effect.Effect<void, BrowserControlHeldByAgent> =>
    Effect.suspend(() => {
      if (controlStore.getMode(sessionId) !== 'agent') return Effect.void;
      return Effect.fail(
        new BrowserControlHeldByAgent({
          browserSessionId: sessionId,
          leaseExpiresAt: controlStore.project(sessionId).leaseExpiresAt,
        }),
      );
    });

  const publishControlChanged = (sessionId: number): Effect.Effect<void> =>
    Effect.gen(function* () {
      const entry = durableTargets.get(sessionId);
      if (entry) broadcastState(entry);
      yield* eventBus.publish({
        type: 'browser_session_changed',
        browserSessionId: sessionId,
      });
    });

  const onHumanIdleExpired = (sessionId: number): Effect.Effect<void> =>
    withDurableLock(
      sessionId,
      Effect.gen(function* () {
        const record = controlStore.get(sessionId);
        if (!record || record.mode !== 'human' || record.idleExpiresAtMs === null) return;
        const now = yield* Clock.currentTimeMillis;
        if (now < record.idleExpiresAtMs) {
          yield* controlStore.startIdleTimer(record, onHumanIdleExpired);
          return;
        }
        yield* releaseHumanControlLocked(record);
      }),
    );

  const onAgentLeaseExpired = (sessionId: number): Effect.Effect<void> =>
    withDurableLock(
      sessionId,
      Effect.gen(function* () {
        const record = controlStore.get(sessionId);
        if (
          !record ||
          record.mode !== 'agent' ||
          record.agentSubState !== 'leased' ||
          record.leaseExpiresAtMs === null
        ) {
          return;
        }
        const now = yield* Clock.currentTimeMillis;
        if (now < record.leaseExpiresAtMs) {
          yield* controlStore.startLeaseTimer(record, onAgentLeaseExpired);
          return;
        }
        yield* endAgentControlLocked(
          record,
          BROWSER_CDP_CLOSE_CODES.LEASE_EXPIRED,
          'BROWSER_CONTROL_LEASE_EXPIRED',
        );
      }),
    );

  const claimHumanInputLocked = (
    sessionId: number,
  ): Effect.Effect<void, BrowserControlHeldByAgent> =>
    Effect.gen(function* () {
      const record = controlStore.getOrCreate(sessionId);
      if (record.mode === 'agent') {
        return yield* new BrowserControlHeldByAgent({
          browserSessionId: sessionId,
          leaseExpiresAt: controlStore.project(sessionId).leaseExpiresAt,
        });
      }
      if (record.mode === 'human') {
        const now = yield* Clock.currentTimeMillis;
        record.idleExpiresAtMs = now + HUMAN_IDLE_TIMEOUT_MS;
        return;
      }
      yield* controlStore.toHuman(record, onHumanIdleExpired);
      yield* publishControlChanged(sessionId);
    });

  const claimHumanInput = (sessionId: number): Effect.Effect<void, BrowserControlHeldByAgent> =>
    withDurableLock(sessionId, claimHumanInputLocked(sessionId));

  const assertNotAgentControlled = (
    sessionId: number,
  ): Effect.Effect<void, BrowserControlHeldByAgent> =>
    withDurableLock(sessionId, failIfAgentControlled(sessionId));

  const forkAgentStartBoot = (
    sessionId: number,
    settledDeferred?: Deferred.Deferred<BrowserControlRequestFinalEvent>,
  ): Effect.Effect<void> =>
    Effect.forkIn(
      ensureLiveTarget(sessionId).pipe(
        Effect.onExit((exit) => {
          if (!settledDeferred) return Effect.void;
          return withDurableLock(
            sessionId,
            Effect.gen(function* () {
              const record = controlStore.get(sessionId);
              if (Exit.isSuccess(exit)) {
                if (!record) {
                  yield* Deferred.succeed(settledDeferred, {
                    type: 'failed',
                    error: new BrowserRejected({
                      reason: 'target_not_found',
                      message: `Browser session ${sessionId} was closed.`,
                      browserSessionId: sessionId,
                    }),
                  });
                } else {
                  yield* Deferred.succeed(settledDeferred, {
                    type: 'granted',
                    control: controlStore.project(sessionId),
                  });
                }
                return;
              }
              const err = exit.cause.reasons.find((r) => r._tag === 'Fail')?.error;
              const domainError: BrowserDomainError =
                err instanceof BrowserRejected ||
                err instanceof BrowserUnavailable ||
                err instanceof BrowserLaunchFailed ||
                err instanceof BrowserHostSetupRequired
                  ? err
                  : new BrowserLaunchFailed({
                      reason: 'launch_failed',
                      diagnostic: 'Browser failed to start for agent control.',
                      browserSessionId: sessionId,
                    });
              yield* Deferred.succeed(settledDeferred, {
                type: 'failed',
                error: domainError,
              });
            }),
          );
        }),
        Effect.ignore,
      ),
      serviceScope,
    ).pipe(Effect.asVoid);

  const grantAgentControlLocked = (
    record: PaneControlRecord,
    settledDeferred?: Deferred.Deferred<BrowserControlRequestFinalEvent>,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const entry = durableTargets.get(record.sessionId);
      if (entry) {
        yield* cancelPendingResize(entry);
      }
      if (entry?.liveTarget) {
        yield* controlStore.startAgentLease(record, onAgentLeaseExpired);
        yield* publishControlChanged(record.sessionId);
        if (settledDeferred) {
          yield* Deferred.succeed(settledDeferred, {
            type: 'granted',
            control: controlStore.project(record.sessionId),
          });
        }
        return;
      }
      yield* controlStore.toAgentStarting(record);
      yield* publishControlChanged(record.sessionId);
      yield* forkAgentStartBoot(record.sessionId, settledDeferred);
    });

  const releaseHumanControlLocked = (record: PaneControlRecord): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (record.mode !== 'human') return;

      const pending = record.pendingRequest;
      if (pending) {
        record.pendingRequest = null;
        yield* controlStore.cancelPendingRequestTimer(pending);
        yield* grantAgentControlLocked(record, pending.settled);
        return;
      }

      yield* controlStore.toUnclaimed(record);
      yield* publishControlChanged(record.sessionId);
    });

  const endAgentControlLocked = (
    record: PaneControlRecord,
    closeCode: number,
    closeReason: string,
  ): Effect.Effect<DepartingAgentCdp | null> =>
    Effect.gen(function* () {
      yield* controlStore.cancelLeaseTimer(record);
      const entry = durableTargets.get(record.sessionId);
      yield* clearAgentCursor(entry);

      if (record.activeAgentCdp && record.activeAgentCdp.evict !== null) {
        const { evictFn, departing } = controlStore.stampAndPrepareEvict(
          record,
          closeCode,
          closeReason,
          { startDepartureIfAttached: true, endsControl: true },
        );
        if (evictFn) evictFn();
        return departing;
      }

      if (record.departing !== null) {
        record.departing.endsControl = true;
        return record.departing;
      }

      if (record.activeAgentCdp) {
        controlStore.stampAndPrepareEvict(record, closeCode, closeReason);
        record.activeAgentCdp = null;
      }
      yield* controlStore.toUnclaimed(record);
      yield* publishControlChanged(record.sessionId);
      if (entry) {
        yield* applyPendingResponsiveResize(entry);
        yield* syncStreamingAndLifecycle(entry);
      }
      return null;
    });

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
        if (isAgentControlled(entry) || entry.state.viewport.presetId !== 'responsive') {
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
                  !entry.liveTarget ||
                  isAgentControlled(entry)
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
                      entry.liveTarget !== targetToResize ||
                      isAgentControlled(entry)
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

    const setMotionDetail = (level: MotionDetailLevel) =>
      withCurrentLock(
        (entry) =>
          Effect.suspend(() => {
            const viewerEntry = entry.viewers.get(viewerId);
            if (!viewerEntry || viewerEntry.motionDetail === level) return Effect.void;
            viewerEntry.motionDetail = level;
            return entry.screencast?.setMotionDetail(sharpestMotionDetail(entry)) ?? Effect.void;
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

        if (message.type === 'leave') {
          viewerEntry.left = true;
          if (entry.kind !== 'durable' || entry.sessionId === null) return;
          const sessionId = entry.sessionId;
          yield* Effect.uninterruptible(
            withDurableLock(
              sessionId,
              Effect.gen(function* () {
                const latest = durableTargets.get(sessionId);
                if (!latest) return;
                for (const otherId of latest.viewers.keys()) {
                  if (otherId !== viewerId) return;
                }
                const record = controlStore.get(sessionId);
                if (!record || record.mode !== 'human') return;
                yield* releaseHumanControlLocked(record);
              }),
            ),
          );
          return;
        }

        if (viewerEntry.left) return;

        const agentControlled = isAgentControlled(entry);

        if (message.type === 'resize') {
          const clamped = clampViewportDimensions(message.width, message.height);
          viewerEntry.lastCssWidth = clamped.width;
          viewerEntry.lastCssHeight = clamped.height;
          // A resume sent just before this may still be waiting for the lock.
          if (viewerEntry.paused) yield* withCurrentLock(() => Effect.void, undefined);
          if (viewerEntry.paused || resolveEntry() !== entry || isAgentControlled(entry)) return;
          entry.lastActiveViewerId = viewerId;
          if (entry.liveTarget) {
            yield* scheduleResponsiveResize(entry, clamped.width, clamped.height);
          }
          return;
        }

        if (agentControlled) return;

        // Allow answering an early popup dialog even while Playwright is still waiting on it.
        if (
          message.type === 'dialogReply' &&
          !entry.liveTarget &&
          entry.rawPopupSession &&
          entry.openDialog?.dialogId === message.dialogId
        ) {
          if (entry.kind === 'durable' && entry.sessionId !== null) {
            const allowed = yield* claimHumanInput(entry.sessionId).pipe(
              Effect.as(true),
              Effect.catchTag('BrowserControlHeldByAgent', () => Effect.succeed(false)),
            );
            if (!allowed) return;
          }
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

        if (!entry.liveTarget) return;

        if (viewerEntry.paused) return;

        const isDeliberate =
          (message.type === 'mouse' && message.action !== 'move') ||
          message.type === 'wheel' ||
          (message.type === 'key' && isDeliberateKey(message)) ||
          message.type === 'insertText' ||
          message.type === 'dialogReply' ||
          message.type === 'selectReply' ||
          message.type === 'fileChooserCancel';
        if (entry.kind === 'durable' && entry.sessionId !== null) {
          if (isDeliberate) {
            const allowed = yield* claimHumanInput(entry.sessionId).pipe(
              Effect.as(true),
              Effect.catchTag('BrowserControlHeldByAgent', () => Effect.succeed(false)),
            );
            if (!allowed) return;
          } else if (message.type === 'mouse' || message.type === 'key') {
            const allowed = yield* assertNotAgentControlled(entry.sessionId).pipe(
              Effect.as(true),
              Effect.catchTag('BrowserControlHeldByAgent', () => Effect.succeed(false)),
            );
            if (!allowed) return;
          }
        }

        if (entry.state.status === 'frozen') {
          yield* withEntryLock(entry, thawEntryIfFrozen(entry));
        }

        const liveTarget = entry.liveTarget;
        if (!liveTarget) return;
        if (entry.screencast) yield* entry.screencast.noteInput();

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

    return { detach, setPaused, setFrameCap, setMotionDetail, handleInput };
  };

  const ensureDurableTargetBooted = <A>(
    sessionId: number,
    options: {
      readonly acceptPendingPopup: boolean;
      readonly underLock: (
        entry: TargetEntry,
      ) => Effect.Effect<A, BrowserDomainError | DatabaseError>;
      readonly onFailureViewer?: BrowserViewerHandle;
    },
  ): Effect.Effect<A, BrowserDomainError | DatabaseError> =>
    Effect.gen(function* () {
      const targetId = durableTargetId(sessionId);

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
              browserSessionId: sessionId,
            });
          }
          yield* withDurableLock(
            sessionId,
            recordTargetFailure(sessionId, row, failure, options.onFailureViewer),
          );
          return yield* failure;
        }
      }

      for (let attempt = 0; attempt < 2; attempt += 1) {
        const step = yield* withDurableLock(
          sessionId,
          Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const existing = durableTargets.get(sessionId);
              if (existing?.liveTarget) {
                const value = yield* options.underLock(existing);
                return { kind: 'done' as const, value };
              }
              if (existing?.rawPopupSession) {
                if (options.acceptPendingPopup) {
                  const value = yield* options.underLock(existing);
                  return { kind: 'done' as const, value };
                }
                return {
                  kind: 'wait_popup' as const,
                  deferred: existing.popupAdoptedDeferred,
                };
              }

              const row = yield* restore(repository.findById(sessionId));
              if (!row) {
                return yield* new BrowserRejected({
                  reason: 'target_not_found',
                  message: `Browser session ${sessionId} was not found.`,
                  targetId,
                  browserSessionId: sessionId,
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
                  yield* recordTargetFailure(
                    sessionId,
                    row,
                    targetResult.failure,
                    options.onFailureViewer,
                  );
                  return yield* targetResult.failure;
                }
                const liveTarget = targetResult.success;

                const stillPresent = yield* restore(repository.findById(sessionId));
                if (!stillPresent) {
                  return yield* new BrowserRejected({
                    reason: 'target_not_found',
                    message: `Browser session ${sessionId} was deleted during launch.`,
                    targetId,
                    browserSessionId: sessionId,
                  });
                }

                entry.liveTarget = liveTarget;
                entry.state = initialLiveState(
                  stillPresent.lastUrl,
                  stillPresent.title,
                  liveTarget.cdpTargetId,
                );
                entry.screencast = makeScreencastController(entry, liveTarget);
                durableTargets.set(sessionId, entry);
                published = true;

                const value = yield* options.underLock(entry);

                yield* eventBus.publish({
                  type: 'browser_session_changed',
                  browserSessionId: sessionId,
                });

                if (stillPresent.lastUrl && entry.liveTarget) {
                  yield* forkTargetNavigation(entry, entry.liveTarget, stillPresent.lastUrl);
                }

                return { kind: 'done' as const, value };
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

        if (step.kind === 'done') {
          return step.value;
        }
        if (attempt === 0 && step.deferred) {
          yield* Deferred.await(step.deferred).pipe(
            Effect.timeoutOption(Duration.millis(POPUP_ADOPTION_WAIT_TIMEOUT_MS)),
          );
          continue;
        }
        return yield* new BrowserLaunchFailed({
          reason: 'target_create_failed',
          diagnostic: 'Pending popup target did not finish adopting in time.',
          browserSessionId: sessionId,
          status: 503,
        });
      }

      return yield* new BrowserLaunchFailed({
        reason: 'target_create_failed',
        diagnostic: 'Pending popup target did not finish adopting in time.',
        browserSessionId: sessionId,
        status: 503,
      });
    });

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
            viewer.onState?.(projectedState(entry), null);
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

    return yield* ensureDurableTargetBooted(sessionId, {
      acceptPendingPopup: true,
      onFailureViewer: viewer,
      underLock: (entry) =>
        Effect.gen(function* () {
          const wasActive = entry.screencast?.isActive === true;
          const hadViewers = entry.viewers.size > 0;
          entry.viewers.set(viewer.id, viewerEntry);
          if (!hadViewers && !viewerEntry.paused) {
            entry.lastActiveViewerId = viewer.id;
          }
          try {
            viewer.onState?.(projectedState(entry), projectedControl(entry));
            if (entry.lastAgentCursor?.visible && isAgentControlled(entry)) {
              viewer.onAgentCursor?.(entry.lastAgentCursor);
            }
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
    });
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
    return yield* createEphemeral({
      worktreeId: input.worktreeId,
      url,
      origin: 'sidebar_preview',
    });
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
  )(function* (targetId, row, options) {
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

          const initialControl: BrowserControlMode =
            options?.initialControl ??
            (entry.openedAsPopup && entry.openerControlMode === 'human' ? 'human' : 'unclaimed');
          yield* initializeControlLocked(row.id, initialControl);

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

  const initializeControlLocked = (
    sessionId: number,
    initialMode: BrowserControlMode,
  ): Effect.Effect<BrowserControlState> =>
    Effect.gen(function* () {
      const record = controlStore.getOrCreate(sessionId);
      if (initialMode === 'human') {
        yield* controlStore.toHuman(record, onHumanIdleExpired);
      } else if (initialMode === 'agent') {
        yield* controlStore.toAgentStarting(record);
      } else {
        yield* controlStore.toUnclaimed(record);
      }
      return controlStore.project(sessionId);
    });

  const initializeControl: BrowserServiceShape['initializeControl'] = Effect.fn(
    'BrowserService.initializeControl',
  )(function* (sessionId, initialMode) {
    return yield* withDurableLock(sessionId, initializeControlLocked(sessionId, initialMode));
  });

  const ensureLiveTarget: BrowserServiceShape['ensureLiveTarget'] = Effect.fn(
    'BrowserService.ensureLiveTarget',
  )(function* (sessionId) {
    return yield* ensureDurableTargetBooted(sessionId, {
      acceptPendingPopup: false,
      underLock: () => Effect.void,
    }).pipe(
      Effect.onExit((exit) =>
        withDurableLock(
          sessionId,
          Effect.gen(function* () {
            const record = controlStore.get(sessionId);
            if (!record || record.mode !== 'agent' || record.agentSubState !== 'starting') return;
            if (Exit.isSuccess(exit)) {
              yield* controlStore.startAgentLease(record, onAgentLeaseExpired);
              yield* publishControlChanged(sessionId);
            } else {
              yield* controlStore.toUnclaimed(record);
              yield* publishControlChanged(sessionId);
            }
          }),
        ),
      ),
    );
  });

  const controlStateForSession: BrowserServiceShape['controlStateForSession'] = (sessionId) =>
    Effect.sync(() => controlStore.project(sessionId));

  const cdpEndpointForSession: BrowserServiceShape['cdpEndpointForSession'] = Effect.fn(
    'BrowserService.cdpEndpointForSession',
  )(function* (sessionId) {
    const row = yield* repository.findById(sessionId);
    if (!row) {
      return yield* new BrowserRejected({
        reason: 'target_not_found',
        message: `Browser session ${sessionId} was not found.`,
        browserSessionId: sessionId,
      });
    }
    const record = controlStore.getOrCreate(sessionId);
    return {
      path: `/api/browsers/${sessionId}/cdp`,
      token: record.cdpToken,
    };
  });

  const takeControl: BrowserServiceShape['takeControl'] = Effect.fn('BrowserService.takeControl')(
    function* (sessionId) {
      const preCheck = controlStore.get(sessionId);
      if (preCheck?.mode === 'agent' && preCheck.agentSubState === 'starting') {
        return yield* new BrowserRejected({
          reason: 'browser_starting',
          message: 'Cannot change browser control while the browser is starting.',
          browserSessionId: sessionId,
        });
      }
      return yield* withDurableLock(
        sessionId,
        Effect.gen(function* () {
          const row = yield* repository.findById(sessionId);
          if (!row) {
            return yield* new BrowserRejected({
              reason: 'target_not_found',
              message: `Browser session ${sessionId} was not found.`,
              browserSessionId: sessionId,
            });
          }
          const record = controlStore.getOrCreate(sessionId);
          if (record.mode === 'agent' && record.agentSubState === 'starting') {
            return yield* new BrowserRejected({
              reason: 'browser_starting',
              message: 'Cannot change browser control while the browser is starting.',
              browserSessionId: sessionId,
            });
          }

          const wasAgent = record.mode === 'agent';
          const entry = durableTargets.get(sessionId);

          // Control is moving to `human`, so any in-flight departure from a prior agent release
          // must no longer flip a later agent back to `unclaimed` when its upstream closes.
          if (record.departing !== null) {
            record.departing.endsControl = false;
          }

          const { evictFn } = controlStore.stampAndPrepareEvict(
            record,
            BROWSER_CDP_CLOSE_CODES.CONTROL_REVOKED,
            'BROWSER_CONTROL_HELD_BY_HUMAN',
            { startDepartureIfAttached: true, endsControl: false },
          );
          record.activeAgentCdp = null;
          yield* clearAgentCursor(entry);

          const pending = record.pendingRequest;
          record.pendingRequest = null;
          yield* controlStore.toHuman(record, onHumanIdleExpired);
          yield* publishControlChanged(sessionId);

          if (pending) {
            yield* controlStore.cancelPendingRequestTimer(pending);
            yield* Deferred.succeed(pending.settled, {
              type: 'denied',
              control: controlStore.project(sessionId),
            });
          }

          if (evictFn) {
            evictFn();
          } else if (wasAgent && entry) {
            yield* applyPendingResponsiveResize(entry);
            yield* syncStreamingAndLifecycle(entry);
          }

          return {
            browserSessionId: sessionId,
            control: controlStore.project(sessionId),
          } satisfies TakeBrowserControlOutput;
        }),
      );
    },
  );

  const releaseControl: BrowserServiceShape['releaseControl'] = Effect.fn(
    'BrowserService.releaseControl',
  )(function* (sessionId, actor) {
    const preCheck = controlStore.get(sessionId);
    if (preCheck?.mode === 'agent' && preCheck.agentSubState === 'starting') {
      return yield* new BrowserRejected({
        reason: 'browser_starting',
        message: 'Cannot change browser control while the browser is starting.',
        browserSessionId: sessionId,
      });
    }
    const step = yield* withDurableLock(
      sessionId,
      Effect.gen(function* () {
        const row = yield* repository.findById(sessionId);
        if (!row) {
          return yield* new BrowserRejected({
            reason: 'target_not_found',
            message: `Browser session ${sessionId} was not found.`,
            browserSessionId: sessionId,
          });
        }
        const record = controlStore.getOrCreate(sessionId);
        if (record.mode === 'agent' && record.agentSubState === 'starting') {
          return yield* new BrowserRejected({
            reason: 'browser_starting',
            message: 'Cannot change browser control while the browser is starting.',
            browserSessionId: sessionId,
          });
        }

        if (actor === 'human') {
          if (record.mode === 'agent') {
            return yield* new BrowserControlHeldByAgent({
              browserSessionId: sessionId,
              leaseExpiresAt: controlStore.project(sessionId).leaseExpiresAt,
            });
          }
          if (record.mode === 'unclaimed') {
            return { released: false, departing: null as DepartingAgentCdp | null };
          }
          yield* releaseHumanControlLocked(record);
          return { released: true, departing: null as DepartingAgentCdp | null };
        }

        // actor === 'agent'
        if (record.mode === 'human') {
          return yield* new BrowserControlHeldByHuman({
            browserSessionId: sessionId,
            idleExpiresAt: controlStore.project(sessionId).idleExpiresAt!,
          });
        }
        if (record.mode === 'unclaimed') {
          return { released: false, departing: null as DepartingAgentCdp | null };
        }
        const departing = yield* endAgentControlLocked(
          record,
          BROWSER_CDP_CLOSE_CODES.CONTROL_RELEASED,
          'control_released',
        );
        return { released: true, departing };
      }),
    );

    if (step.departing !== null) {
      yield* Deferred.await(step.departing.done).pipe(
        Effect.timeoutOption(Duration.millis(AGENT_DEPARTURE_WAIT_TIMEOUT_MS)),
      );
    }

    return {
      browserSessionId: sessionId,
      released: step.released,
      control: controlStore.project(sessionId),
    } satisfies ReleaseBrowserControlOutput;
  });

  const requestControl: BrowserServiceShape['requestControl'] = Effect.fn(
    'BrowserService.requestControl',
  )(function* (sessionId, timeoutSeconds) {
    // Pre-stream validation: refusals return normal HTTP 400/423 JSON envelopes before 200 SSE.
    yield* withDurableLock(
      sessionId,
      Effect.gen(function* () {
        const row = yield* repository.findById(sessionId);
        if (!row) {
          return yield* new BrowserRejected({
            reason: 'target_not_found',
            message: `Browser session ${sessionId} was not found.`,
            browserSessionId: sessionId,
          });
        }
        const record = controlStore.get(sessionId);
        if (record?.mode === 'agent') {
          return yield* new BrowserControlHeldByAgent({
            browserSessionId: sessionId,
            leaseExpiresAt: controlStore.project(sessionId).leaseExpiresAt,
          });
        }
        if (record?.mode === 'human' && record.pendingRequest !== null) {
          return yield* new BrowserRejected({
            reason: 'control_request_pending',
            message: 'Another control request is already pending for this browser.',
            browserSessionId: sessionId,
          });
        }
      }),
    );

    type AcquiredRequest =
      | { readonly kind: 'immediate'; readonly event: BrowserControlRequestFinalEvent }
      | {
          readonly kind: 'granting';
          readonly settled: Deferred.Deferred<BrowserControlRequestFinalEvent>;
        }
      | {
          readonly kind: 'pending';
          readonly requestId: string;
          readonly pendingEvent: Extract<
            BrowserControlRequestDomainEvent,
            { readonly type: 'pending' }
          >;
          readonly settled: Deferred.Deferred<BrowserControlRequestFinalEvent>;
        };

    return Stream.unwrap(
      Effect.gen(function* () {
        const acquired = yield* Effect.acquireRelease(
          withDurableLock(
            sessionId,
            Effect.gen(function* (): Effect.fn.Return<AcquiredRequest, never> {
              const row = yield* repository
                .findById(sessionId)
                .pipe(Effect.catch(() => Effect.succeed(null)));
              if (!row) {
                return {
                  kind: 'immediate',
                  event: {
                    type: 'failed',
                    error: new BrowserRejected({
                      reason: 'target_not_found',
                      message: `Browser session ${sessionId} was not found.`,
                      browserSessionId: sessionId,
                    }),
                  },
                };
              }
              const record = controlStore.getOrCreate(sessionId);
              if (record.mode === 'agent') {
                return {
                  kind: 'immediate',
                  event: {
                    type: 'failed',
                    error: new BrowserControlHeldByAgent({
                      browserSessionId: sessionId,
                      leaseExpiresAt: controlStore.project(sessionId).leaseExpiresAt,
                    }),
                  },
                };
              }
              if (record.mode === 'human') {
                if (record.pendingRequest !== null) {
                  return {
                    kind: 'immediate',
                    event: {
                      type: 'failed',
                      error: new BrowserRejected({
                        reason: 'control_request_pending',
                        message: 'Another control request is already pending for this browser.',
                        browserSessionId: sessionId,
                      }),
                    },
                  };
                }
                const requestId = randomUUID();
                const now = yield* Clock.currentTimeMillis;
                const expiresAtMs = now + timeoutSeconds * 1_000;
                const settled = yield* Deferred.make<BrowserControlRequestFinalEvent>();
                const pending: PendingControlRequest = {
                  requestId,
                  requestedAtMs: now,
                  expiresAtMs,
                  timerFiber: null,
                  settled,
                };
                const timerFiber = yield* Effect.sleep(Duration.seconds(timeoutSeconds)).pipe(
                  Effect.andThen(
                    withDurableLock(
                      sessionId,
                      Effect.gen(function* () {
                        const current = controlStore.get(sessionId);
                        if (!current || current.pendingRequest?.requestId !== requestId) return;
                        current.pendingRequest = null;
                        pending.timerFiber = null;
                        yield* publishControlChanged(sessionId);
                        yield* Deferred.succeed(settled, {
                          type: 'timeout',
                          control: controlStore.project(sessionId),
                        });
                      }),
                    ),
                  ),
                  Effect.forkIn(serviceScope),
                );
                pending.timerFiber = timerFiber;
                record.pendingRequest = pending;
                yield* publishControlChanged(sessionId);
                return {
                  kind: 'pending',
                  requestId,
                  pendingEvent: {
                    type: 'pending',
                    requestId,
                    expiresAt: new Date(expiresAtMs).toISOString(),
                    control: controlStore.project(sessionId),
                  },
                  settled,
                };
              }

              // mode === 'unclaimed'
              const settled = yield* Deferred.make<BrowserControlRequestFinalEvent>();
              yield* grantAgentControlLocked(record, settled);
              return { kind: 'granting', settled };
            }),
          ),
          (result) => {
            if (result.kind !== 'pending') return Effect.void;
            return withDurableLock(
              sessionId,
              Effect.gen(function* () {
                const record = controlStore.get(sessionId);
                if (!record || record.pendingRequest?.requestId !== result.requestId) return;
                const withdrawn = record.pendingRequest;
                record.pendingRequest = null;
                yield* controlStore.cancelPendingRequestTimer(withdrawn);
                yield* publishControlChanged(sessionId);
              }),
            );
          },
        );

        if (acquired.kind === 'immediate') {
          return Stream.make(acquired.event);
        }
        if (acquired.kind === 'granting') {
          return Stream.fromEffect(Deferred.await(acquired.settled));
        }
        const pendingItem: BrowserControlRequestDomainEvent = acquired.pendingEvent;
        return Stream.make(pendingItem).pipe(
          Stream.concat(Stream.fromEffect(Deferred.await(acquired.settled))),
        );
      }),
    );
  });

  const respondControlRequest: BrowserServiceShape['respondControlRequest'] = Effect.fn(
    'BrowserService.respondControlRequest',
  )(function* (sessionId, requestId, decision) {
    return yield* withDurableLock(
      sessionId,
      Effect.gen(function* () {
        const row = yield* repository.findById(sessionId);
        if (!row) {
          return yield* new BrowserRejected({
            reason: 'target_not_found',
            message: `Browser session ${sessionId} was not found.`,
            browserSessionId: sessionId,
          });
        }
        const record = controlStore.get(sessionId);
        const pending = record?.pendingRequest;
        if (!record || record.mode !== 'human' || !pending || pending.requestId !== requestId) {
          return {
            applied: false,
            control: controlStore.project(sessionId),
          } satisfies RespondBrowserControlRequestOutput;
        }

        record.pendingRequest = null;
        yield* controlStore.cancelPendingRequestTimer(pending);

        if (decision === 'deny') {
          const now = yield* Clock.currentTimeMillis;
          record.idleExpiresAtMs = now + HUMAN_IDLE_TIMEOUT_MS;
          yield* publishControlChanged(sessionId);
          yield* Deferred.succeed(pending.settled, {
            type: 'denied',
            control: controlStore.project(sessionId),
          });
          return {
            applied: true,
            control: controlStore.project(sessionId),
          } satisfies RespondBrowserControlRequestOutput;
        }

        // decision === 'allow'
        yield* controlStore.cancelIdleTimer(record);
        record.idleExpiresAtMs = null;
        yield* grantAgentControlLocked(record, pending.settled);
        return {
          applied: true,
          control: controlStore.project(sessionId),
        } satisfies RespondBrowserControlRequestOutput;
      }),
    );
  });

  const normalizeAgentViewportOverride = (
    entry: TargetEntry,
    rawParams: Record<string, unknown> | null,
  ): BrowserViewportState | null => {
    if (rawParams === null) return null;
    const rawW =
      typeof rawParams.width === 'number' && Number.isFinite(rawParams.width)
        ? Math.round(rawParams.width)
        : 0;
    const rawH =
      typeof rawParams.height === 'number' && Number.isFinite(rawParams.height)
        ? Math.round(rawParams.height)
        : 0;
    if (rawW === 0 && rawH === 0) return null;
    const current = effectiveViewport(entry);
    const width = rawW === 0 ? current.width : rawW;
    const height = rawH === 0 ? current.height : rawH;
    if (width <= 0 || height <= 0) return null;
    const rawScale = rawParams.deviceScaleFactor;
    const deviceScaleFactor =
      typeof rawScale === 'number' && Number.isFinite(rawScale) && rawScale > 0
        ? rawScale
        : entry.state.viewport.deviceScaleFactor;
    const mobile = rawParams.mobile === true;
    const screenOrientation = rawParams.screenOrientation as
      | { readonly type?: unknown }
      | undefined;
    const orientation =
      typeof screenOrientation?.type === 'string' &&
      screenOrientation.type.toLowerCase().startsWith('landscape')
        ? 'landscape'
        : typeof screenOrientation?.type === 'string' &&
            screenOrientation.type.toLowerCase().startsWith('portrait')
          ? 'portrait'
          : width > height
            ? 'landscape'
            : 'portrait';
    return {
      width,
      height,
      deviceScaleFactor,
      presetId: 'responsive',
      orientation,
      mobile,
    };
  };

  const acquireAgentCdpLease: BrowserServiceShape['acquireAgentCdpLease'] = Effect.fn(
    'BrowserService.acquireAgentCdpLease',
  )(function* (sessionId, token) {
    const preCheck = controlStore.get(sessionId);
    if (preCheck?.mode === 'agent' && preCheck.agentSubState === 'starting') {
      if (!controlStore.verifyToken(sessionId, token)) {
        return yield* new BrowserCdpUnauthorized({ browserSessionId: sessionId });
      }
      return yield* new BrowserControlHeldByAgent({
        browserSessionId: sessionId,
        leaseExpiresAt: null,
      });
    }
    // Step 1: Authenticate BEFORE waiting on `departing`.
    const initialDeparture = yield* withDurableLock(
      sessionId,
      Effect.gen(function* () {
        const row = yield* repository.findById(sessionId);
        if (!row) {
          return yield* new BrowserRejected({
            reason: 'target_not_found',
            message: `Browser session ${sessionId} was not found.`,
            browserSessionId: sessionId,
          });
        }
        if (!controlStore.verifyToken(sessionId, token)) {
          return yield* new BrowserCdpUnauthorized({ browserSessionId: sessionId });
        }
        return controlStore.get(sessionId)?.departing ?? null;
      }),
    );

    // Step 2: Wait once for ongoing departure (up to 2 s).
    if (initialDeparture !== null) {
      yield* Deferred.await(initialDeparture.done).pipe(
        Effect.timeoutOption(Duration.millis(AGENT_DEPARTURE_WAIT_TIMEOUT_MS)),
      );
    }

    // Step 3 & 4: Reserve slot atomically, thaw if frozen, re-check ownership & wsEndpoint.
    const admitted = yield* withDurableLock(
      sessionId,
      Effect.gen(function* () {
        const row = yield* repository.findById(sessionId);
        if (!row) {
          return yield* new BrowserRejected({
            reason: 'target_not_found',
            message: `Browser session ${sessionId} was not found.`,
            browserSessionId: sessionId,
          });
        }
        const record = controlStore.getOrCreate(sessionId);
        if (record.departing !== null) {
          return yield* new BrowserControlHeldByAgent({
            browserSessionId: sessionId,
            leaseExpiresAt: controlStore.project(sessionId).leaseExpiresAt,
          });
        }
        if (record.mode === 'human') {
          return yield* new BrowserControlHeldByHuman({
            browserSessionId: sessionId,
            idleExpiresAt: controlStore.project(sessionId).idleExpiresAt!,
          });
        }
        if (
          record.mode === 'agent' &&
          (record.agentSubState === 'starting' || record.activeAgentCdp !== null)
        ) {
          return yield* new BrowserControlHeldByAgent({
            browserSessionId: sessionId,
            leaseExpiresAt: controlStore.project(sessionId).leaseExpiresAt,
          });
        }

        const entry = durableTargets.get(sessionId);
        if (!entry?.liveTarget) {
          return yield* new BrowserRejected({
            reason: 'browser_not_running',
            message: 'Browser is not running for this pane.',
            browserSessionId: sessionId,
          });
        }

        const connectionId = randomUUID();
        const slot: ActiveAgentCdpHandle = { connectionId, evict: null, evicted: null };
        record.activeAgentCdp = slot;
        yield* cancelPendingResize(entry);

        let startedLeaseHere = false;
        if (record.mode === 'unclaimed') {
          startedLeaseHere = true;
          yield* controlStore.startAgentLease(record, onAgentLeaseExpired);
          yield* publishControlChanged(sessionId);
        }

        const rollbackSlot = Effect.gen(function* () {
          if (record.activeAgentCdp?.connectionId === connectionId) {
            record.activeAgentCdp = null;
          }
          if (startedLeaseHere && record.mode === 'agent' && record.agentSubState === 'leased') {
            yield* controlStore.toUnclaimed(record);
            yield* publishControlChanged(sessionId);
            const currentEntry = durableTargets.get(sessionId);
            if (currentEntry) {
              yield* applyPendingResponsiveResize(currentEntry);
              yield* syncStreamingAndLifecycle(currentEntry);
            }
          }
        });

        return yield* Effect.gen(function* () {
          if (entry.state.status === 'frozen') {
            yield* thawEntryIfFrozen(entry);
          }

          if (record.activeAgentCdp?.connectionId !== connectionId) {
            const currentMode = controlStore.getMode(sessionId);
            if (currentMode === 'human') {
              return yield* new BrowserControlHeldByHuman({
                browserSessionId: sessionId,
                idleExpiresAt: controlStore.project(sessionId).idleExpiresAt!,
              });
            }
            if (currentMode === 'agent') {
              return yield* new BrowserControlHeldByAgent({
                browserSessionId: sessionId,
                leaseExpiresAt: controlStore.project(sessionId).leaseExpiresAt,
              });
            }
            return yield* new BrowserUnavailable({
              diagnostic: 'Agent CDP slot was superseded during admission.',
              browserSessionId: sessionId,
            });
          }

          const latestEntry = durableTargets.get(sessionId);
          if (!latestEntry?.liveTarget) {
            return yield* new BrowserRejected({
              reason: 'browser_not_running',
              message: 'Browser is not running for this pane.',
              browserSessionId: sessionId,
            });
          }

          const chromiumWsEndpoint = yield* driver.wsEndpoint;
          if (!chromiumWsEndpoint) {
            return yield* new BrowserUnavailable({
              diagnostic: 'Chromium is not running.',
              browserSessionId: sessionId,
            });
          }

          return {
            connectionId,
            slot,
            cdpTargetId: latestEntry.liveTarget.cdpTargetId,
            chromiumWsEndpoint,
            startedLeaseHere,
          };
        }).pipe(Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : rollbackSlot)));
      }),
    );

    const {
      connectionId,
      slot: admittedSlot,
      cdpTargetId,
      chromiumWsEndpoint,
      startedLeaseHere,
    } = admitted;
    let evictorAttached = false;

    const attachEvictor = (evict: (code: number, reason: string) => void): AttachEvictorResult => {
      if (admittedSlot.evicted !== null) {
        return {
          attached: false,
          closeCode: admittedSlot.evicted.code,
          closeReason: admittedSlot.evicted.reason,
        };
      }
      const record = controlStore.get(sessionId);
      const slot = record?.activeAgentCdp;
      if (!record || !slot || slot.connectionId !== connectionId) {
        if (record?.mode === 'human') {
          return {
            attached: false,
            closeCode: BROWSER_CDP_CLOSE_CODES.CONTROL_REVOKED,
            closeReason: 'BROWSER_CONTROL_HELD_BY_HUMAN',
          };
        }
        return {
          attached: false,
          closeCode: BROWSER_CDP_CLOSE_CODES.TARGET_CLOSED,
          closeReason: 'target_closed',
        };
      }
      slot.evict = evict;
      evictorAttached = true;
      return { attached: true };
    };

    const beginDeparture = (): Effect.Effect<void> =>
      withDurableLock(
        sessionId,
        Effect.gen(function* () {
          const record = controlStore.get(sessionId);
          if (!record) return;
          if (record.activeAgentCdp?.connectionId === connectionId) {
            controlStore.beginDepartureLocked(record, connectionId, false);
          }
          yield* clearAgentCursor(durableTargets.get(sessionId));
        }),
      );

    const reportCursor = (sample: AgentCdpCursorSample | 'hidden'): void => {
      if (!controlStore.isActiveNonDeparting(sessionId, connectionId)) return;
      const entry = durableTargets.get(sessionId);
      if (!entry) return;
      if (sample === 'hidden') {
        entry.pendingCoalescedCursor = null;
        if (entry.lastAgentCursor?.visible) {
          const hidden: BrowserStreamAgentCursorMessage = {
            ...entry.lastAgentCursor,
            visible: false,
          };
          entry.lastAgentCursor = hidden;
          broadcastAgentCursor(entry, hidden);
        }
        return;
      }
      if (sample.action === 'down' || sample.action === 'up') {
        if (sample.action === 'down') {
          entry.cursorClickSeq += 1;
        }
        entry.pendingCoalescedCursor = null;
        const msg: BrowserStreamAgentCursorMessage = {
          type: 'agentCursor',
          visible: true,
          x: sample.x,
          y: sample.y,
          action: sample.action,
          button: sample.button,
          clickSeq: entry.cursorClickSeq,
        };
        entry.lastAgentCursor = msg;
        broadcastAgentCursor(entry, msg);
        return;
      }
      const msg: BrowserStreamAgentCursorMessage = {
        type: 'agentCursor',
        visible: true,
        x: sample.x,
        y: sample.y,
        action: sample.action,
        button: null,
        clickSeq: entry.cursorClickSeq,
      };
      entry.pendingCoalescedCursor = msg;
      Queue.offerUnsafe(eventQueue, {
        kind: 'agent_cursor_coalesce',
        entry,
        sessionId,
        connectionId,
      });
    };

    const renew = (): void => {
      if (!controlStore.isActiveNonDeparting(sessionId, connectionId)) return;
      Queue.offerUnsafe(eventQueue, { kind: 'agent_lease_renew', sessionId, connectionId });
    };

    const mirrorAgentViewport = (rawParams: Record<string, unknown> | null): Effect.Effect<void> =>
      Effect.gen(function* () {
        const entry = durableTargets.get(sessionId);
        if (!entry?.liveTarget) return;
        yield* entry.viewportLock.withPermits(1)(
          Effect.gen(function* () {
            if (!controlStore.isActiveNonDeparting(sessionId, connectionId)) return;
            const liveTarget = entry.liveTarget;
            if (!liveTarget || durableTargets.get(sessionId) !== entry) return;
            const normalized = normalizeAgentViewportOverride(entry, rawParams);
            const mirrorTarget = rawParams === null || normalized === null ? null : rawParams;
            yield* liveTarget.mirrorAgentDeviceMetrics(mirrorTarget);
            yield* withDurableLock(
              sessionId,
              Effect.gen(function* () {
                if (!controlStore.isActiveNonDeparting(sessionId, connectionId)) return;
                if (durableTargets.get(sessionId) !== entry) return;
                entry.agentViewportOverride = normalized;
                broadcastState(entry);
                if (entry.screencast && activeUnpausedViewers(entry).length > 0) {
                  yield* entry.screencast.start(computeScreencastConfig(entry), {
                    restart: true,
                  });
                }
              }),
            );
          }),
        );
      });

    const releaseAfterUpstreamClose = (): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (!evictorAttached) {
          // Aborted after admission before any upstream socket opened: nothing to restore on
          // Chromium, and if this admission started the lease, return the pane to `unclaimed`.
          return;
        }
        const entry = durableTargets.get(sessionId);
        if (entry?.liveTarget) {
          yield* entry.viewportLock.withPermits(1)(
            Effect.gen(function* () {
              if (durableTargets.get(sessionId) !== entry || !entry.liveTarget) return;
              entry.agentViewportOverride = null;
              if (entry.state.viewport.presetId === 'responsive') {
                const desired = responsiveSizeFor(entry);
                entry.state = {
                  ...entry.state,
                  viewport: {
                    ...entry.state.viewport,
                    width: desired.width,
                    height: desired.height,
                  },
                };
              }
              yield* entry.liveTarget.restoreDeviceState(entry.state.viewport, {
                focused: entry.state.status !== 'frozen',
              });
            }),
          );
        }
      }).pipe(
        Effect.ensuring(
          withDurableLock(
            sessionId,
            Effect.gen(function* () {
              const entry = durableTargets.get(sessionId);
              if (entry) {
                entry.agentViewportOverride = null;
                yield* clearAgentCursor(entry);
              }
              const record = controlStore.get(sessionId);
              let depToComplete: DepartingAgentCdp | null = null;
              if (record) {
                const stillOwned = record.activeAgentCdp?.connectionId === connectionId;
                if (stillOwned) {
                  record.activeAgentCdp = null;
                }
                if (record.departing?.connectionId === connectionId) {
                  depToComplete = record.departing;
                  record.departing = null;
                }
                const shouldEndControl =
                  (depToComplete?.endsControl === true && record.mode === 'agent') ||
                  (!evictorAttached &&
                    stillOwned &&
                    startedLeaseHere &&
                    record.mode === 'agent' &&
                    record.agentSubState === 'leased');
                if (shouldEndControl) {
                  yield* controlStore.toUnclaimed(record);
                }
                yield* publishControlChanged(sessionId);
                if (!evictorAttached && shouldEndControl && entry) {
                  yield* applyPendingResponsiveResize(entry);
                }
              }
              if (entry?.liveTarget) {
                if (entry.screencast && activeUnpausedViewers(entry).length > 0) {
                  yield* entry.screencast.start(computeScreencastConfig(entry), {
                    restart: true,
                  });
                } else {
                  yield* syncStreamingAndLifecycle(entry);
                }
              }
              if (depToComplete) {
                yield* Deferred.succeed(depToComplete.done, undefined);
              }
            }),
          ),
        ),
      );

    return {
      browserSessionId: sessionId,
      connectionId,
      cdpTargetId,
      chromiumWsEndpoint,
      attachEvictor,
      beginDeparture,
      reportCursor,
      renew,
      mirrorAgentViewport,
      releaseAfterUpstreamClose,
    } satisfies AgentCdpLease;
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
          yield* failIfAgentControlled(sessionId);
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
            yield* claimHumanInputLocked(sessionId);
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

          yield* claimHumanInputLocked(sessionId);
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
      const durableId = parseDurableTargetId(targetId);
      const entry = lookupEntryByTargetId(targetId);
      if (!entry) {
        if (durableId !== null) yield* failIfAgentControlled(durableId);
        if (durableId === null && parseEphemeralTargetId(targetId) === null) {
          return yield* new BrowserRejected({
            reason: 'target_not_found',
            message: `Unknown browser target ${targetId}.`,
            targetId,
          });
        }
        return { navigated: false };
      }
      if (!entry.liveTarget) {
        if (durableId !== null) yield* failIfAgentControlled(durableId);
        return { navigated: false };
      }
      if (durableId !== null) {
        yield* claimHumanInput(durableId);
      }
      if (entry.state.status === 'frozen') {
        yield* withEntryLock(entry, thawEntryIfFrozen(entry));
      }
      const navigated = yield* entry.liveTarget.goBack();
      return { navigated };
    },
  );

  const goForward: BrowserServiceShape['goForward'] = Effect.fn('BrowserService.goForward')(
    function* (targetId) {
      const durableId = parseDurableTargetId(targetId);
      const entry = lookupEntryByTargetId(targetId);
      if (!entry) {
        if (durableId !== null) yield* failIfAgentControlled(durableId);
        if (durableId === null && parseEphemeralTargetId(targetId) === null) {
          return yield* new BrowserRejected({
            reason: 'target_not_found',
            message: `Unknown browser target ${targetId}.`,
            targetId,
          });
        }
        return { navigated: false };
      }
      if (!entry.liveTarget) {
        if (durableId !== null) yield* failIfAgentControlled(durableId);
        return { navigated: false };
      }
      if (durableId !== null) {
        yield* claimHumanInput(durableId);
      }
      if (entry.state.status === 'frozen') {
        yield* withEntryLock(entry, thawEntryIfFrozen(entry));
      }
      const navigated = yield* entry.liveTarget.goForward();
      return { navigated };
    },
  );

  const reload: BrowserServiceShape['reload'] = Effect.fn('BrowserService.reload')(
    function* (targetId, hard) {
      const durableId = parseDurableTargetId(targetId);
      const entry = lookupEntryByTargetId(targetId);
      if (!entry) {
        if (durableId !== null) yield* failIfAgentControlled(durableId);
        if (durableId === null && parseEphemeralTargetId(targetId) === null) {
          return yield* new BrowserRejected({
            reason: 'target_not_found',
            message: `Unknown browser target ${targetId}.`,
            targetId,
          });
        }
        return { reloaded: false };
      }
      if (durableId !== null) {
        yield* claimHumanInput(durableId);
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
    yield* failIfAgentControlled(sessionId);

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
          yield* claimHumanInputLocked(sessionId);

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
    yield* failIfAgentControlled(sessionId);
    const entry = durableTargets.get(sessionId);
    if (!entry?.liveTarget) return yield* notLive;

    return yield* entry.viewportLock.withPermits(1)(
      Effect.uninterruptible(
        Effect.gen(function* () {
          // Claim human control BEFORE mutating page metrics so losing a race with an agent
          // fails with 423 without changing Chromium's viewport.
          yield* claimHumanInput(sessionId);
          const target = entry.liveTarget;
          if (!target || durableTargets.get(sessionId) !== entry) return yield* notLive;
          yield* cancelPendingResize(entry);
          const kindBefore = deviceKind(entry.state.viewport);
          const viewport = presetViewport(input, responsiveSizeFor(entry));
          yield* target.setViewport(viewport);
          return yield* withDurableLock(
            sessionId,
            Effect.gen(function* () {
              yield* failIfAgentControlled(sessionId);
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
      const durableId = parseDurableTargetId(targetId);
      const entry = lookupEntryByTargetId(targetId);
      if (!entry?.liveTarget) {
        if (durableId !== null) yield* failIfAgentControlled(durableId);
        return yield* new BrowserRejected({
          reason: 'target_not_found',
          message: `Browser target ${targetId} was not found.`,
          targetId,
        });
      }
      if (durableId !== null) {
        yield* claimHumanInput(durableId);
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
        if (entry.sessionId !== null && !isAgentControlled(entry)) {
          yield* claimHumanInputLocked(entry.sessionId).pipe(Effect.ignore);
        }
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
          yield* controlStore.deleteRecord(
            sessionId,
            BROWSER_CDP_CLOSE_CODES.TARGET_CLOSED,
            'target_closed',
          );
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
        rows.map((row) => {
          const entry = durableTargets.get(row.id);
          return deriveBrowserSessionFacts(
            row,
            entry ? projectedState(entry) : null,
            controlStore.project(row.id),
          );
        }),
      ),
    insertInTransaction: (db, input) => repository.insertInTransaction(db, input),
    validateUserUrl: (rawUrl) => canonicalizeUserBrowserUrl(rawUrl),
    attachViewer,
    createEphemeral,
    createArtifactPreview,
    findSidebarPreview,
    closeEphemeral,
    rebindEphemeralToDurable,
    initializeControl,
    ensureLiveTarget,
    controlStateForSession,
    cdpEndpointForSession,
    takeControl,
    releaseControl,
    requestControl,
    respondControlRequest,
    acquireAgentCdpLease,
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
  static readonly layerNoDeps = Layer.effect(BrowserService, make());
  static readonly layerNoDepsWith = (options: BrowserServiceOptions) =>
    Layer.effect(BrowserService, make(options));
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
