import type { DeviceKind } from './emulation.js';

interface DocumentRequest {
  /** The device the document was fetched as, which decided the page the site served. */
  kind: DeviceKind;
  sent: boolean;
  /** Reloading a document that answered a form submission would submit the form again. */
  resubmits: boolean;
  readonly isReload: boolean;
}

export interface DeviceReload {
  readonly setKind: (kind: DeviceKind) => void;
  /**
   * Reloads the document if it was fetched as another kind of device. While a navigation is in flight the decision
   * waits for it, because reloading would cancel it.
   */
  readonly request: () => void;
  readonly navigationStarted: (loaderId: string, navigationType: string | undefined) => void;
  /** `kind` is what the request really said, or `null` when its user agent is not ours. */
  readonly requestSent: (
    loaderId: string,
    request: { readonly method: string; readonly kind: DeviceKind | null },
  ) => void;
  readonly responseReceived: (
    loaderId: string,
    response: { readonly url: string; readonly fromCache: boolean },
  ) => void;
  /**
   * Reloads a document that arrives as another kind of device: one that was on its way during a change, or one that
   * Back or Forward took from the cache. `url` is `null` when Chromium shows its own error page.
   */
  readonly committed: (loaderId: string | null, url: string | null) => void;
  readonly requestCanceled: (loaderId: string) => void;
  readonly loadingStopped: () => void;
  /** Acts on a waiting request once nothing is in flight. */
  readonly settle: () => void;
}

const MAX_TRACKED_REQUESTS = 32;
const MAX_TRACKED_URLS = 256;

function isReloadable(url: string): boolean {
  return /^(?:https?|file):/iu.test(url);
}

/** Sets the newest entry, dropping the oldest beyond `limit`. */
function setBounded<V>(map: Map<string, V>, key: string, value: V, limit: number): void {
  map.delete(key);
  map.set(key, value);
  if (map.size <= limit) return;
  const oldest = map.keys().next().value;
  if (oldest !== undefined) map.delete(oldest);
}

/** Decides when a device change reloads the page, from the main frame's navigation events. */
export function createDeviceReload(options: {
  readonly kind: DeviceKind;
  /** The document already loaded when tracking starts. */
  readonly initial: {
    readonly loaderId: string | null;
    readonly url: string | null;
  };
  /** Whether a request made before tracking started submitted a form. */
  readonly wasSubmitted: (loaderId: string) => boolean;
  readonly isUserNavigationPending: () => boolean;
  readonly reload: () => void;
}): DeviceReload {
  let kind = options.kind;
  let waiting = false;
  let inFlight: string | null = null;
  let lastReloadedAs: DeviceKind | null = null;
  const requests = new Map<string, DocumentRequest>();
  /** The device each address was last fetched as, which a cached response still belongs to. */
  const fetchedAs = new Map<string, DeviceKind>();
  const untracked = (loaderId: string | null): DocumentRequest => ({
    kind,
    sent: true,
    resubmits: loaderId !== null && options.wasSubmitted(loaderId),
    isReload: false,
  });
  // `null` when there is nothing a reload would fetch again.
  let document: DocumentRequest | null = null;
  if (options.initial.url !== null && isReloadable(options.initial.url)) {
    document = untracked(options.initial.loaderId);
    if (!document.resubmits) fetchedAs.set(options.initial.url, kind);
  }

  const settle = () => {
    if (!waiting || inFlight !== null || options.isUserNavigationPending()) return;
    waiting = false;
    if (!document || document.kind === kind || document.resubmits) return;
    lastReloadedAs = kind;
    options.reload();
  };

  return {
    setKind: (next) => {
      kind = next;
    },
    request: () => {
      waiting = true;
      settle();
    },
    navigationStarted: (loaderId, navigationType) => {
      if (navigationType === 'sameDocument' || navigationType === 'historySameDocument') return;
      inFlight = loaderId;
      const request = {
        kind,
        sent: false,
        resubmits: navigationType === 'restoreWithPost',
        isReload: navigationType === 'reload' || navigationType === 'reloadBypassingCache',
      };
      setBounded(requests, loaderId, request, MAX_TRACKED_REQUESTS);
    },
    requestSent: (loaderId, sent) => {
      const request = requests.get(loaderId) ?? untracked(loaderId);
      request.sent = true;
      // The device may have changed since the navigation started, or before its start was reported.
      if (sent.kind !== null) request.kind = sent.kind;
      // A redirect reports the same id again, so a form that redirects to a page ends as a GET.
      request.resubmits = sent.method !== 'GET';
      setBounded(requests, loaderId, request, MAX_TRACKED_REQUESTS);
    },
    responseReceived: (loaderId, { url, fromCache }) => {
      const request = requests.get(loaderId);
      if (!request) return;
      // A cached response is paired with this request's headers but was served to an earlier one.
      if (fromCache) request.kind = fetchedAs.get(url) ?? request.kind;
      else if (!request.resubmits) setBounded(fetchedAs, url, request.kind, MAX_TRACKED_URLS);
    },
    committed: (loaderId, url) => {
      const request = (loaderId && requests.get(loaderId)) || untracked(loaderId);
      document = url !== null && isReloadable(url) ? request : null;
      if (loaderId === null || loaderId === inFlight) inFlight = null;
      // A reload that still arrives as another device is not repeated for the same device, so an
      // identity we cannot change never loops.
      if (!request.isReload || lastReloadedAs !== kind) waiting = true;
      settle();
    },
    requestCanceled: (loaderId) => {
      if (loaderId !== inFlight) return;
      inFlight = null;
      settle();
    },
    loadingStopped: () => {
      // An earlier document may stop loading while the next one is on its way, so this only ends a
      // navigation that never sent its request.
      if (inFlight !== null && requests.get(inFlight)?.sent !== true) inFlight = null;
      settle();
    },
    settle,
  };
}
