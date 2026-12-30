import type http from 'node:http';

import { Effect } from 'effect';
import type { FastifyReply, FastifyRequest } from 'fastify';

import type { EditorProxyUnavailableError } from '@isagi/shared/contracts';

import { withoutRuntimeCredentials } from '../../access/index.js';
import { errorMessage, forwardHttp, forwardUpgrade } from '../../platform/http/index.js';
import { editorUpstreamHost, editorUpstreamOrigin } from '../contexts/launch-spec.js';
import { EditorContextService } from '../contexts/service.js';
import { editorProxyRequestTarget } from './target.js';

/**
 * One proxied exchange, run after the route hook admitted the origin and hijacked the reply: resolve the context's live
 * incarnation, then forward the request to its listen socket, as plain HTTP or as an upgrade.
 *
 * Hijacking removed Fastify's own abort and timeout handling, so each forward owns client-disconnect handling from its
 * first moment (the lifecycle rule in `platform/http/reverse-proxy.ts`). There is no timeout and no retry; shutdown
 * interrupts the fiber, which ends the forward the same way a disconnect does.
 */
export const proxyExchange = (input: {
  readonly request: FastifyRequest;
  readonly reply: FastifyReply;
  readonly agent: http.Agent;
}): Effect.Effect<void, never, EditorContextService> => {
  const { request, reply, agent } = input;
  const target = editorProxyRequestTarget(request.raw.url ?? '');
  const editorContextId = target?.editorContextId ?? null;
  return Effect.gen(function* () {
    // Every upgrade, whatever protocol it names, reaches Fastify through `@fastify/websocket`'s `upgrade` listener,
    // which marks it here. A header test would send a non-WebSocket upgrade down the HTTP path, whose body the parser
    // never reads; forwarding every upgrade verbatim lets Code Server answer or refuse it.
    const upgrade = request.ws === true;
    const location =
      target === null
        ? null
        : yield* EditorContextService.use((editors) => editors.proxyTarget(target.editorContextId));
    if (target === null || location === null) {
      // Not logged: a stale tab after a restart, or an editor that just stopped, is ordinary.
      answerUnavailable({ request, reply, upgrade, editorContextId, reason: 'not_running' });
      return;
    }

    const forward = {
      request,
      reply,
      path: target.path,
      upstream: { socketPath: location.socketPath },
      headers: upstreamRequestHeaders(request.raw.rawHeaders),
    };
    const ending = yield* upgrade ? forwardUpgrade(forward) : forwardHttp({ ...forward, agent });
    if (ending._tag === 'unreachable') {
      yield* Effect.logWarning('Editor proxy could not reach Code Server').pipe(
        Effect.annotateLogs({
          socketPath: location.socketPath,
          upgrade,
          cause: errorMessage(ending.cause),
        }),
      );
      answerUnavailable({
        request,
        reply,
        upgrade,
        editorContextId,
        reason: 'upstream_unreachable',
      });
    }
  }).pipe(Effect.annotateLogs({ editorContextId }));
};

/**
 * A request's raw headers as Code Server receives them, for both proxy legs.
 *
 * The runtime has already admitted the request's origin (`route.ts`), so Code Server's own Origin-against-Host check
 * must not decide it a second time by a different rule: `Host` becomes the incarnation's fixed upstream host, and an
 * `Origin`, when the client sent one, becomes the matching upstream origin. `Forwarded` and every `X-Forwarded-*`
 * header are dropped: the runtime does not vouch for them, and Code Server would otherwise trust a client-supplied
 * host over the one the runtime presents. The runtime's own credentials are dropped too (`withoutRuntimeCredentials`).
 * Everything else, including other cookies, passes unchanged.
 */
export function upstreamRequestHeaders(rawHeaders: readonly string[]): string[] {
  const kept: string[] = ['Host', editorUpstreamHost];
  const credentialless = withoutRuntimeCredentials(rawHeaders);
  for (let index = 0; index + 1 < credentialless.length; index += 2) {
    const name = credentialless[index]!;
    const lower = name.toLowerCase();
    if (lower === 'host' || lower === 'forwarded' || lower.startsWith('x-forwarded-')) continue;
    if (lower === 'origin') {
      kept.push(name, editorUpstreamOrigin);
      continue;
    }
    kept.push(name, credentialless[index + 1]!);
  }
  return kept;
}

const unavailableMessages = {
  not_running: (id: number | null) =>
    id === null ? 'No running editor for this address.' : `No running editor for context ${id}.`,
  upstream_unreachable: (id: number | null) => `The editor for context ${id} did not answer.`,
} as const;

/**
 * The proxy's own answer, written to `reply.raw` because the reply is hijacked. For an upgrade, `reply.raw` is
 * `@fastify/websocket`'s response bound to the client socket; the proxy closes that socket once the answer is sent,
 * since the plugin's `onResponse` cleanup never runs for a hijacked reply.
 */
function answerUnavailable(input: {
  readonly request: FastifyRequest;
  readonly reply: FastifyReply;
  readonly upgrade: boolean;
  readonly editorContextId: number | null;
  readonly reason: EditorProxyUnavailableError['data']['reason'];
}): void {
  const { request, reply, editorContextId, reason } = input;
  const response = reply.raw;
  const error: EditorProxyUnavailableError = {
    code: 'editor_proxy_unavailable',
    status: reason === 'not_running' ? 503 : 502,
    message: unavailableMessages[reason](editorContextId),
    requestId: String(request.id),
    data: { reason, editorContextId },
  };
  const socket = request.raw.socket;
  if (response.destroyed || response.headersSent) {
    if (input.upgrade) socket.destroy();
    return;
  }
  response.writeHead(error.status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify({ error }), () => {
    if (input.upgrade) socket.destroy();
  });
}
