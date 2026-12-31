import http from 'node:http';

import { Effect } from 'effect';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { withoutRuntimeCredentials } from '../access/index.js';
import {
  errorMessage,
  forwardHttp,
  forwardUpgrade,
  isAdmittedRuntimeOrigin,
  type RouteRuntime,
} from '../platform/http/index.js';
import { ChromiumHost } from './host/process.js';
import { BrowserService } from './session/service.js';

type DevToolsRequest =
  | { readonly kind: 'asset'; readonly path: string }
  | { readonly kind: 'page'; readonly path: string; readonly cdpTargetId: string }
  | { readonly kind: 'refused'; readonly status: 403 | 404 | 405 };

const refused = (status: 403 | 404 | 405): DevToolsRequest => ({ kind: 'refused', status });

/**
 * Plain segments only: no percent-encoding, backslash, empty segment or leading dot. An encoded or literal `..` can
 * therefore never reach Chromium, whatever it would have decoded it to.
 */
const plainPath = /^\/devtools\/(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*$/u;
const pagePath = /^\/devtools\/page\/([A-Za-z0-9-]{1,128})$/u;
/** Chromium's control endpoints, which would hand out the whole browser. */
const controlSegments = new Set(['browser', 'json', 'page']);

/**
 * What a `/devtools/…` request may reach on Chromium's debug port, decided from the raw URL. That port controls the
 * whole browser, so this is an allowlist: one page's socket, or the DevTools frontend's own files.
 */
export function classifyDevToolsRequest(input: {
  readonly rawUrl: string;
  readonly method: string;
  readonly upgrade: boolean;
}): DevToolsRequest {
  const queryStart = input.rawUrl.indexOf('?');
  const path = queryStart === -1 ? input.rawUrl : input.rawUrl.slice(0, queryStart);
  if (!plainPath.test(path)) return refused(403);

  if (input.upgrade) {
    const page = pagePath.exec(path);
    return page ? { kind: 'page', path, cdpTargetId: page[1]! } : refused(403);
  }

  const lower = path.toLowerCase();
  if (controlSegments.has(lower.split('/')[2]!)) return refused(403);
  // Every other document of the frontend (`inspector.html` above all) is a different app.
  if (lower.endsWith('.html') && path !== '/devtools/devtools_app.html') return refused(404);
  if (input.method !== 'GET' && input.method !== 'HEAD') return refused(405);
  return { kind: 'asset', path: input.rawUrl };
}

/**
 * A request's raw headers as Chromium's debug port receives them. The runtime has admitted the origin already, and
 * the port refuses any origin but its own, so `Host` and `Origin` become its own address.
 */
export function devToolsRequestHeaders(rawHeaders: readonly string[], debugPort: number): string[] {
  const authority = `127.0.0.1:${debugPort}`;
  const kept: string[] = ['Host', authority];
  const credentialless = withoutRuntimeCredentials(rawHeaders);
  for (let index = 0; index + 1 < credentialless.length; index += 2) {
    const name = credentialless[index]!;
    const lower = name.toLowerCase();
    if (lower === 'host' || lower === 'forwarded' || lower.startsWith('x-forwarded-')) continue;
    kept.push(name, lower === 'origin' ? `http://${authority}` : credentialless[index + 1]!);
  }
  return kept;
}

/** Headers with which Chromium keeps its frontend out of any other page's frame. */
const framingHeaders = new Set([
  'x-frame-options',
  'content-security-policy',
  'cross-origin-embedder-policy',
  'cross-origin-opener-policy',
  'cross-origin-resource-policy',
]);

/** Replaces Chromium's framing headers with one that lets only Isagi's own origin frame DevTools. */
export function devToolsResponseHeaders(rawHeaders: readonly string[]): string[] {
  const kept: string[] = ['Content-Security-Policy', "frame-ancestors 'self'"];
  for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
    if (framingHeaders.has(rawHeaders[index]!.toLowerCase())) continue;
    kept.push(rawHeaders[index]!, rawHeaders[index + 1]!);
  }
  return kept;
}

/**
 * Docked DevTools: Chromium's debug port, which only this machine can reach, served through the runtime at
 * `/devtools/…`. Registered after `@fastify/websocket` and behind the server's Host and access guards, like the editor
 * proxy. Everything is decided before the reply is hijacked and before anything is sent upstream.
 */
export function registerDevToolsProxy(
  fastify: FastifyInstance,
  runtime: RouteRuntime<BrowserService | ChromiumHost>,
): void {
  const agent = new http.Agent({ keepAlive: true });
  fastify.addHook('onClose', (_instance, done) => {
    agent.destroy();
    done();
  });

  fastify.all(
    '/devtools/*',
    {
      onRequest: (request, reply, done) => {
        // An opaque origin is refused because the forward presents every request as the debug port's own origin.
        if (request.headers.origin === 'null' || !isAdmittedRuntimeOrigin(request)) {
          reply.code(403).send('Forbidden');
          return;
        }
        const target = classifyDevToolsRequest({
          rawUrl: request.raw.url ?? '',
          method: request.raw.method ?? 'GET',
          upgrade: request.ws === true,
        });
        if (target.kind === 'refused') {
          reply.code(target.status).send(http.STATUS_CODES[target.status]);
          return;
        }
        reply.hijack();
        runtime.runFork(devToolsExchange({ request, reply, agent, target }));
        done();
      },
    },
    () => {
      // Unreachable: the route's `onRequest` hook answers or hijacks every request before the handler could run.
      throw new Error('The DevTools proxy handler ran without its onRequest hook.');
    },
  );
}

const devToolsExchange = (input: {
  readonly request: FastifyRequest;
  readonly reply: FastifyReply;
  readonly agent: http.Agent;
  readonly target: Exclude<DevToolsRequest, { readonly kind: 'refused' }>;
}): Effect.Effect<void, never, BrowserService | ChromiumHost> =>
  Effect.gen(function* () {
    const { request, reply, agent, target } = input;
    const service = yield* BrowserService;
    const host = yield* ChromiumHost;

    // Only a live pane's own window; never a sidebar preview, a closed page or an unknown id.
    if (target.kind === 'page' && !(yield* service.resolveDevToolsTarget(target.cdpTargetId))) {
      answer(input, 404);
      return;
    }
    const debugPort = yield* host.debugPort;
    if (debugPort === null) {
      answer(input, 503);
      return;
    }

    const forward = {
      request,
      reply,
      path: target.path,
      upstream: { host: '127.0.0.1', port: debugPort },
      headers: devToolsRequestHeaders(request.raw.rawHeaders, debugPort),
    };
    if (target.kind === 'asset') {
      const ending = yield* forwardHttp({
        ...forward,
        agent,
        responseHeaders: devToolsResponseHeaders,
      });
      if (ending._tag === 'unreachable') yield* answerUnreachable(input, ending.cause);
      return;
    }

    // Attached before the socket opens, so DevTools never talks to a frozen page; released however it ends.
    yield* Effect.acquireUseRelease(
      service.onDevToolsAttach(target.cdpTargetId),
      (attached) =>
        Effect.gen(function* () {
          if (!attached) {
            answer(input, 404);
            return;
          }
          const ending = yield* forwardUpgrade(forward);
          if (ending._tag === 'unreachable') yield* answerUnreachable(input, ending.cause);
        }),
      (attached) => (attached ? service.onDevToolsDetach(target.cdpTargetId) : Effect.void),
    );
  });

const answerUnreachable = (
  input: { readonly request: FastifyRequest; readonly reply: FastifyReply },
  cause: unknown,
) =>
  Effect.logWarning('DevTools proxy could not reach Chromium').pipe(
    Effect.annotateLogs({ cause: errorMessage(cause) }),
    Effect.andThen(Effect.sync(() => answer(input, 502))),
  );

/** The proxy's own answer on a hijacked reply. An upgrade's socket is closed with it, as nothing else would. */
function answer(
  input: { readonly request: FastifyRequest; readonly reply: FastifyReply },
  status: 404 | 502 | 503,
): void {
  const response = input.reply.raw;
  const { socket } = input.request.raw;
  const upgrade = input.request.ws === true;
  if (response.destroyed || response.headersSent) {
    if (upgrade) socket.destroy();
    return;
  }
  response.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
  response.end(http.STATUS_CODES[status], () => {
    if (upgrade) socket.destroy();
  });
}
