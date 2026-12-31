import {
  DESKTOP_UPDATE_PROTOCOL_VERSION,
  type DesktopUpdateSnapshot,
} from '@isagi/shared/contracts';

export { DESKTOP_UPDATE_PROTOCOL_VERSION } from '@isagi/shared/contracts';
export type { DesktopUpdateSnapshot } from '@isagi/shared/contracts';

/**
 * Whether this page runs inside the desktop app. The desktop exposes its bridge only to the UI it loaded from its own
 * managed runtime, so a present bridge also means the runtime runs on this machine.
 */
export function hasDesktopHost(): boolean {
  return typeof window !== 'undefined' && typeof window.isagi === 'object' && window.isagi !== null;
}

/**
 * Host snapshots are monotonically revisioned so that subscribe-then-reconcile
 * is safe: the current-snapshot response may be older than a push that arrived
 * while it was in flight, and the greater revision always wins.
 */
export function reconcileRevision<T extends { readonly revision: number }>(
  current: T | null,
  next: T,
): T {
  return !current || next.revision > current.revision ? next : current;
}

export function canQuit(): boolean {
  return typeof window !== 'undefined' && typeof window.isagi?.quitApp === 'function';
}

export function requestQuit(): void {
  void window.isagi?.quitApp?.();
}

/** Listens for the desktop's DevTools shortcut. Outside the desktop there is none, and nothing happens. */
export function subscribeToggleDevTools(listener: () => void): () => void {
  return window.isagi?.subscribeToggleDevTools?.(listener) ?? (() => {});
}

/** Opens or closes the DevTools of Isagi's own window. */
export function toggleHostDevTools(): void {
  void invokeHostAction(window.isagi?.toggleHostDevTools);
}

/**
 * The desktop update capability. A hosted web build has no bridge at all and
 * renders no update chrome; an unpackaged desktop build has the bridge and
 * reports a real `disabled` snapshot with its real version, which is a different
 * fact and a different surface.
 */
export function hasDesktopUpdateHost(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.isagi?.getDesktopUpdate === 'function' &&
    typeof window.isagi.subscribeDesktopUpdate === 'function'
  );
}

export function subscribeDesktopUpdate(
  listener: (snapshot: DesktopUpdateSnapshot) => void,
): () => void {
  return (
    window.isagi?.subscribeDesktopUpdate?.((snapshot) => {
      if (snapshot.protocolVersion === DESKTOP_UPDATE_PROTOCOL_VERSION) listener(snapshot);
    }) ?? (() => {})
  );
}

/**
 * The update intents. Each resolves when the main process has finished the
 * operation, not when the message was accepted — `requestUpdateRestart` in
 * particular settles only once runtime activity has been read.
 */
export const desktopUpdateActions = {
  check: () => invokeHostAction(window.isagi?.checkForUpdates),
  download: () => invokeHostAction(window.isagi?.downloadUpdate),
  requestRestart: () => invokeHostAction(window.isagi?.requestUpdateRestart),
  confirmRestart: () => invokeHostAction(window.isagi?.confirmUpdateRestart),
  cancelRestart: () => invokeHostAction(window.isagi?.cancelUpdateRestart),
  openDownloadPage: () => invokeHostAction(window.isagi?.openUpdateDownloadPage),
} as const;

/**
 * A rejected intent is not a product state, because no intent reports its
 * outcome this way. Main owns the snapshot and every one of these actions
 * announces what it did there — including `openDownloadPage`, whose launch
 * failure is published as `openFailure` on the manual-install state rather than
 * returned here. So a rejection means the message itself did not survive, which
 * the renderer cannot describe and cannot act on; its only obligation is to stop
 * waiting. If an intent ever gains an outcome the snapshot cannot carry, it
 * needs its own typed result — not a loosening of this rule.
 */
function invokeHostAction(action: (() => Promise<void>) | undefined): Promise<void> {
  if (!action) return Promise.resolve();
  try {
    return action().catch(() => undefined);
  } catch {
    return Promise.resolve();
  }
}
