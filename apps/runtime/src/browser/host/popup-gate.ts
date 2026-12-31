import { Duration, Effect, Queue, Scope } from 'effect';

export interface CdpMessage {
  readonly id?: number;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
  readonly sessionId?: string;
  readonly result?: Record<string, unknown>;
  readonly error?: { readonly code?: number; readonly message?: string };
}

export interface RawCdpSession {
  readonly sessionId: string;
  readonly send: (
    method: string,
    params?: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;
  readonly on: (event: string, listener: (params: Record<string, unknown>) => void) => () => void;
}

/**
 * Minimal flat-session CDP client over Node's built-in WebSocket.
 * Kept strictly internal to `apps/runtime/src/browser/host/`.
 */
export class RawCdpClient {
  private nextId = 0;
  private readonly pending = new Map<
    number,
    {
      readonly resolve: (value: Record<string, unknown>) => void;
      readonly reject: (reason: Error) => void;
    }
  >();
  private readonly listeners = new Set<(message: CdpMessage) => void>();
  private closed = false;

  constructor(private readonly ws: WebSocket) {
    ws.addEventListener('message', (event) => {
      let message: CdpMessage;
      try {
        message = JSON.parse(String(event.data)) as CdpMessage;
      } catch {
        return;
      }
      if (typeof message.id === 'number') {
        const entry = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (!entry) return;
        if (message.error) {
          entry.reject(new Error(message.error.message ?? 'CDP command failed'));
        } else {
          entry.resolve(message.result ?? {});
        }
        return;
      }
      for (const listener of this.listeners) {
        listener(message);
      }
    });
    ws.addEventListener('close', () => {
      this.closed = true;
      for (const entry of this.pending.values()) {
        entry.reject(new Error('CDP WebSocket closed'));
      }
      this.pending.clear();
    });
  }

  static open(wsUrl: string): Promise<RawCdpClient> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const onOpen = () => {
        ws.removeEventListener('error', onError);
        resolve(new RawCdpClient(ws));
      };
      const onError = () => {
        ws.removeEventListener('open', onOpen);
        reject(new Error('Failed to open raw CDP WebSocket'));
      };
      ws.addEventListener('open', onOpen, { once: true });
      ws.addEventListener('error', onError, { once: true });
    });
  }

  send(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<Record<string, unknown>> {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`CDP socket not open for ${method}`));
    }
    const id = ++this.nextId;
    const payload =
      sessionId === undefined
        ? JSON.stringify({ id, method, params })
        : JSON.stringify({ id, method, params, sessionId });
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.ws.send(payload);
      } catch (error) {
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  on(
    event: string,
    listener: (params: Record<string, unknown>, sessionId?: string) => void,
  ): () => void {
    const wrapped = (message: CdpMessage) => {
      if (message.method === event) {
        listener(message.params ?? {}, message.sessionId);
      }
    };
    this.listeners.add(wrapped);
    return () => {
      this.listeners.delete(wrapped);
    };
  }

  session(sessionId: string): RawCdpSession {
    return {
      sessionId,
      send: (method, params = {}) => this.send(method, params, sessionId),
      on: (event, listener) => {
        const wrapped = (message: CdpMessage) => {
          if (message.sessionId === sessionId && message.method === event) {
            listener(message.params ?? {});
          }
        };
        this.listeners.add(wrapped);
        return () => {
          this.listeners.delete(wrapped);
        };
      },
    };
  }

  close(): void {
    this.closed = true;
    try {
      this.ws.close();
    } catch {
      // ignore close errors during teardown
    }
  }
}

export interface PlaywrightCdpTransport {
  send: (message: object) => void;
  close: () => void;
  onmessage?: (message: object) => void;
  onclose?: (reason?: string) => void;
}

/**
 * Thin `ConnectOverCDPTransport` wrapper for `playwright-core`: holds Playwright's own
 * `Runtime.runIfWaitingForDebugger` for paused page targets until Isagi explicitly releases
 * that targetId, so popups stay paused until Isagi decides whether to adopt or discard them.
 */
export class GatedPlaywrightTransport {
  private readonly heldSessionToTarget = new Map<string, string>();
  private readonly queuedByTarget = new Map<string, string[]>();
  private readonly releasedTargets = new Set<string>();
  private ws: WebSocket | null = null;

  connect(wsUrl: string): Promise<PlaywrightCdpTransport> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      this.ws = ws;
      const transport: PlaywrightCdpTransport = {
        send: (rawMessage) => {
          const message = rawMessage as Record<string, unknown>;
          if (
            message.method === 'Runtime.runIfWaitingForDebugger' &&
            typeof message.sessionId === 'string' &&
            this.heldSessionToTarget.has(message.sessionId)
          ) {
            const targetId = this.heldSessionToTarget.get(message.sessionId)!;
            if (!this.releasedTargets.has(targetId)) {
              const queue = this.queuedByTarget.get(targetId) ?? [];
              queue.push(JSON.stringify(message));
              this.queuedByTarget.set(targetId, queue);
              return;
            }
          }
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify(message));
          }
        },
        close: () => {
          try {
            ws.close();
          } catch {
            // ignore
          }
        },
      };

      ws.addEventListener('message', (event) => {
        let message: Record<string, unknown>;
        try {
          message = JSON.parse(String(event.data)) as Record<string, unknown>;
        } catch {
          return;
        }
        if (message.method === 'Target.attachedToTarget') {
          const params = message.params as
            | {
                readonly sessionId?: string;
                readonly waitingForDebugger?: boolean;
                readonly targetInfo?: { readonly type?: string; readonly targetId?: string };
              }
            | undefined;
          if (
            params?.targetInfo?.type === 'page' &&
            params.waitingForDebugger === true &&
            typeof params.sessionId === 'string' &&
            typeof params.targetInfo.targetId === 'string'
          ) {
            this.heldSessionToTarget.set(params.sessionId, params.targetInfo.targetId);
          }
        }
        transport.onmessage?.(message);
      });

      ws.addEventListener('close', (event) => {
        transport.onclose?.(String(event.reason ?? ''));
      });

      ws.addEventListener(
        'open',
        () => {
          resolve(transport);
        },
        { once: true },
      );
      ws.addEventListener(
        'error',
        () => {
          reject(new Error('Failed to open gated Playwright CDP transport'));
        },
        { once: true },
      );
    });
  }

  release(targetId: string): void {
    this.releasedTargets.add(targetId);
    const queued = this.queuedByTarget.get(targetId);
    this.queuedByTarget.delete(targetId);
    if (!queued || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    for (const raw of queued) {
      this.ws.send(raw);
    }
  }

  forget(targetId: string): void {
    this.releasedTargets.delete(targetId);
    this.queuedByTarget.delete(targetId);
    for (const [sessionId, mappedTargetId] of this.heldSessionToTarget) {
      if (mappedTargetId === targetId) {
        this.heldSessionToTarget.delete(sessionId);
      }
    }
  }

  close(): void {
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
  }
}

export interface AttachedPageInfo {
  readonly targetId: string;
  readonly sessionId: string;
  readonly openerId: string | null;
  readonly initialUrl?: string;
  readonly waitingForDebugger: boolean;
}

export interface HeldPopupInfo {
  readonly targetId: string;
  readonly sessionId: string;
  readonly session: RawCdpSession;
  readonly openerId: string | null;
  readonly initialUrl: string;
  readonly waitingForDebugger: boolean;
  readonly release: () => void;
  readonly safeDiscard: () => void;
}

export interface PopupGateActions {
  readonly release: (info: AttachedPageInfo) => void;
  readonly discard: (info: AttachedPageInfo) => void;
}

/**
 * Pure state machine for recognizing Isagi's own targets vs unwanted popups (Phase 2).
 *
 * Rules:
 * - A page with an `openerId` is NEVER Isagi's own, so it is discarded immediately even while
 *   a `Target.createTarget` call is in flight (holding it would block its opener).
 * - A page without an `openerId` whose `targetId` is already known as Isagi's own is released
 *   immediately.
 * - A page without an `openerId` that attaches while one or more Isagi `Target.createTarget`
 *   calls are in flight is held until the in-flight create(s) settle: if a create returns its
 *   `targetId`, it is released immediately; once `inFlightCreates` drops to 0, any remaining
 *   held pages (e.g. a `noopener` popup arriving during a create) are discarded.
 * - A page without an `openerId` when no create is in flight and not in `ownTargetIds` is
 *   discarded immediately.
 */
export class PopupGateStateMachine {
  private inFlightCreates = 0;
  private readonly ownTargetIds = new Set<string>();
  private readonly pendingNoOpener = new Map<string, AttachedPageInfo>();

  constructor(private readonly actions: PopupGateActions) {}

  beginOwnCreate(): void {
    this.inFlightCreates += 1;
  }

  finishOwnCreate(createdTargetId: string | null): void {
    if (createdTargetId !== null) {
      this.ownTargetIds.add(createdTargetId);
      const pending = this.pendingNoOpener.get(createdTargetId);
      if (pending) {
        this.pendingNoOpener.delete(createdTargetId);
        this.actions.release(pending);
      }
    }
    this.inFlightCreates = Math.max(0, this.inFlightCreates - 1);
    if (this.inFlightCreates === 0 && this.pendingNoOpener.size > 0) {
      const strangers = [...this.pendingNoOpener.values()];
      this.pendingNoOpener.clear();
      for (const stranger of strangers) {
        this.actions.discard(stranger);
      }
    }
  }

  onPageAttached(info: AttachedPageInfo): void {
    if (info.openerId !== null) {
      this.actions.discard(info);
      return;
    }
    if (this.ownTargetIds.has(info.targetId)) {
      this.actions.release(info);
      return;
    }
    if (this.inFlightCreates > 0) {
      this.pendingNoOpener.set(info.targetId, info);
      return;
    }
    this.actions.discard(info);
  }

  forgetTarget(targetId: string): void {
    this.ownTargetIds.delete(targetId);
    this.pendingNoOpener.delete(targetId);
  }
}

export interface InstalledPopupGate {
  readonly createOwnTarget: () => Promise<string>;
  readonly forgetTarget: (targetId: string) => void;
  readonly dispose: () => void;
}

const DISCARD_FALLBACK_TIMEOUT = Duration.millis(250);

/**
 * Installs Phase 2's popup gate on Isagi's raw browser-level CDP connection before Playwright
 * attaches. Uses a scope-owned queue + consumer fiber (ADR 0011, no `Effect.runFork`, no
 * `setTimeout`) to run the 250 ms fallback close for discarded popups.
 */
export const installPopupGate = Effect.fnUntraced(function* (input: {
  readonly raw: RawCdpClient;
  readonly gate: GatedPlaywrightTransport;
  readonly scope: Scope.Scope;
  readonly downloadPath?: string;
  readonly onPopupAttached?: (popup: HeldPopupInfo) => void;
  readonly scheduleFallbackClose?: (close: () => void) => void;
}) {
  const { raw, gate, scope } = input;
  const fallbackQueue = yield* Queue.unbounded<() => void>();
  yield* Effect.forever(
    Queue.take(fallbackQueue).pipe(
      Effect.flatMap((close) =>
        Effect.sleep(DISCARD_FALLBACK_TIMEOUT).pipe(
          Effect.andThen(Effect.sync(close)),
          Effect.forkIn(scope),
        ),
      ),
    ),
  ).pipe(Effect.forkIn(scope));

  const runFallbackClose =
    input.scheduleFallbackClose ??
    ((close: () => void) => {
      Queue.offerUnsafe(fallbackQueue, close);
    });

  const safeDiscard = (info: AttachedPageInfo) => {
    const session = raw.session(info.sessionId);
    let closed = false;
    let unsubscribePaused: (() => void) | null = null;
    const closeTarget = () => {
      if (closed) return;
      closed = true;
      unsubscribePaused?.();
      unsubscribePaused = null;
      gate.forget(info.targetId);
      void raw.send('Target.closeTarget', { targetId: info.targetId }).catch(() => {});
    };

    unsubscribePaused = session.on('Fetch.requestPaused', (params) => {
      const requestId = typeof params.requestId === 'string' ? params.requestId : null;
      if (requestId) {
        void session
          .send('Fetch.failRequest', { requestId, errorReason: 'Aborted' })
          .then(closeTarget, closeTarget);
      } else {
        closeTarget();
      }
    });

    void session.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }).catch(() => {});
    runFallbackClose(closeTarget);
    gate.release(info.targetId);
    if (info.waitingForDebugger) {
      void session.send('Runtime.runIfWaitingForDebugger').catch(() => {});
    }
  };

  const releaseOwn = (info: AttachedPageInfo) => {
    gate.release(info.targetId);
    if (info.waitingForDebugger) {
      void raw.send('Runtime.runIfWaitingForDebugger', {}, info.sessionId).catch(() => {});
    }
  };

  const handlePopup = (info: AttachedPageInfo) => {
    if (!input.onPopupAttached) {
      safeDiscard(info);
      return;
    }
    input.onPopupAttached({
      targetId: info.targetId,
      sessionId: info.sessionId,
      session: raw.session(info.sessionId),
      openerId: info.openerId,
      initialUrl: info.initialUrl ?? '',
      waitingForDebugger: info.waitingForDebugger,
      release: () => releaseOwn(info),
      safeDiscard: () => safeDiscard(info),
    });
  };

  const machine = new PopupGateStateMachine({
    release: releaseOwn,
    discard: handlePopup,
  });

  const unsubscribeAttach = raw.on('Target.attachedToTarget', (params, parentSessionId) => {
    if (parentSessionId !== undefined) return;
    const targetInfo = params.targetInfo as
      | {
          readonly type?: string;
          readonly targetId?: string;
          readonly openerId?: string;
          readonly url?: string;
        }
      | undefined;
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : null;
    const waitingForDebugger = params.waitingForDebugger === true;
    const targetId = typeof targetInfo?.targetId === 'string' ? targetInfo.targetId : null;

    if (!sessionId || !targetId) return;
    if (targetInfo?.type !== 'page') {
      gate.release(targetId);
      if (waitingForDebugger) {
        void raw.send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => {});
      }
      return;
    }

    machine.onPageAttached({
      targetId,
      sessionId,
      openerId:
        typeof targetInfo.openerId === 'string' && targetInfo.openerId.length > 0
          ? targetInfo.openerId
          : null,
      initialUrl: typeof targetInfo.url === 'string' ? targetInfo.url : '',
      waitingForDebugger,
    });
  });

  const unsubscribeDestroyed = raw.on('Target.targetDestroyed', (params) => {
    const targetId = typeof params.targetId === 'string' ? params.targetId : null;
    if (!targetId) return;
    machine.forgetTarget(targetId);
    gate.forget(targetId);
  });

  yield* Effect.tryPromise({
    try: async () => {
      await raw.send('Target.setDiscoverTargets', { discover: true });
      await raw.send('Target.setAutoAttach', {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true,
        filter: [{ type: 'page', exclude: false }, { exclude: true }],
      });
      if (input.downloadPath) {
        await raw.send('Browser.setDownloadBehavior', {
          behavior: 'allowAndName',
          downloadPath: input.downloadPath,
          eventsEnabled: true,
        });
      } else {
        await raw.send('Browser.setDownloadBehavior', { behavior: 'deny' });
      }
    },
    catch: (error) => (error instanceof Error ? error : new Error(String(error))),
  });

  const installed: InstalledPopupGate = {
    createOwnTarget: async () => {
      machine.beginOwnCreate();
      let createdId: string | null = null;
      try {
        const result = await raw.send('Target.createTarget', {
          url: 'about:blank',
          newWindow: true,
        });
        createdId = typeof result.targetId === 'string' ? result.targetId : null;
        if (!createdId) {
          throw new Error('Target.createTarget returned no targetId');
        }
        return createdId;
      } finally {
        machine.finishOwnCreate(createdId);
      }
    },
    forgetTarget: (targetId) => {
      machine.forgetTarget(targetId);
      gate.forget(targetId);
    },
    dispose: () => {
      unsubscribeAttach();
      unsubscribeDestroyed();
    },
  };

  return installed;
});
