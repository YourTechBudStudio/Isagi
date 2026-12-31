import { Duration } from 'effect';

import type { BrowserStreamClientMessage } from '@isagi/shared/contracts';

import { isAllowedPopupUrl, isAllowedSidebarLoadInPlaceUrl } from './urls.js';

/** Maximum time to wait for a matching `Page.windowOpen` or `Page.frameRequestedNavigation` signal. */
export const POPUP_GESTURE_MATCH_WINDOW = Duration.millis(50);

/** Maximum time to wait for an adopted popup to commit before publishing `PopupReady` anyway. */
export const POPUP_COMMIT_FALLBACK_DELAY = Duration.seconds(2);

/** Idle expiry for ephemeral targets (sidebar previews and pending popups). */
export const EPHEMERAL_IDLE_EXPIRY = Duration.seconds(10);

/** Window within which a recorded opener gesture signal can match a popup arriving shortly after. */
export const POPUP_SIGNAL_TTL_MS = 250;

/** Window after a real modified/middle viewer click during which `frameRequestedNavigation` counts as a gesture. */
export const TRUSTED_POPUP_TRIGGER_TTL_MS = 2_000;

const POPUP_MODIFIER_MASK = 1 | 2 | 4 | 8; // Alt | Ctrl | Meta | Shift

/**
 * Returns true when a viewer input event can legitimately trigger a `newTab` / `newWindow`
 * `Page.frameRequestedNavigation` (middle-click, modified left-click, or modified Enter).
 */
export function isTrustedPopupInput(message: BrowserStreamClientMessage): boolean {
  if (message.type === 'mouse' && message.action === 'down') {
    if (message.button === 'middle') return true;
    if (message.button === 'left' && (message.modifiers & POPUP_MODIFIER_MASK) !== 0) return true;
  }
  if (
    message.type === 'key' &&
    message.action === 'down' &&
    message.key === 'Enter' &&
    (message.modifiers & POPUP_MODIFIER_MASK) !== 0
  ) {
    return true;
  }
  return false;
}

function normalizePopupUrl(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed === 'about:blank') return 'about:blank';
  try {
    return new URL(trimmed).href;
  } catch {
    return trimmed;
  }
}

/**
 * Single matcher shared by `matchSignalForPopup` and `recordOpenerSignal`.
 * When `openerId` is absent (e.g. modified clicks / `noopener`), requires normalized URL agreement
 * so concurrent pages cannot steal each other's signals.
 */
export function popupSignalMatchesPopup(
  popup: { readonly openerId: string | null; readonly initialUrl: string },
  signal: OpenerPopupSignal,
): boolean {
  if (popup.openerId !== null) {
    return signal.openerCdpTargetId === popup.openerId && signal.kind === 'window_open';
  }
  if (signal.kind !== 'frame_requested_navigation' && signal.kind !== 'window_open') {
    return false;
  }
  const popupUrl = normalizePopupUrl(popup.initialUrl);
  // Chromium creates modified-click and noopener popups at `""`/`about:blank` before starting
  // the navigation to `signal.url`; once a concrete initialUrl is present, require exact match.
  if (popupUrl === 'about:blank') {
    return true;
  }
  return popupUrl === normalizePopupUrl(signal.url);
}

export interface OpenerPopupSignal {
  readonly openerCdpTargetId: string;
  readonly kind: 'window_open' | 'frame_requested_navigation';
  readonly url: string;
  readonly userGesture: boolean;
  readonly createdAtMs: number;
}

export type PopupDecision =
  | {
      readonly action: 'discard';
      readonly reason: 'no_gesture' | 'scheme_not_allowed' | 'no_opener';
    }
  | { readonly action: 'load_in_place'; readonly openerCdpTargetId: string; readonly url: string }
  | {
      readonly action: 'adopt';
      readonly openerCdpTargetId: string;
      readonly url: string;
      readonly deliberateBlank: boolean;
    };

/**
 * Pure decision function for a held popup once its opener and gesture signal (if any) are resolved.
 */
export function decidePopup(input: {
  readonly openerCdpTargetId: string | null;
  readonly openerIsSidebar: boolean;
  readonly openerUrl: string | null;
  readonly popupInitialUrl: string;
  readonly signal: OpenerPopupSignal | null;
}): PopupDecision {
  const { openerCdpTargetId, openerIsSidebar, openerUrl, popupInitialUrl, signal } = input;

  if (!openerCdpTargetId) {
    return { action: 'discard', reason: 'no_opener' };
  }

  // Must have a real user gesture (`Page.windowOpen.userGesture === true` or a modified click
  // `Page.frameRequestedNavigation` with `newTab` / `newWindow`).
  if (!signal || !signal.userGesture) {
    return { action: 'discard', reason: 'no_gesture' };
  }

  const candidateUrl = signal.url || popupInitialUrl;

  if (openerIsSidebar) {
    if (!isAllowedSidebarLoadInPlaceUrl(candidateUrl, openerUrl)) {
      return { action: 'discard', reason: 'scheme_not_allowed' };
    }
    return {
      action: 'load_in_place',
      openerCdpTargetId,
      url: candidateUrl,
    };
  }

  if (!isAllowedPopupUrl(candidateUrl, openerUrl)) {
    return { action: 'discard', reason: 'scheme_not_allowed' };
  }

  const deliberateBlank =
    candidateUrl === '' ||
    candidateUrl === 'about:blank' ||
    (signal.kind === 'window_open' && (signal.url === '' || signal.url === 'about:blank'));

  return {
    action: 'adopt',
    openerCdpTargetId,
    url: candidateUrl,
    deliberateBlank,
  };
}
