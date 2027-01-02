import type { Effect } from 'effect';

import type {
  BrowserAgentCursorAction,
  BrowserAgentCursorButton,
  BrowserControlMode,
  BrowserControlState,
  BrowserFailureReason,
  BrowserNavigationError,
  BrowserPageFocus,
  BrowserRuntimeStatus,
  BrowserStreamAgentCursorMessage,
  BrowserStreamClientMessage,
  BrowserTargetId,
  BrowserViewportState,
} from '@isagi/shared/contracts';

import type {
  OpenDialogState,
  OpenFileChooserState,
  OpenSelectMenuState,
  TrackedDownloadState,
} from './session/bridges.js';
import type { MotionDetailLevel } from './session/motion-detail.js';

export const DEFAULT_BROWSER_VIEWPORT: BrowserViewportState = Object.freeze({
  width: 1280,
  height: 800,
  deviceScaleFactor: 2,
  presetId: 'responsive',
  orientation: 'portrait',
  mobile: false,
});

export interface BrowserSessionRow {
  readonly id: number;
  readonly worktreeId: number;
  readonly lastUrl: string | null;
  readonly title: string | null;
  readonly profileId: string;
  readonly originArtifactKey: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export function durableTargetId(browserSessionId: number): BrowserTargetId {
  return `durable:${browserSessionId}`;
}

export function ephemeralTargetId(id: string): BrowserTargetId {
  return `ephemeral:${id}`;
}

export function parseDurableTargetId(targetId: string): number | null {
  const match = /^durable:([1-9][0-9]*)$/u.exec(targetId);
  if (!match) return null;
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

export function parseEphemeralTargetId(targetId: string): string | null {
  const match = /^ephemeral:([0-9a-f-]{8,64})$/iu.exec(targetId);
  return match?.[1] ?? null;
}

export type EphemeralOrigin = 'sidebar_preview' | 'pending_popup';

export type PopupEvent =
  | {
      readonly kind: 'popup_ready';
      readonly ephemeralTargetId: BrowserTargetId;
      readonly worktreeId: number;
      readonly url: string | null;
      readonly title: string | null;
    }
  | {
      readonly kind: 'popup_closed';
      readonly browserSessionId: number;
    };

/**
 * Redacts a URL for structured logs per program design §5.3:
 * never logs query strings, credentials, or local file paths.
 */
export function safeUrlForLog(url: string | null | undefined): string {
  if (!url) return 'blank';
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'file:') return 'file';
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.origin;
    return parsed.protocol.replace(/:$/u, '');
  } catch {
    return 'invalid';
  }
}

export interface BrowserLiveState {
  readonly status: BrowserRuntimeStatus;
  readonly url: string | null;
  readonly title: string | null;
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
  readonly isLoading: boolean;
  readonly devToolsTargetId: string | null;
  readonly debuggerPaused: boolean;
  readonly viewport: BrowserViewportState;
  readonly navigationError: BrowserNavigationError | null;
  readonly failureReason: BrowserFailureReason | null;
  readonly failureDiagnostic: string | null;
  readonly missingLibraries: readonly string[];
}

export interface BrowserViewerHandle {
  readonly id: string;
  readonly paused?: boolean | undefined;
  readonly maxWidth?: number | undefined;
  readonly maxHeight?: number | undefined;
  readonly quality?: number | undefined;
  readonly onFrame?: ((frame: { readonly data: Uint8Array }) => void) | undefined;
  readonly onClipboard?: ((text: string) => void) | undefined;
  readonly onSelectMenu?: ((menu: OpenSelectMenuState) => void) | undefined;
  readonly onSelectMenuClosed?: ((selectId: string) => void) | undefined;
  readonly onPageFocus?: ((focus: BrowserPageFocus | null) => void) | undefined;
  readonly onDialog?: ((dialog: OpenDialogState) => void) | undefined;
  readonly onDialogClosed?: ((dialogId: string) => void) | undefined;
  readonly onFileChooser?: ((chooser: OpenFileChooserState) => void) | undefined;
  readonly onFileChooserClosed?: ((chooserId: string) => void) | undefined;
  readonly onDownload?: ((download: TrackedDownloadState) => void) | undefined;
  readonly onPopupOpened?:
    | ((placement: {
        readonly worktreeId: number;
        readonly surfaceId: number;
        readonly paneId: number;
      }) => void)
    | undefined;
  readonly onState?:
    | ((state: BrowserLiveState, control?: BrowserControlState | null) => void)
    | undefined;
  readonly onAgentCursor?: ((cursor: BrowserStreamAgentCursorMessage) => void) | undefined;
  readonly onClose?: ((code: number, reason: string) => void) | undefined;
  readonly onError?:
    | ((error: {
        readonly code:
          | 'browser_unavailable'
          | 'browser_launch_failed'
          | 'browser_host_setup_required'
          | 'chromium_crashed';
        readonly reason: string;
        readonly missingLibraries: readonly string[];
        readonly diagnostic: string | null;
      }) => void)
    | undefined;
}

export interface BrowserViewerAttachment {
  readonly detach: Effect.Effect<void>;
  readonly setPaused: (paused: boolean) => Effect.Effect<void>;
  readonly setFrameCap: (maxWidth: number, maxHeight: number) => Effect.Effect<void>;
  /** How much detail this viewer's connection can take while the page moves. */
  readonly setMotionDetail: (level: MotionDetailLevel) => Effect.Effect<void>;
  readonly handleInput: (message: BrowserStreamClientMessage) => Effect.Effect<void>;
}

export interface AgentCdpCursorSample {
  readonly x: number;
  readonly y: number;
  readonly action: BrowserAgentCursorAction;
  readonly button: BrowserAgentCursorButton | null;
}

export type AttachEvictorResult =
  | { readonly attached: true }
  | { readonly attached: false; readonly closeCode: number; readonly closeReason: string };

export interface AgentCdpLease {
  readonly browserSessionId: number;
  readonly connectionId: string;
  readonly cdpTargetId: string;
  readonly chromiumWsEndpoint: string;
  /** Synchronously re-checks that `connectionId` still holds the slot, then attaches the eviction callback. */
  readonly attachEvictor: (evict: (code: number, reason: string) => void) => AttachEvictorResult;
  /** Idempotently marks departure when client closes (before upstream closes) so reconnects wait cleanly. */
  readonly beginDeparture: () => Effect.Effect<void>;
  /** Ignored unless `connectionId` is still the active non-departing holder. */
  readonly reportCursor: (sample: AgentCdpCursorSample | 'hidden') => void;
  /** Moves `leaseExpiresAtMs` to now + `AGENT_LEASE_MS`; ignored unless `connectionId` is active and non-departing. */
  readonly renew: () => void;
  /** Mirrors raw agent `Emulation.setDeviceMetricsOverride` params (`null` for clear) under `viewportLock`. */
  readonly mirrorAgentViewport: (rawParams: Record<string, unknown> | null) => Effect.Effect<void>;
  /**
   * Called strictly AFTER upstream Chromium WebSocket close (or 500 ms close bound, or immediately
   * if aborted before upstream opened). Runs unconditional post-departure restore (when target is
   * live), releases control only if `departing.endsControl`, and always completes `departing.done`.
   */
  readonly releaseAfterUpstreamClose: () => Effect.Effect<void>;
}

export type { BrowserControlMode, BrowserControlState };
