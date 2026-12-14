import type { Effect } from 'effect';
import type { FastifyContextConfig, FastifyInstance } from 'fastify';

import {
  apiBasePath,
  apiSuccessResponseSchema,
  type AnyApiBinaryUploadEndpoint,
  type ApiBinaryUploadEndpointOutput,
  type ApiBinaryUploadEndpointParams,
  type ApiBinaryUploadEndpointQuery,
} from '@isagi/shared/contracts';

import {
  runEndpoint,
  type ApiRejected,
  type HandlerError,
  type Rejection,
} from './endpoint.js';
import { sendApiError, unhandledApiError, type ApiRouteContext } from './errors.js';
import {
  httpExchange,
  runRouteRequest,
  type ApiHttpExchange,
  type RouteRuntime,
} from './route-runtime.js';

export type BinaryUploadRejection<Endpoint extends AnyApiBinaryUploadEndpoint> =
  Rejection<Endpoint>;

export type BinaryUploadHandlerError<Endpoint extends AnyApiBinaryUploadEndpoint> =
  HandlerError<Endpoint>;

export interface BinaryUploadRequest<Endpoint extends AnyApiBinaryUploadEndpoint> {
  readonly endpointId: string;
  readonly requestId: string;
  readonly body: Buffer;
  readonly mediaType: string;
  readonly params: ApiBinaryUploadEndpointParams<Endpoint>;
  readonly query: ApiBinaryUploadEndpointQuery<Endpoint>;
  readonly reject: (
    rejection: BinaryUploadRejection<Endpoint>,
  ) => Effect.Effect<never, ApiRejected<BinaryUploadRejection<Endpoint>>>;
  readonly http: ApiHttpExchange;
}

export type BinaryUploadHandler<Endpoint extends AnyApiBinaryUploadEndpoint, A, R> = (
  request: BinaryUploadRequest<Endpoint>,
) => Effect.Effect<A, BinaryUploadHandlerError<Endpoint>, R>;

export interface RegisterBinaryUploadEndpointOptions {
  readonly config?: FastifyContextConfig;
}

/** Verifies magic bytes for supported image media types; fails closed for unknown media types. */
export function hasValidImageMagicBytes(mediaType: string, bytes: Uint8Array): boolean {
  switch (mediaType) {
    case 'image/png':
      return (
        bytes.length >= 8 &&
        bytes[0] === 0x89 &&
        bytes[1] === 0x50 &&
        bytes[2] === 0x4e &&
        bytes[3] === 0x47 &&
        bytes[4] === 0x0d &&
        bytes[5] === 0x0a &&
        bytes[6] === 0x1a &&
        bytes[7] === 0x0a
      );
    case 'image/jpeg':
      return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    case 'image/webp':
      return (
        bytes.length >= 12 &&
        bytes[0] === 0x52 &&
        bytes[1] === 0x49 &&
        bytes[2] === 0x46 &&
        bytes[3] === 0x46 &&
        bytes[8] === 0x57 &&
        bytes[9] === 0x45 &&
        bytes[10] === 0x42 &&
        bytes[11] === 0x50
      );
    case 'image/gif':
      return (
        bytes.length >= 6 &&
        bytes[0] === 0x47 &&
        bytes[1] === 0x49 &&
        bytes[2] === 0x46 &&
        bytes[3] === 0x38 &&
        (bytes[4] === 0x37 || bytes[4] === 0x39) &&
        bytes[5] === 0x61
      );
    default:
      return false;
  }
}

function normalizeMediaType(contentType: string | undefined): string {
  if (!contentType) return '';
  return contentType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
}

/**
 * Registers a raw binary upload endpoint inside an encapsulated Fastify plugin that removes
 * inherited JSON/text parsers, enforces `allowedMediaTypes` and `maxBytes`, checks non-empty
 * image magic bytes, maps Fastify parser errors onto contract errors, and delegates route
 * decoding/encoding/error-handling to the shared `runEndpoint` pipeline.
 */
export function registerBinaryUploadEndpoint<Endpoint extends AnyApiBinaryUploadEndpoint, R>(
  fastify: FastifyInstance,
  runtime: RouteRuntime<R>,
  endpoint: Endpoint,
  handle: BinaryUploadHandler<Endpoint, ApiBinaryUploadEndpointOutput<Endpoint>, NoInfer<R>>,
  options: RegisterBinaryUploadEndpointOptions = {},
) {
  const successSchema = apiSuccessResponseSchema(endpoint.output);
  const allowedMediaTypes = [...endpoint.allowedMediaTypes];

  fastify.register((scope, _opts, done) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser(
      allowedMediaTypes,
      { parseAs: 'buffer', bodyLimit: endpoint.maxBytes },
      (_request, body, parserDone) => {
        parserDone(null, body);
      },
    );

    scope.setErrorHandler((error, request, reply) => {
      const requestId = String(request.id);
      const code =
        typeof error === 'object' && error !== null && 'code' in error
          ? (error as { readonly code?: unknown }).code
          : undefined;
      if (code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
        return sendApiError(reply, {
          code: 'attachment_too_large',
          status: 413,
          message: `Upload exceeds maximum size of ${endpoint.maxBytes} bytes.`,
          requestId,
          data: { maxBytes: endpoint.maxBytes },
        });
      }
      if (code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE') {
        return sendApiError(reply, {
          code: 'invalid_attachment',
          status: 400,
          message: 'Unsupported attachment media type.',
          requestId,
        });
      }
      return sendApiError(reply, unhandledApiError({ endpointId: endpoint.id, requestId }, error));
    });

    scope.route({
      method: endpoint.method,
      url: `${apiBasePath}${endpoint.path}`,
      ...(options.config === undefined ? {} : { config: options.config }),
      handler: async (request, reply) => {
        const context: ApiRouteContext = {
          endpointId: endpoint.id,
          requestId: String(request.id),
        };
        const mediaType = normalizeMediaType(request.headers['content-type']);
        const body = request.body;
        if (!Buffer.isBuffer(body) || body.length === 0) {
          return sendApiError(reply, {
            code: 'invalid_attachment',
            status: 400,
            message: 'Attachment body must not be empty.',
            requestId: context.requestId,
          });
        }
        if (!hasValidImageMagicBytes(mediaType, body)) {
          return sendApiError(reply, {
            code: 'invalid_attachment',
            status: 400,
            message: `Attachment bytes do not match declared media type ${mediaType}.`,
            requestId: context.requestId,
          });
        }

        const result = await runRouteRequest(
          runtime,
          request,
          reply,
          context,
          runEndpoint(
            endpoint,
            {
              requestId: context.requestId,
              body: undefined,
              params: request.params,
              query: request.query,
              http: httpExchange(request, reply),
            },
            (apiReq) =>
              handle({
                endpointId: apiReq.endpointId,
                requestId: apiReq.requestId,
                body,
                mediaType,
                params: apiReq.params,
                query: apiReq.query,
                reject: apiReq.reject,
                http: apiReq.http,
              }),
            successSchema,
          ),
          (sent) => sent.outcome,
        );
        if (result.clientGone) return;
        if (result._tag === 'Rejected') {
          return sendApiError(reply, unhandledApiError(context, result.cause));
        }
        return reply.status(result.value.status).send(result.value.body);
      },
    });

    done();
  });
}
