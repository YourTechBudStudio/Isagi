import { randomUUID } from 'node:crypto';

import { Clock, Duration, Effect, Fiber, Option, Queue, Schema, Stream } from 'effect';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import {
  apiBasePath,
  apiEndpoints,
  apiSuccessResponseSchema,
  BROWSER_STREAM_CLOSE_CODES,
  BROWSER_UPLOAD_MAX_BYTES,
  BROWSER_UPLOAD_MAX_FILES,
  browserContentEndpoints,
  browserEventStreamEndpoints,
  browserStreamClientMessageSchema,
  browserStreamWebSocketEndpoint,
  browserTargetIdSchema,
  browserTargetRouteParamsSchema,
  browserUploadEndpoint,
  browserUploadOutputSchema,
  browserUploadQuerySchema,
  type BrowserControlRequestEvent,
  type BrowserControlState,
  type BrowserStreamClientMessage,
  type BrowserStreamErrorCode,
  type BrowserStreamServerControlMessage,
} from '@isagi/shared/contracts';

import {
  acquireBinaryWsConnection,
  isAdmittedRuntimeOrigin,
  registerApiEndpoint,
  registerContentEndpoint,
  registerEventStreamEndpoint,
  sendApiError,
  type BinaryWebSocketLike,
  type BinaryWsConnection,
  type Rejection,
  type RouteRuntime,
} from '../platform/http/index.js';
import {
  BrowserControlHeldByAgent,
  BrowserControlHeldByHuman,
  BrowserHostSetupRequired,
  BrowserLaunchFailed,
  BrowserRejected,
  BrowserUnavailable,
  BrowserUploadTooLarge,
  type BrowserControlError,
  type BrowserDomainError,
} from './errors.js';
import { parseMultipartUpload, UPLOAD_MULTIPART_BODY_LIMIT } from './session/bridges.js';
import { LATENCY_PROBE, makeFrameWindow, MAX_SOCKET_BUFFER_BYTES } from './session/frame-window.js';
import { DEFAULT_QUALITY, MAX_FRAME_HEIGHT, MAX_FRAME_WIDTH } from './session/screencast.js';
import { BrowserService } from './session/service.js';
import type { BrowserLiveState } from './types.js';

type BrowserTargetRejection = Rejection<typeof apiEndpoints.browser.navigate>;

export function mapBrowserRejectedError(error: BrowserRejected) {
  return {
    code: 'browser_rejected' as const,
    status: 400 as const,
    message: error.message,
    data: {
      reason: error.reason,
      ...(error.targetId === undefined ? {} : { targetId: error.targetId }),
      ...(error.browserSessionId === undefined ? {} : { browserSessionId: error.browserSessionId }),
      ...(error.diagnostic === undefined ? {} : { diagnostic: error.diagnostic }),
    },
  };
}

export function mapBrowserDomainError(
  error: BrowserDomainError | BrowserControlError | BrowserUploadTooLarge,
): BrowserTargetRejection {
  if (error instanceof BrowserRejected) {
    return mapBrowserRejectedError(error);
  }
  if (error instanceof BrowserControlHeldByHuman) {
    return {
      code: 'BROWSER_CONTROL_HELD_BY_HUMAN',
      status: 423,
      message: 'Browser control is currently held by a human.',
      data: {
        browserSessionId: error.browserSessionId,
        idleExpiresAt: error.idleExpiresAt,
      },
    };
  }
  if (error instanceof BrowserControlHeldByAgent) {
    return {
      code: 'BROWSER_CONTROL_HELD_BY_AGENT',
      status: 423,
      message: 'Browser control is currently held by an agent.',
      data: {
        browserSessionId: error.browserSessionId,
        leaseExpiresAt: error.leaseExpiresAt,
      },
    };
  }
  if (error instanceof BrowserUploadTooLarge) {
    return {
      code: 'browser_upload_too_large',
      status: 413,
      message: error.message,
      data: {
        maxBytes: error.maxBytes,
        maxFiles: error.maxFiles,
      },
    };
  }
  if (error instanceof BrowserUnavailable) {
    return {
      code: 'browser_rejected',
      status: 400,
      message: 'Chromium is not ready yet.',
      data: {
        reason: 'browser_unavailable',
        ...(error.browserSessionId === undefined
          ? {}
          : { browserSessionId: error.browserSessionId }),
        ...(error.diagnostic === null ? {} : { diagnostic: error.diagnostic }),
      },
    };
  }
  if (error instanceof BrowserLaunchFailed) {
    return {
      code: 'browser_launch_failed',
      status: error.status ?? 503,
      message: 'Could not start or reach Chromium.',
      data: {
        reason: error.reason,
        ...(error.browserSessionId === undefined
          ? {}
          : { browserSessionId: error.browserSessionId }),
        diagnostic: error.diagnostic,
      },
    };
  }
  if (error instanceof BrowserHostSetupRequired) {
    return {
      code: 'browser_host_setup_required',
      status: 503,
      message: 'Host setup is required before Chromium can run.',
      data: {
        reason: error.reason,
        ...(error.browserSessionId === undefined
          ? {}
          : { browserSessionId: error.browserSessionId }),
        missingLibraries: [...error.missingLibraries],
        diagnostic: error.diagnostic,
      },
    };
  }
  const exhaustive: never = error;
  return exhaustive;
}

/**
 * Registers the browser-target routes owned by `BrowserService`.
 * `open`, `open-for-url` and `promote` are registered in `environment/surfaces/api.ts` because
 * `SurfaceService` owns placement and `browser/` never imports `environment/`.
 */
export function registerBrowserRoutes(
  fastify: FastifyInstance,
  runtime: RouteRuntime<BrowserService>,
): void {
  registerApiEndpoint(fastify, runtime, apiEndpoints.browser.createEphemeral, (request) =>
    BrowserService.use((s) => s.createArtifactPreview(request.body)).pipe(
      Effect.catchTags({
        BrowserRejected: (e) => request.reject(mapBrowserDomainError(e)),
        BrowserUnavailable: (e) => request.reject(mapBrowserDomainError(e)),
        BrowserLaunchFailed: (e) => request.reject(mapBrowserDomainError(e)),
        BrowserHostSetupRequired: (e) => request.reject(mapBrowserDomainError(e)),
      }),
    ),
  );

  registerApiEndpoint(fastify, runtime, apiEndpoints.browser.closeEphemeral, (request) =>
    BrowserService.use((s) => s.closeEphemeral(request.params.targetId)).pipe(
      Effect.catchTag('BrowserRejected', (e) => request.reject(mapBrowserDomainError(e))),
    ),
  );

  registerApiEndpoint(fastify, runtime, apiEndpoints.browser.navigate, (request) =>
    BrowserService.use((s) => s.navigate(request.params.targetId, request.body.url)).pipe(
      Effect.catchTags({
        BrowserRejected: (e) => request.reject(mapBrowserDomainError(e)),
        BrowserControlHeldByAgent: (e) => request.reject(mapBrowserDomainError(e)),
      }),
    ),
  );

  registerApiEndpoint(fastify, runtime, apiEndpoints.browser.goBack, (request) =>
    BrowserService.use((s) => s.goBack(request.params.targetId)).pipe(
      Effect.catchTags({
        BrowserRejected: (e) => request.reject(mapBrowserDomainError(e)),
        BrowserControlHeldByAgent: (e) => request.reject(mapBrowserDomainError(e)),
      }),
    ),
  );

  registerApiEndpoint(fastify, runtime, apiEndpoints.browser.goForward, (request) =>
    BrowserService.use((s) => s.goForward(request.params.targetId)).pipe(
      Effect.catchTags({
        BrowserRejected: (e) => request.reject(mapBrowserDomainError(e)),
        BrowserControlHeldByAgent: (e) => request.reject(mapBrowserDomainError(e)),
      }),
    ),
  );

  registerApiEndpoint(fastify, runtime, apiEndpoints.browser.reload, (request) =>
    BrowserService.use((s) => s.reload(request.params.targetId, request.body.hard)).pipe(
      Effect.catchTags({
        BrowserRejected: (e) => request.reject(mapBrowserDomainError(e)),
        BrowserControlHeldByAgent: (e) => request.reject(mapBrowserDomainError(e)),
      }),
    ),
  );

  registerApiEndpoint(fastify, runtime, apiEndpoints.browser.restartTarget, (request) =>
    BrowserService.use((s) => s.restartTarget(request.params.targetId)).pipe(
      Effect.catchTags({
        BrowserRejected: (e) => request.reject(mapBrowserDomainError(e)),
        BrowserControlHeldByAgent: (e) => request.reject(mapBrowserDomainError(e)),
        BrowserUnavailable: (e) => request.reject(mapBrowserDomainError(e)),
        BrowserLaunchFailed: (e) => request.reject(mapBrowserDomainError(e)),
        BrowserHostSetupRequired: (e) => request.reject(mapBrowserDomainError(e)),
      }),
    ),
  );

  registerApiEndpoint(fastify, runtime, apiEndpoints.browser.setDevicePreset, (request) =>
    BrowserService.use((s) => s.setDevicePreset(request.params.targetId, request.body)).pipe(
      Effect.catchTags({
        BrowserRejected: (e) => request.reject(mapBrowserDomainError(e)),
        BrowserControlHeldByAgent: (e) => request.reject(mapBrowserDomainError(e)),
      }),
    ),
  );

  registerApiEndpoint(fastify, runtime, apiEndpoints.browser.takeControl, (request) =>
    BrowserService.use((s) => s.takeControl(request.params.browserSessionId)).pipe(
      Effect.catchTag('BrowserRejected', (e) => request.reject(mapBrowserDomainError(e))),
    ),
  );

  registerApiEndpoint(fastify, runtime, apiEndpoints.browser.releaseControl, (request) =>
    BrowserService.use((s) =>
      s.releaseControl(request.params.browserSessionId, request.body.actor),
    ).pipe(
      Effect.catchTags({
        BrowserRejected: (e) => request.reject(mapBrowserDomainError(e)),
        BrowserControlHeldByHuman: (e) => request.reject(mapBrowserDomainError(e)),
        BrowserControlHeldByAgent: (e) => request.reject(mapBrowserDomainError(e)),
      }),
    ),
  );

  registerApiEndpoint(fastify, runtime, apiEndpoints.browser.respondControlRequest, (request) =>
    BrowserService.use((s) =>
      s.respondControlRequest(
        request.params.browserSessionId,
        request.params.requestId,
        request.body.decision,
      ),
    ).pipe(Effect.catchTag('BrowserRejected', (e) => request.reject(mapBrowserDomainError(e)))),
  );

  registerEventStreamEndpoint(
    fastify,
    runtime,
    browserEventStreamEndpoints.requestControl,
    (request) =>
      BrowserService.use((s) =>
        s.requestControl(request.params.browserSessionId, request.body.timeoutSeconds),
      ).pipe(
        Effect.map((stream) =>
          Stream.map(stream, (event): BrowserControlRequestEvent => {
            if (event.type !== 'failed') return event;
            const mapped = mapBrowserDomainError(event.error);
            return {
              type: 'failed',
              error: {
                ...mapped,
                requestId: request.requestId,
              },
            };
          }),
        ),
        Effect.catchTags({
          BrowserRejected: (e) => request.reject(mapBrowserDomainError(e)),
          BrowserControlHeldByAgent: (e) => request.reject(mapBrowserDomainError(e)),
        }),
      ),
  );

  // Multipart file upload endpoint: encapsulated plugin with 50 MiB buffer headroom and a
  // scoped error handler mapping Fastify's body-limit error to `413 browser_upload_too_large`.
  const encodeUploadSuccess = Schema.encodeSync(
    apiSuccessResponseSchema(browserUploadOutputSchema),
  );
  fastify.register((scope, _opts, done) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser(
      'multipart/form-data',
      { parseAs: 'buffer', bodyLimit: UPLOAD_MULTIPART_BODY_LIMIT },
      (_req, body, parserDone) => {
        parserDone(null, body);
      },
    );

    scope.setErrorHandler((error, request, reply) => {
      const requestId = String(request.id);
      const code = (error as { readonly code?: string }).code;
      if (code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
        return sendApiError(reply, {
          code: 'browser_upload_too_large',
          status: 413,
          message: `Uploads are limited to ${BROWSER_UPLOAD_MAX_BYTES} bytes total.`,
          data: {
            maxBytes: BROWSER_UPLOAD_MAX_BYTES,
            maxFiles: BROWSER_UPLOAD_MAX_FILES,
          },
          requestId,
        });
      }
      if (code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE') {
        return sendApiError(reply, {
          code: 'api_validation_failed',
          status: 400,
          message: 'Upload requires multipart/form-data.',
          data: {
            part: 'body',
            issues: [{ path: '', message: 'Expected multipart/form-data content type.' }],
          },
          requestId,
        });
      }
      return sendApiError(reply, {
        code: 'api_internal_error',
        status: 500,
        message: 'Unexpected upload error.',
        data: {},
        requestId,
      });
    });

    scope.post(`${apiBasePath}${browserUploadEndpoint.path}`, async (request, reply) => {
      const requestId = String(request.id);
      const params = Schema.decodeUnknownOption(browserTargetRouteParamsSchema)(request.params);
      if (Option.isNone(params)) {
        return sendApiError(reply, {
          code: 'api_validation_failed',
          status: 400,
          message: 'Invalid browser target id.',
          data: {
            part: 'params',
            issues: [{ path: 'targetId', message: 'Invalid browser target id.' }],
          },
          requestId,
        });
      }
      const query = Schema.decodeUnknownOption(browserUploadQuerySchema)(request.query);
      if (Option.isNone(query)) {
        return sendApiError(reply, {
          code: 'api_validation_failed',
          status: 400,
          message: 'Missing or invalid chooserId.',
          data: {
            part: 'query',
            issues: [{ path: 'chooserId', message: 'chooserId is required.' }],
          },
          requestId,
        });
      }
      const contentType = request.headers['content-type'];
      const body = request.body;
      if (typeof contentType !== 'string' || !Buffer.isBuffer(body)) {
        return sendApiError(reply, {
          code: 'api_validation_failed',
          status: 400,
          message: 'Upload requires multipart/form-data.',
          data: {
            part: 'body',
            issues: [{ path: '', message: 'Expected multipart/form-data body.' }],
          },
          requestId,
        });
      }

      let parsedFiles;
      try {
        parsedFiles = await parseMultipartUpload(body, contentType);
      } catch (err) {
        if (err instanceof BrowserUploadTooLarge || err instanceof BrowserRejected) {
          const mapped = mapBrowserDomainError(err);
          return sendApiError(reply, { ...mapped, requestId });
        }
        return sendApiError(reply, {
          code: 'api_validation_failed',
          status: 400,
          message: 'Could not parse multipart upload payload.',
          data: {
            part: 'body',
            issues: [{ path: '', message: 'Malformed multipart/form-data body.' }],
          },
          requestId,
        });
      }

      const outcome = await runtime.runPromise(
        BrowserService.use((s) =>
          s.uploadFiles(params.value.targetId, query.value.chooserId, parsedFiles),
        ).pipe(Effect.result),
      );

      if (outcome._tag === 'Failure') {
        const mapped = mapBrowserDomainError(outcome.failure);
        return sendApiError(reply, { ...mapped, requestId });
      }

      return reply.code(200).send(
        encodeUploadSuccess({
          data: outcome.success,
          meta: { requestId },
        }),
      );
    });

    done();
  });

  // Flat download content endpoint (ADR 0010, attachment + nosniff + private no-store).
  registerContentEndpoint(
    fastify,
    runtime,
    browserContentEndpoints.downloadFile,
    (request) =>
      BrowserService.use((s) => s.openDownload(request.params.downloadId)).pipe(
        Effect.map((opened) => ({
          stream: opened.stream,
          mediaType: 'application/octet-stream',
          byteSize: opened.byteSize,
          filename: opened.fileName,
          cacheControl: 'private, no-store',
          noSniff: true,
        })),
        Effect.catchTag('BrowserRejected', (e) => request.reject(mapBrowserDomainError(e))),
      ),
    { attachment: () => true },
  );

  fastify.get(
    `${apiBasePath}${browserStreamWebSocketEndpoint.path}`,
    {
      websocket: true,
      preValidation: enforceBrowserStreamOrigin,
    },
    (socket, request) => {
      const params = request.params as { readonly targetId?: string };
      const query = request.query as {
        readonly maxWidth?: string;
        readonly maxHeight?: string;
        readonly quality?: string;
        readonly paused?: string;
      };
      runtime.runFork(
        Effect.scoped(
          streamBrowserTarget(socket as unknown as BinaryWebSocketLike, {
            rawTargetId: params.targetId ?? '',
            maxWidth: parseOptionalPositiveInt(query.maxWidth, MAX_FRAME_WIDTH),
            maxHeight: parseOptionalPositiveInt(query.maxHeight, MAX_FRAME_HEIGHT),
            quality: parseOptionalPositiveInt(query.quality, 100) ?? DEFAULT_QUALITY,
            paused: query.paused === 'true',
          }),
        ),
      );
    },
  );
}

/**
 * Browser stream origin guard per program design §3.5: rejects `Origin: null` as well as any
 * origin not admitted by `isAdmittedRuntimeOrigin`.
 */
function enforceBrowserStreamOrigin(
  request: FastifyRequest,
  reply: FastifyReply,
  done: () => void,
): void {
  const header = request.headers.origin;
  const origin = Array.isArray(header) ? header[0] : header;
  if (origin === 'null' || !isAdmittedRuntimeOrigin(request)) {
    reply.code(403).send('Forbidden');
    return;
  }
  done();
}

function parseOptionalPositiveInt(raw: string | undefined, max: number): number | undefined {
  if (raw === undefined || raw.length === 0) return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return Math.min(Math.round(parsed), max);
}

type StreamOutboundItem =
  | {
      readonly kind: 'frame';
      readonly data: Uint8Array;
      readonly ack: Effect.Effect<void>;
    }
  | { readonly kind: 'control'; readonly message: BrowserStreamServerControlMessage }
  | { readonly kind: 'close'; readonly code: number; readonly reason: string };

interface StreamQueryOptions {
  readonly rawTargetId: string;
  readonly maxWidth: number | undefined;
  readonly maxHeight: number | undefined;
  readonly quality: number;
  readonly paused: boolean;
}

function stateToControlMessage(
  state: BrowserLiveState,
  control: BrowserControlState | null,
): BrowserStreamServerControlMessage {
  return {
    type: 'state',
    url: state.url,
    title: state.title,
    canGoBack: state.canGoBack,
    canGoForward: state.canGoForward,
    isLoading: state.isLoading,
    status: state.status,
    devToolsTargetId: state.devToolsTargetId,
    debuggerPaused: state.debuggerPaused,
    viewport: state.viewport,
    navigationError: state.navigationError,
    control,
  };
}

function decodeClientStreamMessage(raw: string): Option.Option<BrowserStreamClientMessage> {
  try {
    return Schema.decodeUnknownOption(browserStreamClientMessageSchema)(JSON.parse(raw));
  } catch {
    return Option.none();
  }
}

function hostErrorToStreamError(
  error: BrowserUnavailable | BrowserLaunchFailed | BrowserHostSetupRequired,
): {
  readonly code: BrowserStreamErrorCode;
  readonly reason: string;
  readonly missingLibraries: readonly string[];
  readonly diagnostic: string | null;
} {
  if (error instanceof BrowserUnavailable) {
    return {
      code: 'browser_unavailable',
      reason: 'browser_unavailable',
      missingLibraries: [],
      diagnostic: error.diagnostic,
    };
  }
  if (error instanceof BrowserHostSetupRequired) {
    return {
      code: 'browser_host_setup_required',
      reason: error.reason,
      missingLibraries: [...error.missingLibraries],
      diagnostic: error.diagnostic,
    };
  }
  return {
    code: error.reason === 'chromium_crashed' ? 'chromium_crashed' : 'browser_launch_failed',
    reason: error.reason,
    missingLibraries: [],
    diagnostic: error.diagnostic,
  };
}

const streamBrowserTarget = Effect.fn('browser.streamConnection')(function* (
  socket: BinaryWebSocketLike,
  options: StreamQueryOptions,
) {
  const ws = yield* acquireBinaryWsConnection(socket);
  const service = yield* BrowserService;

  if (!Schema.is(browserTargetIdSchema)(options.rawTargetId)) {
    yield* ws.close(BROWSER_STREAM_CLOSE_CODES.TARGET_CLOSED, 'target_closed');
    return;
  }
  const targetId = options.rawTargetId;
  const viewerId = `ws:${randomUUID()}`;
  const outbound = yield* Queue.unbounded<StreamOutboundItem>();

  const attachResult = yield* service
    .attachViewer(targetId, {
      id: viewerId,
      paused: options.paused,
      maxWidth: options.maxWidth,
      maxHeight: options.maxHeight,
      quality: options.quality,
      onFrame: (frame) => {
        Queue.offerUnsafe(outbound, { kind: 'frame', data: frame.data, ack: frame.ack });
      },
      onClipboard: (text) => {
        Queue.offerUnsafe(outbound, {
          kind: 'control',
          message: { type: 'clipboard', text },
        });
      },
      onSelectMenu: (menu) => {
        Queue.offerUnsafe(outbound, {
          kind: 'control',
          message: { type: 'selectMenu', ...menu },
        });
      },
      onSelectMenuClosed: (selectId) => {
        Queue.offerUnsafe(outbound, {
          kind: 'control',
          message: { type: 'selectMenuClosed', selectId },
        });
      },
      onPageFocus: (focus) => {
        Queue.offerUnsafe(outbound, {
          kind: 'control',
          message: { type: 'pageFocus', focus },
        });
      },
      onDialog: (dialog) => {
        Queue.offerUnsafe(outbound, {
          kind: 'control',
          message: { type: 'dialog', ...dialog },
        });
      },
      onDialogClosed: (dialogId) => {
        Queue.offerUnsafe(outbound, {
          kind: 'control',
          message: { type: 'dialogClosed', dialogId },
        });
      },
      onFileChooser: (chooser) => {
        Queue.offerUnsafe(outbound, {
          kind: 'control',
          message: { type: 'fileChooser', ...chooser },
        });
      },
      onFileChooserClosed: (chooserId) => {
        Queue.offerUnsafe(outbound, {
          kind: 'control',
          message: { type: 'fileChooserClosed', chooserId },
        });
      },
      onDownload: (download) => {
        Queue.offerUnsafe(outbound, {
          kind: 'control',
          message: { type: 'download', ...download },
        });
      },
      onPopupOpened: (placement) => {
        Queue.offerUnsafe(outbound, {
          kind: 'control',
          message: { type: 'popupOpened', ...placement },
        });
      },
      onState: (state, control) => {
        Queue.offerUnsafe(outbound, {
          kind: 'control',
          message: stateToControlMessage(state, control ?? null),
        });
      },
      onAgentCursor: (cursor) => {
        Queue.offerUnsafe(outbound, {
          kind: 'control',
          message: cursor,
        });
      },
      onError: (err) => {
        Queue.offerUnsafe(outbound, {
          kind: 'control',
          message: {
            type: 'error',
            code: err.code,
            reason: err.reason,
            missingLibraries: [...err.missingLibraries],
            diagnostic: err.diagnostic,
          },
        });
      },
      onClose: (code, reason) => {
        Queue.offerUnsafe(outbound, { kind: 'close', code, reason });
      },
    })
    .pipe(Effect.result);

  if (attachResult._tag === 'Failure') {
    const failure = attachResult.failure;
    if (failure instanceof BrowserRejected) {
      yield* ws.close(BROWSER_STREAM_CLOSE_CODES.TARGET_CLOSED, 'target_closed');
      return;
    }
    if (
      failure instanceof BrowserUnavailable ||
      failure instanceof BrowserLaunchFailed ||
      failure instanceof BrowserHostSetupRequired
    ) {
      const payload = hostErrorToStreamError(failure);
      yield* ws.sendJson({ type: 'error', ...payload });
      yield* ws.close(BROWSER_STREAM_CLOSE_CODES.TERMINAL_ERROR, payload.reason);
      return;
    }
    yield* ws.close(BROWSER_STREAM_CLOSE_CODES.RECONNECT, 'reconnect');
    return;
  }

  const attachment = attachResult.success;

  // Per-viewer adaptive frame window, 1-slot superseding queue, and 8 MiB slow-viewer cut-off.
  const window = makeFrameWindow();
  let streamPaused = options.paused;
  let pending: { readonly data: Uint8Array; readonly ack: Effect.Effect<void> } | null = null;
  const held: Array<Effect.Effect<void> | null> = [];

  const checkBufferAndWrite = (
    wsConn: BinaryWsConnection,
    estimatedBytes: number,
    write: Effect.Effect<void>,
  ): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const buffered = yield* wsConn.bufferedAmount;
      if (buffered + estimatedBytes > MAX_SOCKET_BUFFER_BYTES) {
        yield* wsConn.terminate;
        return false;
      }
      yield* write;
      return true;
    });

  const sendFrame = (
    frame: { readonly data: Uint8Array; readonly ack: Effect.Effect<void> },
    now: number,
  ) =>
    Effect.gen(function* () {
      const probing = window.idle();
      if (probing) window.sent(now, true);
      window.sent(now, false);
      const releaseImmediately = window.fast();
      held.push(releaseImmediately ? null : frame.ack);

      const ok = yield* checkBufferAndWrite(
        ws,
        frame.data.byteLength + (probing ? 28 : 14),
        probing
          ? ws
              .sendBinary(LATENCY_PROBE, { compress: false })
              .pipe(Effect.andThen(ws.sendBinary(frame.data, { compress: false })))
          : ws.sendBinary(frame.data, { compress: false }),
      );
      if (releaseImmediately) {
        yield* Effect.forkScoped(frame.ack);
      }
      return ok;
    });

  yield* Effect.gen(function* () {
    const outFiber = yield* Effect.forever(
      Effect.gen(function* () {
        const item = yield* Queue.take(outbound);
        switch (item.kind) {
          case 'frame': {
            if (streamPaused) {
              yield* Effect.forkScoped(item.ack);
              return;
            }
            const now = yield* Clock.currentTimeMillis;
            const superseded = pending;
            const canSend = window.canSend(now);
            pending = canSend ? null : item;
            if (superseded) {
              yield* Effect.forkScoped(superseded.ack);
            }
            if (canSend) {
              yield* sendFrame(item, now);
            }
            return;
          }
          case 'control': {
            const bytes = Buffer.byteLength(JSON.stringify(item.message)) + 14;
            yield* checkBufferAndWrite(ws, bytes, ws.sendJson(item.message));
            return;
          }
          case 'close': {
            yield* ws.close(item.code, item.reason);
            return;
          }
        }
      }),
    ).pipe(Effect.forkScoped);

    const inputQueue = yield* Queue.unbounded<BrowserStreamClientMessage>();
    const inputFiber = yield* Stream.fromQueue(inputQueue)
      .pipe(Stream.runForEach((message) => attachment.handleInput(message)))
      .pipe(Effect.forkScoped);

    const inFiber = yield* ws.incoming
      .pipe(
        Stream.runForEach((raw) =>
          Effect.gen(function* () {
            const decoded = decodeClientStreamMessage(raw);
            if (Option.isNone(decoded)) return;
            const message = decoded.value;

            if (message.type === 'ack') {
              const now = yield* Clock.currentTimeMillis;
              const ackedKind = window.acked(now);
              const releasedAck = ackedKind === 'frame' ? held.shift() : null;
              const next = !streamPaused && window.canSend(now) ? pending : null;
              if (next !== null) pending = null;
              if (releasedAck) {
                yield* Effect.forkScoped(releasedAck);
              }
              if (next !== null) {
                yield* sendFrame(next, now);
              }
              return;
            }

            if (message.type === 'pause' || message.type === 'resume') {
              const nextPaused = message.type === 'pause';
              streamPaused = nextPaused;
              if (nextPaused && pending !== null) {
                const dropped = pending;
                pending = null;
                yield* Effect.forkScoped(dropped.ack);
              }
              // Started at once, so it takes its turn before a resize that follows it.
              yield* Effect.forkScoped(attachment.setPaused(nextPaused), {
                startImmediately: true,
              });
              return;
            }

            if (message.type === 'frameCap') {
              yield* Effect.forkScoped(attachment.setFrameCap(message.maxWidth, message.maxHeight));
              return;
            }

            if (message.type === 'leave') {
              yield* Effect.uninterruptible(attachment.handleInput(message));
              return;
            }

            if (
              message.type === 'dialogReply' ||
              message.type === 'selectReply' ||
              message.type === 'fileChooserCancel'
            ) {
              yield* Effect.forkScoped(attachment.handleInput(message));
              return;
            }

            Queue.offerUnsafe(inputQueue, message);
          }),
        ),
      )
      .pipe(Effect.forkScoped);

    yield* ws.closed;
    // Drain `inFiber` before interrupting/detaching so a `leave` frame sent immediately before
    // socket close finishes releasing human control before `detach` removes the viewer.
    yield* Effect.ignore(Fiber.await(inFiber).pipe(Effect.timeoutOption(Duration.millis(1_000))));
    yield* Effect.all(
      [outFiber, inFiber, inputFiber].map((f) => Effect.ignore(Fiber.interrupt(f))),
    );
  }).pipe(
    Effect.ensuring(
      Effect.gen(function* () {
        if (pending !== null) {
          const dropped = pending;
          pending = null;
          yield* dropped.ack;
        }
        while (held.length > 0) {
          const ack = held.shift();
          if (ack) yield* ack;
        }
        yield* attachment.detach;
      }),
    ),
  );
});
