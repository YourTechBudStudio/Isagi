import type { BrowserAgentCursorAction, BrowserAgentCursorButton } from '@isagi/shared/contracts';

import type { AgentCdpCursorSample } from './types.js';

const NOOP_METHODS = new Set<string>(['Browser.setDownloadBehavior', 'Page.setDownloadBehavior']);

const BLOCKED_METHODS = new Set<string>([
  'Target.createTarget',
  'Target.closeTarget',
  'Page.close',
  'Browser.close',
  'Target.createBrowserContext',
  'Target.disposeBrowserContext',
  'Target.exposeDevToolsProtocol',
]);

const TARGET_SCOPED_METHODS = new Set<string>([
  'Target.attachToTarget',
  'Target.activateTarget',
  'Target.getTargetInfo',
  'Browser.getWindowForTarget',
  'Target.autoAttachRelated',
]);

const TARGET_LIFECYCLE_EVENTS = new Set<string>([
  'Target.targetCreated',
  'Target.targetInfoChanged',
  'Target.targetDestroyed',
  'Target.targetCrashed',
]);

const EXACT_LEASE_RENEWING_METHODS = new Set<string>([
  'Page.navigate',
  'Page.reload',
  'Page.navigateToHistoryEntry',
  'Page.printToPDF',
  'Runtime.evaluate',
  'Runtime.callFunctionOn',
  'DOMSnapshot.captureSnapshot',
  'Emulation.setDeviceMetricsOverride',
  'Network.getCookies',
  'Network.getAllCookies',
  'Network.setCookie',
  'Network.setCookies',
  'Network.deleteCookies',
  'Network.clearBrowserCookies',
  'Storage.getCookies',
  'Storage.setCookies',
  'Storage.clearCookies',
  'Browser.getVersion',
  'Target.getDevToolsTarget',
]);

const CURSOR_EVENT_ACTIONS: Readonly<Record<string, BrowserAgentCursorAction>> = {
  mouseMoved: 'move',
  mousePressed: 'down',
  mouseReleased: 'up',
  mouseWheel: 'wheel',
};

const VALID_CURSOR_BUTTONS = new Set<BrowserAgentCursorButton>(['left', 'middle', 'right']);

/**
 * Returns true iff a forwarded CDP method renews the pane's 10-minute agent lease (D4).
 * Explicitly excludes `Page.captureScreenshot`, pings, connects, and Chromium events.
 */
export function isLeaseRenewingMethod(method: string): boolean {
  if (EXACT_LEASE_RENEWING_METHODS.has(method)) return true;
  if (method.startsWith('Input.')) return true;
  if (method.startsWith('Accessibility.get')) return true;
  return false;
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function filterIncludes(filter: unknown, type: string): boolean {
  const entries = Array.isArray(filter)
    ? (filter as ReadonlyArray<{ readonly type?: string; readonly exclude?: boolean }>)
    : [{ type: 'browser', exclude: true }, { type: 'tab', exclude: true }, {}];
  const match = entries.find((entry) => entry.type === undefined || entry.type === type);
  return match !== undefined && !match.exclude;
}

type PendingUpstreamEntry =
  | { readonly kind: 'client'; readonly clientId: unknown }
  | {
      readonly kind: 'internal';
      readonly resolve: (result: Record<string, unknown>) => void;
      readonly reject: (error: Error) => void;
    };

interface SessionMeta {
  readonly targetId: string;
  readonly type: string;
}

export type ClientMessageDecision =
  | { readonly kind: 'drop' }
  | { readonly kind: 'reply'; readonly payload: Record<string, unknown> }
  | {
      readonly kind: 'forward';
      readonly payload: Record<string, unknown>;
      readonly renewLease: boolean;
      readonly cursor?: AgentCdpCursorSample | 'hidden' | undefined;
      readonly mirrorViewport?: { readonly rawParams: Record<string, unknown> | null } | undefined;
    };

export type UpstreamMessageDecision =
  | { readonly kind: 'drop' }
  | { readonly kind: 'discovery_event'; readonly message: Record<string, unknown> }
  | { readonly kind: 'send_client'; readonly payload: Record<string, unknown> }
  | {
      readonly kind: 'detach_out_of_scope';
      readonly sessionId: string;
      readonly outerSessionId: string | undefined;
    };

export interface CdpScopeProtocol {
  /** Allocate a collision-free upstream ID for an internal proxy command. */
  readonly registerInternal: (
    resolve: (result: Record<string, unknown>) => void,
    reject: (error: Error) => void,
  ) => number;
  readonly cancelInternal: (id: number) => void;
  readonly rejectAllInternal: (reason: string) => void;
  /** Track a probe session (or child attached under it) for lifetime event suppression. */
  readonly recordProbeSession: (sessionId: string) => void;
  /** Admit the owning tab target discovered at startup. */
  readonly admitOwningTab: (tabId: string) => void;
  /** Mark startup tab discovery complete so normal upstream event routing begins. */
  readonly markReady: () => void;
  readonly isReady: () => boolean;
  /** Decide what to do with an inbound client CDP JSON-RPC frame (D2, D3, D4). */
  readonly handleClientMessage: (raw: string) => ClientMessageDecision;
  /** Decide what to do with an inbound upstream Chromium CDP JSON-RPC frame. */
  readonly handleUpstreamMessage: (raw: string) => UpstreamMessageDecision;
}

/**
 * Pure, Effect-free single-pane CDP isolation protocol state machine (D2, D3, D4).
 * Owns upstream ID remapping, in-scope targets/sessions, helper/probe/suppressed session sets,
 * command allow/block/rewrite policy, cursor extraction, and raw-param metrics mirror detection.
 */
export function createCdpScopeProtocol(cdpTargetId: string): CdpScopeProtocol {
  let ready = false;
  let nextUpstreamId = 1;

  const pendingUpstream = new Map<number, PendingUpstreamEntry>();
  const inScopeTargetIds = new Set<string>([cdpTargetId]);
  const inScopeSessionIds = new Set<string>();
  const helperSessionIds = new Set<string>();
  const probeSessionIds = new Set<string>();
  const suppressedSessionIds = new Set<string>();
  const sessionMeta = new Map<string, SessionMeta>();

  const registerInternal: CdpScopeProtocol['registerInternal'] = (resolve, reject) => {
    const id = nextUpstreamId++;
    pendingUpstream.set(id, { kind: 'internal', resolve, reject });
    return id;
  };

  const cancelInternal = (id: number) => {
    pendingUpstream.delete(id);
  };

  const rejectAllInternal = (reason: string) => {
    const error = new Error(reason);
    for (const [id, entry] of pendingUpstream.entries()) {
      if (entry.kind === 'internal') {
        pendingUpstream.delete(id);
        entry.reject(error);
      }
    }
  };

  const handleClientMessage = (raw: string): ClientMessageDecision => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { kind: 'drop' };
    }
    if (!isPlainRecord(parsed) || typeof parsed.method !== 'string') {
      return { kind: 'drop' };
    }

    const clientId = parsed.id;
    const method = parsed.method;
    const sessionId = typeof parsed.sessionId === 'string' ? parsed.sessionId : undefined;
    const params = isPlainRecord(parsed.params) ? parsed.params : undefined;

    if (NOOP_METHODS.has(method)) {
      return clientId === undefined
        ? { kind: 'drop' }
        : {
            kind: 'reply',
            payload: {
              id: clientId,
              ...(sessionId !== undefined ? { sessionId } : {}),
              result: {},
            },
          };
    }

    if (BLOCKED_METHODS.has(method)) {
      return clientId === undefined
        ? { kind: 'drop' }
        : {
            kind: 'reply',
            payload: {
              id: clientId,
              ...(sessionId !== undefined ? { sessionId } : {}),
              error: {
                code: -32000,
                message: `${method} is blocked by Isagi CDP proxy`,
              },
            },
          };
    }

    if (
      TARGET_SCOPED_METHODS.has(method) &&
      typeof params?.targetId === 'string' &&
      !inScopeTargetIds.has(params.targetId)
    ) {
      return clientId === undefined
        ? { kind: 'drop' }
        : {
            kind: 'reply',
            payload: {
              id: clientId,
              ...(sessionId !== undefined ? { sessionId } : {}),
              error: {
                code: -32000,
                message: `${method} for out-of-scope target is blocked by Isagi CDP proxy`,
              },
            },
          };
    }

    let outboundParams = params;
    if (
      method === 'Target.setAutoAttach' &&
      params?.autoAttach === true &&
      (sessionId === undefined || helperSessionIds.has(sessionId))
    ) {
      const allowedTypes = ['page', 'tab']
        .filter((targetType) => filterIncludes(params.filter, targetType))
        .map((type) => ({ type }));
      outboundParams = {
        ...params,
        waitForDebuggerOnStart: false,
        filter: [...allowedTypes, { exclude: true }],
      };
    }

    let cursor: AgentCdpCursorSample | 'hidden' | undefined;
    if (method === 'Input.dispatchMouseEvent' && sessionId !== undefined) {
      const meta = sessionMeta.get(sessionId);
      if (meta?.type === 'iframe') {
        cursor = 'hidden';
      } else if (meta?.targetId === cdpTargetId && meta.type === 'page') {
        const eventType = typeof params?.type === 'string' ? params.type : undefined;
        const action = eventType ? CURSOR_EVENT_ACTIONS[eventType] : undefined;
        const x = params?.x;
        const y = params?.y;
        if (
          action !== undefined &&
          typeof x === 'number' &&
          Number.isFinite(x) &&
          typeof y === 'number' &&
          Number.isFinite(y)
        ) {
          let button: BrowserAgentCursorButton | null = null;
          if (action === 'down' || action === 'up') {
            const rawButton = params?.button;
            if (
              typeof rawButton === 'string' &&
              VALID_CURSOR_BUTTONS.has(rawButton as BrowserAgentCursorButton)
            ) {
              button = rawButton as BrowserAgentCursorButton;
            }
          }
          cursor = { x, y, action, button };
        }
      }
    }

    let mirrorViewport: { readonly rawParams: Record<string, unknown> | null } | undefined;
    if (
      (method === 'Emulation.setDeviceMetricsOverride' ||
        method === 'Emulation.clearDeviceMetricsOverride') &&
      sessionId !== undefined
    ) {
      const meta = sessionMeta.get(sessionId);
      if (meta?.targetId === cdpTargetId && meta.type === 'page') {
        mirrorViewport = {
          rawParams:
            method === 'Emulation.setDeviceMetricsOverride' && params !== undefined
              ? { ...params }
              : null,
        };
      }
    }

    const upstreamId = nextUpstreamId++;
    if (clientId !== undefined) {
      pendingUpstream.set(upstreamId, { kind: 'client', clientId });
    }

    return {
      kind: 'forward',
      payload: {
        id: upstreamId,
        method,
        ...(outboundParams !== undefined ? { params: outboundParams } : {}),
        ...(sessionId !== undefined ? { sessionId } : {}),
      },
      renewLease: isLeaseRenewingMethod(method),
      ...(cursor !== undefined ? { cursor } : {}),
      ...(mirrorViewport !== undefined ? { mirrorViewport } : {}),
    };
  };

  const handleUpstreamMessage = (raw: string): UpstreamMessageDecision => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { kind: 'drop' };
    }
    if (!isPlainRecord(parsed)) return { kind: 'drop' };

    if (typeof parsed.id === 'number') {
      const entry = pendingUpstream.get(parsed.id);
      if (!entry) return { kind: 'drop' };
      pendingUpstream.delete(parsed.id);

      if (entry.kind === 'internal') {
        if (isPlainRecord(parsed.error)) {
          const message =
            typeof parsed.error.message === 'string'
              ? parsed.error.message
              : 'Internal CDP command failed';
          entry.reject(new Error(message));
        } else {
          entry.resolve(isPlainRecord(parsed.result) ? parsed.result : {});
        }
        return { kind: 'drop' };
      }

      const outgoing: Record<string, unknown> = { ...parsed, id: entry.clientId };
      if (isPlainRecord(outgoing.result) && Array.isArray(outgoing.result.targetInfos)) {
        outgoing.result = {
          ...outgoing.result,
          targetInfos: outgoing.result.targetInfos.filter(
            (info) =>
              isPlainRecord(info) &&
              typeof info.targetId === 'string' &&
              inScopeTargetIds.has(info.targetId),
          ),
        };
      }
      return { kind: 'send_client', payload: outgoing };
    }

    if (typeof parsed.method !== 'string') return { kind: 'drop' };

    if (!ready) {
      return { kind: 'discovery_event', message: parsed };
    }

    const outerSessionId = typeof parsed.sessionId === 'string' ? parsed.sessionId : undefined;
    const params = isPlainRecord(parsed.params) ? parsed.params : undefined;
    const paramSessionId = typeof params?.sessionId === 'string' ? params.sessionId : undefined;

    if (
      (outerSessionId !== undefined &&
        (probeSessionIds.has(outerSessionId) || suppressedSessionIds.has(outerSessionId))) ||
      (paramSessionId !== undefined && probeSessionIds.has(paramSessionId))
    ) {
      return { kind: 'drop' };
    }

    if (parsed.method === 'Target.attachedToTarget') {
      const attachedSessionId = paramSessionId;
      const targetInfo = isPlainRecord(params?.targetInfo) ? params.targetInfo : undefined;
      const targetId = typeof targetInfo?.targetId === 'string' ? targetInfo.targetId : undefined;
      const targetType = typeof targetInfo?.type === 'string' ? targetInfo.type : '';

      if (attachedSessionId === undefined || targetId === undefined) return { kind: 'drop' };

      const isInScope =
        inScopeTargetIds.has(targetId) ||
        (outerSessionId !== undefined && inScopeSessionIds.has(outerSessionId));
      const isHelper = outerSessionId === undefined && targetType === 'browser';

      if (isInScope) {
        inScopeTargetIds.add(targetId);
        inScopeSessionIds.add(attachedSessionId);
        sessionMeta.set(attachedSessionId, { targetId, type: targetType });
        return { kind: 'send_client', payload: parsed };
      }

      if (isHelper) {
        helperSessionIds.add(attachedSessionId);
        sessionMeta.set(attachedSessionId, { targetId, type: targetType });
        return { kind: 'send_client', payload: parsed };
      }

      suppressedSessionIds.add(attachedSessionId);
      return { kind: 'detach_out_of_scope', sessionId: attachedSessionId, outerSessionId };
    }

    if (parsed.method === 'Target.detachedFromTarget') {
      const detachedSessionId = paramSessionId;
      if (detachedSessionId !== undefined) {
        sessionMeta.delete(detachedSessionId);
        if (suppressedSessionIds.delete(detachedSessionId)) {
          return { kind: 'drop' };
        }
        inScopeSessionIds.delete(detachedSessionId);
        helperSessionIds.delete(detachedSessionId);
      }
      return { kind: 'send_client', payload: parsed };
    }

    if (TARGET_LIFECYCLE_EVENTS.has(parsed.method)) {
      const targetInfo = isPlainRecord(params?.targetInfo) ? params.targetInfo : undefined;
      const targetId =
        typeof params?.targetId === 'string'
          ? params.targetId
          : typeof targetInfo?.targetId === 'string'
            ? targetInfo.targetId
            : undefined;
      if (targetId === undefined || !inScopeTargetIds.has(targetId)) {
        return { kind: 'drop' };
      }
      if (parsed.method === 'Target.targetDestroyed' && targetId !== cdpTargetId) {
        inScopeTargetIds.delete(targetId);
      }
      return { kind: 'send_client', payload: parsed };
    }

    return { kind: 'send_client', payload: parsed };
  };

  return {
    registerInternal,
    cancelInternal,
    rejectAllInternal,
    recordProbeSession: (sessionId) => {
      probeSessionIds.add(sessionId);
    },
    admitOwningTab: (tabId) => {
      inScopeTargetIds.add(tabId);
    },
    markReady: () => {
      ready = true;
    },
    isReady: () => ready,
    handleClientMessage,
    handleUpstreamMessage,
  };
}
