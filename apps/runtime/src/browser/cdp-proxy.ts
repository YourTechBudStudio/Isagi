import { Cause, Deferred, Duration, Effect, Exit, Fiber, Option, Queue } from 'effect';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { BROWSER_CDP_CLOSE_CODES } from '@isagi/shared/contracts';

import { publicRoute } from '../access/index.js';
import {
  errorMessage,
  infrastructureRejection,
  isAdmittedRuntimeOrigin,
  type RouteRuntime,
} from '../platform/http/index.js';
import type { DatabaseError } from '../platform/persistence/index.js';
import { mapBrowserDomainError } from './api.js';
import {
  createCdpScopeProtocol,
  isPlainRecord,
  type CdpScopeProtocol,
} from './cdp-proxy-protocol.js';
import type {
  BrowserCdpUnauthorized,
  BrowserControlHeldByAgent,
  BrowserControlHeldByHuman,
  BrowserHostSetupRequired,
  BrowserLaunchFailed,
  BrowserRejected,
  BrowserUnavailable,
} from './errors.js';
import { BrowserService } from './session/service.js';
import type { AgentCdpLease } from './types.js';

const POSITIVE_INT_PATTERN = /^[1-9][0-9]*$/u;
const UPSTREAM_CLOSE_TIMEOUT_MS = 500;
const DEFAULT_DISCOVERY_TIMEOUT_MS = 5_000;

interface ClientWebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(event: 'message', listener: (data: unknown) => void): unknown;
  on(event: 'close', listener: (code: number, reason: Buffer) => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
}

interface PendingLeaseSlot {
  readonly lease: AgentCdpLease;
  claimed: boolean;
}

export interface RegisterCdpProxyOptions {
  /** Override startup tab-discovery timeout (primarily for unit tests). */
  readonly discoveryTimeoutMs?: number | undefined;
}

type AcquireLeaseFailure =
  | BrowserCdpUnauthorized
  | BrowserRejected
  | BrowserControlHeldByHuman
  | BrowserControlHeldByAgent
  | BrowserUnavailable
  | BrowserLaunchFailed
  | BrowserHostSetupRequired
  | DatabaseError;

function sendCdpError(
  reply: FastifyReply,
  requestId: string,
  status: number,
  code: string,
  message: string,
  data?: unknown,
): FastifyReply {
  return reply
    .code(status)
    .type('application/json; charset=utf-8')
    .send({
      error: {
        code,
        status,
        message,
        requestId,
        ...(data !== undefined ? { data } : {}),
      },
    });
}

function mapAdmissionFailure(
  failure: AcquireLeaseFailure,
  sessionId: number,
): {
  readonly status: number;
  readonly code: string;
  readonly message: string;
  readonly data?: unknown;
} {
  switch (failure._tag) {
    case 'BrowserCdpUnauthorized':
      return { status: 401, code: 'auth_required', message: 'Invalid CDP token.' };
    case 'BrowserRejected':
      if (failure.reason === 'target_not_found') {
        return {
          status: 404,
          code: 'browser_rejected',
          message: failure.message,
          data: { reason: 'target_not_found', browserSessionId: sessionId },
        };
      }
      return mapBrowserDomainError(failure);
    case 'BrowserControlHeldByHuman':
    case 'BrowserControlHeldByAgent':
    case 'BrowserUnavailable':
    case 'BrowserLaunchFailed':
    case 'BrowserHostSetupRequired':
      return mapBrowserDomainError(failure);
    case 'DatabaseError': {
      const rejected = infrastructureRejection(failure);
      return {
        status: rejected.status,
        code: rejected.code,
        message: rejected.message,
        ...('data' in rejected && rejected.data !== undefined
          ? { data: rejected.data as Record<string, unknown> }
          : {}),
      };
    }
  }
}

function rawMessageToString(data: unknown): string | null {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
  }
  if (Array.isArray(data) && data.every((chunk) => Buffer.isBuffer(chunk))) {
    return Buffer.concat(data).toString('utf8');
  }
  return null;
}

/**
 * Direct scoped CDP WebSocket proxy at `GET /api/browsers/:id/cdp?token=...`.
 * Mounted unversioned with `publicRoute` and unconditionally enforces constant-time `?token=...`
 * verification and `Origin` admission regardless of `server.auth`.
 */
export function registerCdpProxy(
  fastify: FastifyInstance,
  runtime: RouteRuntime<BrowserService>,
  options?: RegisterCdpProxyOptions,
): void {
  const discoveryTimeoutMs = options?.discoveryTimeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS;
  const pendingLeases = new WeakMap<FastifyRequest, PendingLeaseSlot>();

  const releaseUnclaimedSlot = (request: FastifyRequest): void => {
    const slot = pendingLeases.get(request);
    if (!slot || slot.claimed) return;
    pendingLeases.delete(request);
    runtime.runFork(slot.lease.releaseAfterUpstreamClose());
  };

  fastify.get(
    '/api/browsers/:id/cdp',
    {
      config: publicRoute,
      websocket: true,
      preValidation: async (request, reply) => {
        const requestId = String(request.id);

        if (request.ws !== true) {
          return sendCdpError(
            reply,
            requestId,
            426,
            'upgrade_required',
            'WebSocket upgrade is required for CDP access.',
          );
        }

        const originHeader = request.headers.origin;
        const origin = Array.isArray(originHeader) ? originHeader[0] : originHeader;
        if (origin === 'null' || !isAdmittedRuntimeOrigin(request)) {
          return sendCdpError(
            reply,
            requestId,
            403,
            'origin_forbidden',
            'Origin is not permitted for CDP access.',
          );
        }

        const rawId = (request.params as { readonly id?: unknown } | undefined)?.id;
        const parsedId =
          typeof rawId === 'string' && POSITIVE_INT_PATTERN.test(rawId) ? Number(rawId) : NaN;
        if (!Number.isSafeInteger(parsedId) || parsedId <= 0) {
          return sendCdpError(
            reply,
            requestId,
            400,
            'api_request_decoding_failed',
            'Browser session id must be a positive integer.',
            { endpointId: 'browser.cdp', reason: 'invalid_browser_session_id' },
          );
        }

        const rawToken = (request.query as { readonly token?: unknown } | undefined)?.token;
        if (typeof rawToken !== 'string' || rawToken.length === 0) {
          return sendCdpError(
            reply,
            requestId,
            401,
            'auth_required',
            'CDP access requires a valid pane token.',
          );
        }

        let aborted = false;
        request.raw.socket.once('close', () => {
          aborted = true;
          releaseUnclaimedSlot(request);
        });

        const outcome = await runtime.runPromise(
          BrowserService.use((service) => service.acquireAgentCdpLease(parsedId, rawToken)).pipe(
            Effect.result,
          ),
        );

        if (outcome._tag === 'Failure') {
          const failure = outcome.failure;
          if (failure._tag === 'DatabaseError') {
            runtime.runFork(
              Effect.logWarning('CDP proxy admission failed with database error').pipe(
                Effect.annotateLogs({
                  browserSessionId: parsedId,
                  operation: failure.operation,
                  cause: errorMessage(failure.cause),
                }),
              ),
            );
          }
          const mapped = mapAdmissionFailure(failure, parsedId);
          return sendCdpError(
            reply,
            requestId,
            mapped.status,
            mapped.code,
            mapped.message,
            mapped.data,
          );
        }

        const lease = outcome.success;
        pendingLeases.set(request, { lease, claimed: false });

        if (aborted || request.raw.socket.destroyed) {
          releaseUnclaimedSlot(request);
          return sendCdpError(
            reply,
            requestId,
            499,
            'client_closed_request',
            'Client closed connection before upgrade completed.',
          );
        }
      },
      onResponse: (request, _reply, done) => {
        releaseUnclaimedSlot(request);
        done();
      },
      onError: (request, _reply, _error, done) => {
        releaseUnclaimedSlot(request);
        done();
      },
    },
    (socket, request) => {
      const clientWs = socket as unknown as ClientWebSocketLike;
      const slot = pendingLeases.get(request);
      if (!slot || slot.claimed) {
        try {
          clientWs.close(1011, 'missing_lease');
        } catch {
          // Socket already closed.
        }
        return;
      }
      slot.claimed = true;
      pendingLeases.delete(request);

      let evicted = false;
      let pendingEviction: { readonly code: number; readonly reason: string } | null = null;
      let onEvict: ((code: number, reason: string) => void) | null = null;

      const evict = (code: number, reason: string) => {
        if (evicted) return;
        evicted = true;
        if (onEvict) {
          onEvict(code, reason);
        } else {
          pendingEviction = { code, reason };
          try {
            clientWs.close(code, reason);
          } catch {
            // Socket already closing/closed.
          }
        }
      };

      const attached = slot.lease.attachEvictor(evict);
      if (!attached.attached) {
        try {
          clientWs.close(attached.closeCode, attached.closeReason);
        } catch {
          // Socket already closed.
        }
        return;
      }

      runtime.runFork(
        Effect.scoped(
          bridgeAgentCdpConnection(
            clientWs,
            slot.lease,
            {
              bindEvictor: (handler) => {
                onEvict = handler;
                return pendingEviction;
              },
            },
            discoveryTimeoutMs,
          ),
        ),
      );
    },
  );
}

interface EvictorBinding {
  readonly bindEvictor: (
    handler: (code: number, reason: string) => void,
  ) => { readonly code: number; readonly reason: string } | null;
}

type DiscoveryOutcome = 'matched' | 'not_found' | 'timed_out' | 'failed';

const bridgeAgentCdpConnection = Effect.fn('browser.cdpProxy.bridge')(function* (
  clientWs: ClientWebSocketLike,
  lease: AgentCdpLease,
  evictorBinding: EvictorBinding,
  discoveryTimeoutMs: number,
) {
  const closedDeferred = yield* Deferred.make<'client' | 'evicted' | 'upstream'>();
  const mirrorQueue = yield* Queue.sliding<{ readonly rawParams: Record<string, unknown> | null }>(
    1,
  );
  const protocol: CdpScopeProtocol = createCdpScopeProtocol(lease.cdpTargetId);

  let upstream: WebSocket | null = null;
  let mirrorFiber: Fiber.Fiber<void, never> | null = null;
  let droppingClientMessages = false;
  let closeOrigin: 'client' | 'evicted' | 'upstream' | 'shutdown' = 'shutdown';
  const queuedClientMessages: string[] = [];
  let onDiscoveryEvent: ((msg: Record<string, unknown>) => void) | null = null;

  const safeClientSend = (payload: Record<string, unknown>) => {
    if (droppingClientMessages || clientWs.readyState !== 1) return;
    try {
      clientWs.send(JSON.stringify(payload));
    } catch {
      // Client socket closed mid-send.
    }
  };

  const sendUpstreamJson = (payload: Record<string, unknown>): boolean => {
    if (!upstream || upstream.readyState !== WebSocket.OPEN) return false;
    try {
      upstream.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  };

  const sendInternal = (
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
  ): Promise<Record<string, unknown>> =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      if (!upstream || upstream.readyState !== WebSocket.OPEN) {
        reject(new Error('Upstream CDP socket is not open'));
        return;
      }
      const id = protocol.registerInternal(resolve, reject);
      const ok = sendUpstreamJson({
        id,
        method,
        ...(params !== undefined ? { params } : {}),
        ...(sessionId !== undefined ? { sessionId } : {}),
      });
      if (!ok) {
        protocol.cancelInternal(id);
        reject(new Error('Failed to send internal CDP command'));
      }
    });

  const dispatchClientMessage = (raw: string) => {
    if (droppingClientMessages) return;
    const decision = protocol.handleClientMessage(raw);
    if (decision.kind === 'drop') return;
    if (decision.kind === 'reply') {
      safeClientSend(decision.payload);
      return;
    }
    if (decision.cursor !== undefined) {
      lease.reportCursor(decision.cursor);
    }
    if (decision.mirrorViewport !== undefined) {
      Queue.offerUnsafe(mirrorQueue, decision.mirrorViewport);
    }
    if (decision.renewLease) {
      lease.renew();
    }
    sendUpstreamJson(decision.payload);
  };

  const dispatchUpstreamMessage = (raw: string) => {
    const decision = protocol.handleUpstreamMessage(raw);
    switch (decision.kind) {
      case 'drop':
        return;
      case 'discovery_event':
        onDiscoveryEvent?.(decision.message);
        return;
      case 'send_client':
        safeClientSend(decision.payload);
        return;
      case 'detach_out_of_scope':
        void sendInternal(
          'Target.detachFromTarget',
          { sessionId: decision.sessionId },
          decision.outerSessionId,
        ).catch(() => {
          // Target may already have closed.
        });
        return;
    }
  };

  // Scope finalizer: always closes sockets, stops mirror worker, and runs releaseAfterUpstreamClose
  // strictly AFTER upstream closes (or 500 ms bound).
  yield* Effect.addFinalizer((exit) =>
    Effect.gen(function* () {
      droppingClientMessages = true;
      onDiscoveryEvent = null;
      protocol.rejectAllInternal('CDP proxy connection closed');

      if (
        closeOrigin === 'shutdown' &&
        Exit.isFailure(exit) &&
        Cause.hasInterruptsOnly(exit.cause)
      ) {
        try {
          clientWs.close(BROWSER_CDP_CLOSE_CODES.RUNTIME_SHUTDOWN, 'runtime_shutdown');
        } catch {
          // Socket already closed.
        }
      } else if (closeOrigin === 'upstream' && clientWs.readyState <= 1) {
        try {
          clientWs.close(1011, 'upstream_closed');
        } catch {
          // Socket already closed.
        }
      }

      if (mirrorFiber !== null) {
        const fiber = mirrorFiber;
        mirrorFiber = null;
        yield* Effect.ignore(Fiber.interrupt(fiber));
      }

      if (upstream !== null) {
        const sock = upstream;
        upstream = null;
        if (sock.readyState === WebSocket.OPEN || sock.readyState === WebSocket.CONNECTING) {
          yield* Effect.callback<void>((resume) => {
            const onClosed = () => resume(Effect.void);
            sock.addEventListener('close', onClosed, { once: true });
            try {
              sock.close();
            } catch {
              resume(Effect.void);
            }
            return Effect.sync(() => {
              sock.removeEventListener('close', onClosed);
            });
          }).pipe(Effect.timeoutOption(Duration.millis(UPSTREAM_CLOSE_TIMEOUT_MS)));
        }
      }

      yield* lease.releaseAfterUpstreamClose();
      yield* Effect.logInfo('Agent CDP connection closed').pipe(
        Effect.annotateLogs({
          browserSessionId: lease.browserSessionId,
          closeOrigin,
        }),
      );
    }).pipe(Effect.uninterruptible),
  );

  // Bind evictor before doing any async work.
  const preEvicted = evictorBinding.bindEvictor((code, reason) => {
    droppingClientMessages = true;
    closeOrigin = 'evicted';
    try {
      clientWs.close(code, reason);
    } catch {
      // Socket already closed.
    }
    Deferred.doneUnsafe(closedDeferred, Exit.succeed('evicted'));
  });

  if (preEvicted !== null) {
    droppingClientMessages = true;
    closeOrigin = 'evicted';
    return;
  }

  clientWs.on('message', (data) => {
    if (droppingClientMessages) return;
    const text = rawMessageToString(data);
    if (text === null) return;
    if (!protocol.isReady()) {
      queuedClientMessages.push(text);
      return;
    }
    dispatchClientMessage(text);
  });

  clientWs.on('close', () => {
    droppingClientMessages = true;
    if (closeOrigin === 'shutdown') {
      closeOrigin = 'client';
    }
    Deferred.doneUnsafe(
      closedDeferred,
      Exit.succeed(closeOrigin === 'evicted' ? 'evicted' : 'client'),
    );
  });

  clientWs.on('error', () => {
    droppingClientMessages = true;
    if (closeOrigin === 'shutdown') {
      closeOrigin = 'client';
    }
    Deferred.doneUnsafe(
      closedDeferred,
      Exit.succeed(closeOrigin === 'evicted' ? 'evicted' : 'client'),
    );
  });

  if (clientWs.readyState > 1) {
    closeOrigin = 'client';
    yield* lease.beginDeparture();
    return;
  }

  // Open upstream browser-level WebSocket using Node's built-in WebSocket.
  const openOutcome = yield* Effect.raceFirst(
    Effect.callback<WebSocket, Error>((resume) => {
      const sock = new WebSocket(lease.chromiumWsEndpoint);
      const onOpen = () => {
        sock.removeEventListener('error', onError);
        sock.removeEventListener('close', onEarlyClose);
        resume(Effect.succeed(sock));
      };
      const onError = () => {
        sock.removeEventListener('open', onOpen);
        sock.removeEventListener('close', onEarlyClose);
        resume(Effect.fail(new Error('Upstream Chromium WebSocket error during connect')));
      };
      const onEarlyClose = () => {
        sock.removeEventListener('open', onOpen);
        sock.removeEventListener('error', onError);
        resume(Effect.fail(new Error('Upstream Chromium WebSocket closed during connect')));
      };
      sock.addEventListener('open', onOpen, { once: true });
      sock.addEventListener('error', onError, { once: true });
      sock.addEventListener('close', onEarlyClose, { once: true });
      return Effect.sync(() => {
        sock.removeEventListener('open', onOpen);
        sock.removeEventListener('error', onError);
        sock.removeEventListener('close', onEarlyClose);
        try {
          sock.close();
        } catch {
          // ignore
        }
      });
    }).pipe(
      Effect.result,
      Effect.map((result) => ({ kind: 'open' as const, result })),
    ),
    Deferred.await(closedDeferred).pipe(
      Effect.map((ended) => ({ kind: 'closed' as const, ended })),
    ),
  );

  if (openOutcome.kind === 'closed') {
    if (openOutcome.ended === 'client') {
      yield* lease.beginDeparture();
    }
    return;
  }

  if (openOutcome.result._tag === 'Failure') {
    closeOrigin = 'upstream';
    yield* Effect.logWarning('CDP proxy could not connect to upstream Chromium').pipe(
      Effect.annotateLogs({
        browserSessionId: lease.browserSessionId,
        cause: errorMessage(openOutcome.result.failure),
      }),
    );
    return;
  }

  upstream = openOutcome.result.success;
  upstream.addEventListener('message', (event) => {
    const text = rawMessageToString(event.data);
    if (text !== null) {
      dispatchUpstreamMessage(text);
    }
  });
  upstream.addEventListener('close', () => {
    protocol.rejectAllInternal('Upstream CDP socket closed');
    if (closeOrigin === 'shutdown') {
      closeOrigin = 'upstream';
    }
    Deferred.doneUnsafe(closedDeferred, Exit.succeed('upstream'));
  });
  upstream.addEventListener('error', () => {
    protocol.rejectAllInternal('Upstream CDP socket errored');
    if (closeOrigin === 'shutdown') {
      closeOrigin = 'upstream';
    }
    Deferred.doneUnsafe(closedDeferred, Exit.succeed('upstream'));
  });

  // Start per-connection latest-wins raw-param metrics mirror worker.
  mirrorFiber = yield* Effect.forever(
    Queue.take(mirrorQueue).pipe(
      Effect.flatMap((item) => lease.mirrorAgentViewport(item.rawParams)),
    ),
  ).pipe(Effect.forkScoped);

  // Startup tab discovery: stops immediately on timeout/interruption via AbortSignal,
  // and returns an explicit outcome so degraded state is never silent.
  const discoverOwningTab = Effect.tryPromise({
    try: async (signal): Promise<'matched' | 'not_found'> => {
      if (signal.aborted) return 'not_found';
      const targetsResult = await sendInternal('Target.getTargets', {
        filter: [{ type: 'tab' }],
      });
      if (signal.aborted) return 'not_found';
      const targetInfos = Array.isArray(targetsResult.targetInfos) ? targetsResult.targetInfos : [];
      for (const info of targetInfos) {
        if (signal.aborted) return 'not_found';
        if (!isPlainRecord(info) || typeof info.targetId !== 'string') continue;
        const tabId = info.targetId;
        let probeTabSessionId: string | undefined;
        let matched = false;
        try {
          const attachRes = await sendInternal('Target.attachToTarget', {
            targetId: tabId,
            flatten: true,
          });
          if (typeof attachRes.sessionId !== 'string') continue;
          probeTabSessionId = attachRes.sessionId;
          protocol.recordProbeSession(probeTabSessionId);
          if (signal.aborted) return 'not_found';

          const currentProbeId = probeTabSessionId;
          onDiscoveryEvent = (msg) => {
            if (msg.method !== 'Target.attachedToTarget') return;
            if (msg.sessionId !== currentProbeId) return;
            const params = isPlainRecord(msg.params) ? msg.params : undefined;
            if (typeof params?.sessionId === 'string') {
              protocol.recordProbeSession(params.sessionId);
            }
            const childInfo = isPlainRecord(params?.targetInfo) ? params.targetInfo : undefined;
            if (childInfo?.targetId === lease.cdpTargetId) {
              matched = true;
            }
          };

          await sendInternal(
            'Target.setAutoAttach',
            {
              autoAttach: true,
              waitForDebuggerOnStart: false,
              flatten: true,
              filter: [{ type: 'page' }],
            },
            probeTabSessionId,
          );
          if (matched) {
            protocol.admitOwningTab(tabId);
            return 'matched';
          }
        } catch {
          // Sibling tab may have closed mid-discovery; skip and continue unless aborted.
        } finally {
          onDiscoveryEvent = null;
          if (probeTabSessionId !== undefined) {
            await sendInternal('Target.detachFromTarget', {
              sessionId: probeTabSessionId,
            }).catch(() => {
              // Ignore detach errors if the tab already closed.
            });
          }
        }
      }
      return 'not_found';
    },
    catch: (cause) => new Error(errorMessage(cause)),
  }).pipe(Effect.timeoutOption(Duration.millis(discoveryTimeoutMs)));

  const discoveryRace = yield* Effect.raceFirst(
    discoverOwningTab.pipe(
      Effect.result,
      Effect.map((result) => ({ kind: 'done' as const, result })),
    ),
    Deferred.await(closedDeferred).pipe(
      Effect.map((ended) => ({ kind: 'closed' as const, ended })),
    ),
  );

  if (discoveryRace.kind === 'closed') {
    if (discoveryRace.ended === 'client') {
      yield* lease.beginDeparture();
    }
    return;
  }

  let discoveryOutcome: DiscoveryOutcome;
  let discoveryError: string | undefined;
  if (discoveryRace.result._tag === 'Failure') {
    discoveryOutcome = 'failed';
    discoveryError = errorMessage(discoveryRace.result.failure);
  } else if (Option.isNone(discoveryRace.result.success)) {
    discoveryOutcome = 'timed_out';
  } else {
    discoveryOutcome = discoveryRace.result.success.value;
  }

  onDiscoveryEvent = null;
  protocol.markReady();

  if (discoveryOutcome === 'matched') {
    yield* Effect.logInfo('Agent CDP connection ready').pipe(
      Effect.annotateLogs({
        browserSessionId: lease.browserSessionId,
        tabDiscovery: discoveryOutcome,
      }),
    );
  } else {
    yield* Effect.logWarning(
      'CDP proxy continuing without owning tab in scope after incomplete tab discovery',
    ).pipe(
      Effect.annotateLogs({
        browserSessionId: lease.browserSessionId,
        tabDiscovery: discoveryOutcome,
        ...(discoveryError !== undefined ? { cause: discoveryError } : {}),
      }),
    );
  }

  // Drain messages queued during startup discovery.
  while (queuedClientMessages.length > 0) {
    if (droppingClientMessages) break;
    const next = queuedClientMessages.shift()!;
    dispatchClientMessage(next);
  }

  // Wait until client closes, connection is evicted, upstream closes, or server shuts down.
  const endKind = yield* Deferred.await(closedDeferred);
  if (endKind === 'client') {
    yield* lease.beginDeparture();
  }
});
