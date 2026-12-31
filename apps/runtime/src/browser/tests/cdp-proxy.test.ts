import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import websocket from '@fastify/websocket';
import { Deferred, Effect, Exit, Layer } from 'effect';
import Fastify from 'fastify';

import {
  BROWSER_CDP_CLOSE_CODES,
  type BrowserStreamAgentCursorMessage,
  type BrowserViewportState,
} from '@isagi/shared/contracts';

import { InternalEvents } from '../../platform/events/index.js';
import type { RouteRuntime } from '../../platform/http/index.js';
import { withListeningServer } from '../../platform/http/testing.js';
import { DataDirectory, DatabaseError, RuntimeDatabase } from '../../platform/persistence/index.js';
import { makeTestDataDirectory } from '../../platform/persistence/testing.js';
import { ProjectRepository } from '../../projects/index.js';
import { createCdpScopeProtocol, isLeaseRenewingMethod } from '../cdp-proxy-protocol.js';
import { registerCdpProxy, type RegisterCdpProxyOptions } from '../cdp-proxy.js';
import { BrowserRepository } from '../session/repository.js';
import { BrowserService, durableTargetId } from '../session/service.js';
import {
  BrowserTargetDriver,
  type BrowserTargetCallbacks,
  type BrowserTargetDriverShape,
  type LiveBrowserTarget,
} from '../session/target.js';
import { stubBrowserDownloadsStoreLayer, stubHeldPopupOverrides } from '../testing.js';
import { DEFAULT_BROWSER_VIEWPORT, type BrowserLiveState } from '../types.js';

interface RecordedTarget {
  readonly cdpTargetId: string;
  viewport: BrowserViewportState;
  readonly mirroredParams: Array<Record<string, unknown> | null>;
  readonly restoredStates: Array<{
    readonly viewport: BrowserViewportState;
    readonly focused: boolean;
  }>;
  callbacks: BrowserTargetCallbacks;
}

interface FakeDriverControls {
  readonly layer: Layer.Layer<BrowserTargetDriver>;
  readonly targets: RecordedTarget[];
  readonly stats: { ensureReadyCalls: number; createTargetCalls: number };
  wsEndpoint: string | null;
  mirrorHook:
    | ((cdpTargetId: string, raw: Record<string, unknown> | null) => Effect.Effect<void>)
    | null;
  restoreHook: ((cdpTargetId: string) => Effect.Effect<void>) | null;
  readonly triggerCrash: () => void;
}

function makeFakeDriver(initialWsEndpoint: string | null = null): FakeDriverControls {
  let seq = 0;
  const targets: RecordedTarget[] = [];
  const stats = { ensureReadyCalls: 0, createTargetCalls: 0 };
  const crashListeners = new Set<() => void>();

  const controls: FakeDriverControls = {
    layer: undefined as unknown as Layer.Layer<BrowserTargetDriver>,
    targets,
    stats,
    wsEndpoint: initialWsEndpoint,
    mirrorHook: null,
    restoreHook: null,
    triggerCrash: () => {
      for (const listener of crashListeners) listener();
    },
  };

  const driverShape: BrowserTargetDriverShape = {
    ensureReady: Effect.sync(() => {
      stats.ensureReadyCalls += 1;
    }),
    wsEndpoint: Effect.sync(() => controls.wsEndpoint),
    createTarget: (callbacks) =>
      Effect.sync(() => {
        stats.createTargetCalls += 1;
        const cdpTargetId = `page-target-${++seq}`;
        const rec: RecordedTarget = {
          cdpTargetId,
          viewport: DEFAULT_BROWSER_VIEWPORT,
          mirroredParams: [],
          restoredStates: [],
          callbacks,
        };
        targets.push(rec);
        const live: LiveBrowserTarget = {
          cdpTargetId,
          mainFrameId: cdpTargetId,
          frameIds: new Set([cdpTargetId]),
          isInitiallyLoaded: true,
          get viewport() {
            return rec.viewport;
          },
          beginNavigation: () => {},
          syncNavigationSeq: () => {},
          navigate: () => Effect.void,
          goBack: () => Effect.succeed(true),
          goForward: () => Effect.succeed(true),
          reload: () => Effect.succeed(true),
          startScreencast: () => Effect.void,
          stopScreencast: () => Effect.void,
          ackScreencastFrame: () => Effect.void,
          captureScreenshot: () => Effect.succeed(null),
          setViewport: (vp) =>
            Effect.sync(() => {
              rec.viewport = vp;
            }),
          mirrorAgentDeviceMetrics: (raw) =>
            Effect.gen(function* () {
              rec.mirroredParams.push(raw);
              if (controls.mirrorHook) {
                yield* controls.mirrorHook(cdpTargetId, raw);
              }
            }),
          restoreDeviceState: (viewport, opts) =>
            Effect.gen(function* () {
              if (controls.restoreHook) {
                yield* controls.restoreHook(cdpTargetId);
              }
              rec.viewport = viewport;
              rec.restoredStates.push({ viewport, focused: opts.focused });
            }),
          reloadForDevice: () => Effect.void,
          setDebuggerWatch: () => Effect.void,
          freeze: () => Effect.void,
          thaw: () => Effect.void,
          dispatchMouse: () => Effect.void,
          dispatchWheel: () => Effect.void,
          dispatchKey: () => Effect.void,
          insertText: () => Effect.void,
          replyDialog: () => Effect.succeed(true),
          replySelect: () => Effect.succeed(true),
          uploadFiles: () => Effect.succeed({ acceptedCount: 1 }),
          cancelFileChooser: () => Effect.succeed(true),
          close: () => Effect.void,
        };
        return live;
      }),
    adoptTarget: () => Effect.die(new Error('not used in cdp-proxy unit tests')),
    sendHeldPopupOverrides: stubHeldPopupOverrides,
    onCrash: (listener) => {
      crashListeners.add(listener);
      return () => {
        crashListeners.delete(listener);
      };
    },
    onPopupAttached: () => () => {},
    onTargetDestroyed: () => () => {},
    onDownloadEvent: () => () => {},
  };

  (controls as { layer: Layer.Layer<BrowserTargetDriver> }).layer = Layer.succeed(
    BrowserTargetDriver,
    driverShape,
  );
  return controls;
}

interface MockUpstreamSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(event: 'message', listener: (data: Buffer | string) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
}

interface MockUpstreamServer {
  readonly wsUrl: string;
  readonly received: Array<Record<string, unknown>>;
  readonly connections: MockUpstreamSocket[];
  readonly sendEventToAll: (event: Record<string, unknown>) => void;
  readonly close: () => Promise<void>;
}

async function startMockUpstream(
  onCommand: (
    msg: Record<string, unknown>,
    socket: MockUpstreamSocket,
    reply: (payload: Record<string, unknown>) => void,
  ) => void,
): Promise<MockUpstreamServer> {
  const app = Fastify({ logger: false });
  await app.register(websocket);
  const received: Array<Record<string, unknown>> = [];
  const connections: MockUpstreamSocket[] = [];

  app.get('/devtools/browser/mock', { websocket: true }, (rawSocket) => {
    const sock = rawSocket as unknown as MockUpstreamSocket;
    connections.push(sock);
    sock.on('message', (data) => {
      const parsed = JSON.parse(typeof data === 'string' ? data : data.toString('utf8')) as Record<
        string,
        unknown
      >;
      received.push(parsed);
      onCommand(parsed, sock, (payload) => {
        sock.send(JSON.stringify(payload));
      });
    });
  });

  await app.listen({ host: '127.0.0.1', port: 0 });
  const addr = app.server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    wsUrl: `ws://127.0.0.1:${port}/devtools/browser/mock`,
    received,
    connections,
    sendEventToAll: (event) => {
      const encoded = JSON.stringify(event);
      for (const sock of connections) {
        try {
          sock.send(encoded);
        } catch {
          // ignore closed
        }
      }
    },
    close: async () => {
      for (const sock of connections) {
        try {
          sock.close();
        } catch {
          // ignore
        }
      }
      await app.close();
    },
  };
}

async function httpUpgradeRaw(input: {
  readonly port: number;
  readonly path: string;
  readonly headers?: Record<string, string>;
}): Promise<{ readonly status: number; readonly body: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(input.port, '127.0.0.1');
    let raw = '';
    socket.on('connect', () => {
      const headerLines = [
        `GET ${input.path} HTTP/1.1`,
        `Host: 127.0.0.1:${input.port}`,
        'Connection: Upgrade',
        'Upgrade: websocket',
        `Sec-WebSocket-Key: ${Buffer.alloc(16, 1).toString('base64')}`,
        'Sec-WebSocket-Version: 13',
        ...Object.entries(input.headers ?? {}).map(([k, v]) => `${k}: ${v}`),
        '',
        '',
      ];
      socket.write(headerLines.join('\r\n'));
    });
    socket.on('data', (chunk) => {
      raw += chunk.toString('utf8');
    });
    socket.on('close', () => {
      const [head = '', ...rest] = raw.split('\r\n\r\n');
      const statusMatch = /^HTTP\/1\.1\s+(\d{3})/u.exec(head);
      const status = statusMatch ? Number(statusMatch[1]) : 0;
      const bodyRaw = rest.join('\r\n\r\n');
      // Handle chunked transfer encoding if present
      const isChunked = /transfer-encoding:\s*chunked/iu.test(head);
      let body = bodyRaw;
      if (isChunked) {
        const parts: string[] = [];
        let cursor = bodyRaw;
        while (cursor.length > 0) {
          const lineEnd = cursor.indexOf('\r\n');
          if (lineEnd === -1) break;
          const size = parseInt(cursor.slice(0, lineEnd), 16);
          if (!Number.isFinite(size) || size === 0) break;
          parts.push(cursor.slice(lineEnd + 2, lineEnd + 2 + size));
          cursor = cursor.slice(lineEnd + 2 + size + 2);
        }
        body = parts.join('');
      }
      resolve({ status, body });
    });
    socket.on('error', reject);
  });
}

async function connectWsClient(url: string): Promise<{
  readonly ws: WebSocket;
  readonly messages: Array<Record<string, unknown>>;
  readonly nextMessage: (
    predicate: (msg: Record<string, unknown>) => boolean,
    timeoutMs?: number,
  ) => Promise<Record<string, unknown>>;
  readonly closed: Promise<{ readonly code: number; readonly reason: string }>;
}> {
  const ws = new WebSocket(url);
  const messages: Array<Record<string, unknown>> = [];
  const waiters: Array<{
    readonly predicate: (msg: Record<string, unknown>) => boolean;
    readonly resolve: (msg: Record<string, unknown>) => void;
  }> = [];

  const closed = new Promise<{ readonly code: number; readonly reason: string }>((resolve) => {
    ws.addEventListener(
      'close',
      (event) => {
        resolve({ code: event.code, reason: event.reason });
      },
      { once: true },
    );
  });

  ws.addEventListener('message', (event) => {
    const parsed = JSON.parse(String(event.data)) as Record<string, unknown>;
    for (let i = 0; i < waiters.length; i += 1) {
      if (waiters[i]!.predicate(parsed)) {
        const [waiter] = waiters.splice(i, 1);
        waiter!.resolve(parsed);
        return;
      }
    }
    messages.push(parsed);
  });

  await new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true });
    ws.addEventListener('error', () => reject(new Error('WebSocket client failed to open')), {
      once: true,
    });
  });

  const nextMessage = (
    predicate: (msg: Record<string, unknown>) => boolean,
    timeoutMs = 3_000,
  ): Promise<Record<string, unknown>> => {
    const idx = messages.findIndex(predicate);
    if (idx !== -1) {
      return Promise.resolve(messages.splice(idx, 1)[0]!);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for WS message (${timeoutMs} ms)`));
      }, timeoutMs);
      waiters.push({
        predicate,
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
    });
  };

  return { ws, messages, nextMessage, closed };
}

function makeTestLayer(
  dataRoot: string,
  driver: FakeDriverControls,
  options?: { readonly agentLeaseMs?: number },
) {
  const dataDir = makeTestDataDirectory(dataRoot);
  const dirLayer = Layer.succeed(DataDirectory, dataDir);
  const database = RuntimeDatabase.layer.pipe(Layer.provide(dirLayer));
  const projects = ProjectRepository.layer.pipe(Layer.provide(database));
  const events = InternalEvents.layer;
  const repo = BrowserRepository.layer.pipe(Layer.provide(database));
  const serviceLayer = (
    options?.agentLeaseMs !== undefined
      ? BrowserService.layerNoDepsWith({ agentLeaseMs: options.agentLeaseMs })
      : BrowserService.layerNoDeps
  ).pipe(
    Layer.provide(repo),
    Layer.provide(driver.layer),
    Layer.provide(stubBrowserDownloadsStoreLayer),
    Layer.provide(events),
  );
  return Layer.mergeAll(database, projects, events, repo, serviceLayer);
}

const seedSession = Effect.gen(function* () {
  const projects = yield* ProjectRepository;
  const db = yield* RuntimeDatabase;
  const browsers = yield* BrowserService;
  const repoPath = `/tmp/cdp-test-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const project = yield* projects.createProject({
    name: 'cdp-test-project',
    rootPath: repoPath,
    kind: 'folder',
  });
  yield* projects.reconcileProjectWorktrees({
    projectId: project.id,
    discovered: [{ path: repoPath, branch: null, head: null }],
  });
  const worktrees = yield* projects.listWorktrees;
  const worktree = worktrees.find((w) => w.projectId === project.id && w.path === repoPath)!;
  return yield* db.transaction('seed_browser_session', (tx) =>
    browsers.insertInTransaction(tx, {
      worktreeId: worktree.id,
      lastUrl: 'https://example.test/',
      title: 'Test',
    }),
  );
});

async function withProxyServer<A>(
  options: {
    readonly driver: FakeDriverControls;
    readonly agentLeaseMs?: number;
    readonly proxyOptions?: RegisterCdpProxyOptions;
  },
  body: (ctx: {
    readonly baseUrl: string;
    readonly port: number;
    readonly wsBase: string;
    readonly interruptRoutes: () => Promise<void>;
    readonly run: <R, E>(
      effect: Effect.Effect<R, E, BrowserService | ProjectRepository | RuntimeDatabase>,
    ) => Promise<R>;
  }) => Promise<A>,
): Promise<A> {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-cdp-proxy-test-'));
  try {
    const layer = makeTestLayer(
      dataRoot,
      options.driver,
      options.agentLeaseMs === undefined ? undefined : { agentLeaseMs: options.agentLeaseMs },
    );
    let capturedRuntime!: RouteRuntime<BrowserService | ProjectRepository | RuntimeDatabase>;
    return await withListeningServer(
      layer.pipe(Layer.orDie),
      (fastify, runtime) => {
        capturedRuntime = runtime as RouteRuntime<
          BrowserService | ProjectRepository | RuntimeDatabase
        >;
        void fastify.register(websocket);
        void fastify.register((app, _opts, done) => {
          registerCdpProxy(app, runtime, options.proxyOptions);
          done();
        });
      },
      async (server) => {
        const parsed = new URL(server.origin);
        return await body({
          baseUrl: server.origin,
          port: Number(parsed.port),
          wsBase: `ws://127.0.0.1:${parsed.port}`,
          interruptRoutes: server.interruptRoutes,
          run: (effect) => capturedRuntime.runPromise(effect.pipe(Effect.orDie)),
        });
      },
      { allowedOrigins: ['http://127.0.0.1:5173'] },
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
}

test('isLeaseRenewingMethod matches D4 allowlist and excludes Page.captureScreenshot', () => {
  for (const method of [
    'Input.dispatchMouseEvent',
    'Input.dispatchKeyEvent',
    'Page.navigate',
    'Page.reload',
    'Page.navigateToHistoryEntry',
    'Page.printToPDF',
    'Runtime.evaluate',
    'Runtime.callFunctionOn',
    'Accessibility.getFullAXTree',
    'Accessibility.getPartialAXTree',
    'DOMSnapshot.captureSnapshot',
    'Emulation.setDeviceMetricsOverride',
    'Network.getCookies',
    'Network.setCookie',
    'Network.clearBrowserCookies',
    'Storage.getCookies',
    'Storage.setCookies',
    'Storage.clearCookies',
    'Browser.getVersion',
    'Target.getDevToolsTarget',
  ]) {
    assert.equal(isLeaseRenewingMethod(method), true, `expected ${method} to renew lease`);
  }
  for (const method of [
    'Page.captureScreenshot',
    'Target.getTargets',
    'Target.setAutoAttach',
    'Page.startScreencast',
    'Emulation.clearDeviceMetricsOverride',
    'Unknown.method',
  ]) {
    assert.equal(isLeaseRenewingMethod(method), false, `expected ${method} NOT to renew lease`);
  }
});

test('pre-101 admission enforces 426, 403, 400, 401, 404, 423, browser_not_running without launching Chromium, and token-first auth', async () => {
  const upstream = await startMockUpstream((msg, _sock, reply) => {
    if (msg.method === 'Target.getTargets') {
      reply({ id: msg.id, result: { targetInfos: [] } });
    } else {
      reply({ id: msg.id, result: {} });
    }
  });
  const driver = makeFakeDriver(upstream.wsUrl);

  try {
    await withProxyServer({ driver }, async ({ baseUrl, port, wsBase, run }) => {
      const session = await run(seedSession);
      const endpoint = await run(BrowserService.use((s) => s.cdpEndpointForSession(session.id)));

      // 426 on non-WS HTTP GET
      const plainRes = await fetch(`${baseUrl}${endpoint.path}?token=${endpoint.token}`);
      assert.equal(plainRes.status, 426);
      const plainJson = (await plainRes.json()) as { error: { code: string; status: number } };
      assert.equal(plainJson.error.code, 'upgrade_required');
      assert.equal(plainJson.error.status, 426);

      // 403 on Origin: null and non-admitted origin
      const nullOrigin = await httpUpgradeRaw({
        port,
        path: `${endpoint.path}?token=${endpoint.token}`,
        headers: { Origin: 'null' },
      });
      assert.equal(nullOrigin.status, 403);
      assert.equal(JSON.parse(nullOrigin.body).error.code, 'origin_forbidden');

      const badOrigin = await httpUpgradeRaw({
        port,
        path: `${endpoint.path}?token=${endpoint.token}`,
        headers: { Origin: 'https://evil.example' },
      });
      assert.equal(badOrigin.status, 403);
      assert.equal(JSON.parse(badOrigin.body).error.code, 'origin_forbidden');

      // 400 on invalid :id
      for (const badId of ['0', '-5', 'abc', '1.5']) {
        const res = await httpUpgradeRaw({
          port,
          path: `/api/browsers/${badId}/cdp?token=${endpoint.token}`,
        });
        assert.equal(res.status, 400, `expected 400 for id=${badId}`);
        assert.equal(JSON.parse(res.body).error.code, 'api_request_decoding_failed');
      }

      // 401 on missing / empty / wrong token
      const missingToken = await httpUpgradeRaw({ port, path: endpoint.path });
      assert.equal(missingToken.status, 401);
      assert.equal(JSON.parse(missingToken.body).error.code, 'auth_required');

      const wrongToken = await httpUpgradeRaw({
        port,
        path: `${endpoint.path}?token=${'0'.repeat(64)}`,
      });
      assert.equal(wrongToken.status, 401);
      assert.equal(JSON.parse(wrongToken.body).error.code, 'auth_required');

      // 404 on unknown pane
      const unknownPane = await httpUpgradeRaw({
        port,
        path: `/api/browsers/999999/cdp?token=${endpoint.token}`,
      });
      assert.equal(unknownPane.status, 404);
      const unknownBody = JSON.parse(unknownPane.body);
      assert.equal(unknownBody.error.code, 'browser_rejected');
      assert.equal(unknownBody.error.status, 404);
      assert.equal(unknownBody.error.data.reason, 'target_not_found');

      // 400 browser_not_running without launching Chromium
      const notRunning = await httpUpgradeRaw({
        port,
        path: `${endpoint.path}?token=${endpoint.token}`,
      });
      assert.equal(notRunning.status, 400);
      assert.equal(JSON.parse(notRunning.body).error.data.reason, 'browser_not_running');
      assert.equal(driver.stats.ensureReadyCalls, 0);
      assert.equal(driver.stats.createTargetCalls, 0);

      // 423 BROWSER_CONTROL_HELD_BY_HUMAN
      await run(BrowserService.use((s) => s.ensureLiveTarget(session.id)));
      await run(BrowserService.use((s) => s.takeControl(session.id)));
      const heldByHuman = await httpUpgradeRaw({
        port,
        path: `${endpoint.path}?token=${endpoint.token}`,
      });
      assert.equal(heldByHuman.status, 423);
      const humanBody = JSON.parse(heldByHuman.body);
      assert.equal(humanBody.error.code, 'BROWSER_CONTROL_HELD_BY_HUMAN');
      assert.equal(humanBody.error.status, 423);
      assert.equal(humanBody.error.data.browserSessionId, session.id);
      assert.equal(typeof humanBody.error.data.idleExpiresAt, 'string');

      // Release human -> connect agent -> second agent gets 423 BROWSER_CONTROL_HELD_BY_AGENT
      await run(BrowserService.use((s) => s.releaseControl(session.id, 'human')));
      const client1 = await connectWsClient(`${wsBase}${endpoint.path}?token=${endpoint.token}`);
      const heldByAgent = await httpUpgradeRaw({
        port,
        path: `${endpoint.path}?token=${endpoint.token}`,
      });
      assert.equal(heldByAgent.status, 423);
      const agentBody = JSON.parse(heldByAgent.body);
      assert.equal(agentBody.error.code, 'BROWSER_CONTROL_HELD_BY_AGENT');
      assert.equal(agentBody.error.status, 423);
      assert.equal(agentBody.error.data.browserSessionId, session.id);
      assert.equal(typeof agentBody.error.data.leaseExpiresAt, 'string');

      // Token-first verification during active departing wait: unauthenticated caller must get
      // 401 immediately without waiting 2 s for departing restoration!
      const restoreGate = Deferred.makeUnsafe<void>();
      driver.restoreHook = () => Deferred.await(restoreGate);
      client1.ws.close();
      await client1.closed;

      const t0 = Date.now();
      const unauthDuringDeparting = await httpUpgradeRaw({
        port,
        path: `${endpoint.path}?token=${'f'.repeat(64)}`,
      });
      const elapsed = Date.now() - t0;
      assert.equal(unauthDuringDeparting.status, 401);
      assert.ok(elapsed < 500, `Expected immediate 401 during departing, took ${elapsed} ms`);

      Deferred.doneUnsafe(restoreGate, Exit.succeed(undefined));
      driver.restoreHook = null;
    });
  } finally {
    await upstream.close();
  }
});

test('50 aborted upgrades leave 0 leaked slots', async () => {
  const upstream = await startMockUpstream((msg, _sock, reply) => {
    if (msg.method === 'Target.getTargets') {
      reply({ id: msg.id, result: { targetInfos: [] } });
    } else {
      reply({ id: msg.id, result: {} });
    }
  });
  const driver = makeFakeDriver(upstream.wsUrl);

  try {
    await withProxyServer({ driver }, async ({ port, wsBase, run }) => {
      const session = await run(seedSession);
      await run(BrowserService.use((s) => s.ensureLiveTarget(session.id)));
      const endpoint = await run(BrowserService.use((s) => s.cdpEndpointForSession(session.id)));

      for (let i = 0; i < 50; i += 1) {
        await new Promise<void>((resolve) => {
          const sock = net.connect(port, '127.0.0.1', () => {
            sock.write(
              `GET ${endpoint.path}?token=${endpoint.token} HTTP/1.1\r\n` +
                `Host: 127.0.0.1:${port}\r\n` +
                `Connection: Upgrade\r\n` +
                `Upgrade: websocket\r\n` +
                `Sec-WebSocket-Key: ${Buffer.from(`abort-key-${i}`).toString('base64')}\r\n` +
                `Sec-WebSocket-Version: 13\r\n\r\n`,
            );
            setTimeout(() => {
              sock.destroy();
              resolve();
            }, 2);
          });
          sock.once('error', () => resolve());
        });
      }

      // Wait briefly for any in-flight aborts to finish releasing.
      await new Promise((r) => setTimeout(r, 150));

      // A valid connection must now succeed immediately (no leaked slot -> no 423).
      const client = await connectWsClient(`${wsBase}${endpoint.path}?token=${endpoint.token}`);
      client.ws.send(JSON.stringify({ id: 1, method: 'Browser.getVersion' }));
      const reply = await client.nextMessage((m) => m.id === 1);
      assert.ok('result' in reply);
      client.ws.close();
      await client.closed;
    });
  } finally {
    await upstream.close();
  }
});

test('discovery handles mid-probe tab close, suppresses probe events, remaps IDs, filters targets, enforces D2/D3, and passes autoAttach:false', async () => {
  let paneTargetId = '';
  const siblingTargetId = 'sibling-page-target';
  const detachedSessions: string[] = [];
  const forwardedAutoAttachParams: Array<Record<string, unknown>> = [];
  const forwardedMethods: string[] = [];

  const upstream = await startMockUpstream((msg, sock, reply) => {
    const method = msg.method as string;
    const params = (msg.params ?? {}) as Record<string, unknown>;
    const sessionId = msg.sessionId as string | undefined;

    if (method === 'Target.getTargets' && Array.isArray(params.filter)) {
      reply({
        id: msg.id,
        result: {
          targetInfos: [
            { targetId: 'tab-closing', type: 'tab' },
            { targetId: 'tab-owning', type: 'tab' },
          ],
        },
      });
      return;
    }

    if (method === 'Target.attachToTarget' && params.targetId === 'tab-closing') {
      reply({ id: msg.id, error: { code: -32000, message: 'No target with given id found' } });
      return;
    }

    if (method === 'Target.attachToTarget' && params.targetId === 'tab-owning') {
      reply({ id: msg.id, result: { sessionId: 'probe-tab-session' } });
      return;
    }

    if (method === 'Target.setAutoAttach' && sessionId === 'probe-tab-session') {
      // Emit probe attach event for our pane's page under the probe tab session
      sock.send(
        JSON.stringify({
          method: 'Target.attachedToTarget',
          sessionId: 'probe-tab-session',
          params: {
            sessionId: 'probe-child-page-session',
            targetInfo: { targetId: paneTargetId, type: 'page' },
          },
        }),
      );
      reply({ id: msg.id, result: {} });
      return;
    }

    if (method === 'Target.detachFromTarget') {
      const detached = params.sessionId as string;
      detachedSessions.push(detached);
      // Emit delayed probe detach event to verify suppression even after ready=true
      if (detached === 'probe-tab-session') {
        setTimeout(() => {
          sock.send(
            JSON.stringify({
              method: 'Target.detachedFromTarget',
              params: { sessionId: 'probe-child-page-session' },
            }),
          );
          sock.send(
            JSON.stringify({
              method: 'Target.detachedFromTarget',
              params: { sessionId: 'probe-tab-session' },
            }),
          );
        }, 10);
      }
      reply({ id: msg.id, result: {} });
      return;
    }

    forwardedMethods.push(method);

    if (method === 'Target.setAutoAttach') {
      forwardedAutoAttachParams.push(params);
      reply({ id: msg.id, result: {} });
      return;
    }

    if (method === 'Target.getTargets') {
      reply({
        id: msg.id,
        result: {
          targetInfos: [
            { targetId: paneTargetId, type: 'page' },
            { targetId: 'tab-owning', type: 'tab' },
            { targetId: siblingTargetId, type: 'page' },
          ],
        },
      });
      return;
    }

    reply({ id: msg.id, result: { echoedMethod: method } });
  });

  const driver = makeFakeDriver(upstream.wsUrl);

  try {
    await withProxyServer({ driver }, async ({ wsBase, run }) => {
      const session = await run(seedSession);
      await run(BrowserService.use((s) => s.ensureLiveTarget(session.id)));
      paneTargetId = driver.targets[0]!.cdpTargetId;
      const endpoint = await run(BrowserService.use((s) => s.cdpEndpointForSession(session.id)));

      const client = await connectWsClient(`${wsBase}${endpoint.path}?token=${endpoint.token}`);

      // ID remapping (client uses id: 1 even though internal discovery already used upstream ids 1..N)
      client.ws.send(JSON.stringify({ id: 1, method: 'Target.getTargets' }));
      const targetsReply = await client.nextMessage((m) => m.id === 1);
      const infos = (targetsReply.result as { targetInfos: Array<{ targetId: string }> })
        .targetInfos;
      assert.deepEqual(infos.map((t) => t.targetId).sort(), [paneTargetId, 'tab-owning'].sort());

      // NOOP methods with sessionId echo
      client.ws.send(
        JSON.stringify({
          id: 2,
          sessionId: 'sess-1',
          method: 'Browser.setDownloadBehavior',
          params: { behavior: 'deny' },
        }),
      );
      const noopReply = await client.nextMessage((m) => m.id === 2);
      assert.equal(noopReply.sessionId, 'sess-1');
      assert.deepEqual(noopReply.result, {});
      assert.ok(!forwardedMethods.includes('Browser.setDownloadBehavior'));

      // BLOCKED methods with sessionId echo
      for (const [idx, method] of [
        'Target.createTarget',
        'Target.closeTarget',
        'Page.close',
        'Browser.close',
        'Target.createBrowserContext',
        'Target.disposeBrowserContext',
        'Target.exposeDevToolsProtocol',
      ].entries()) {
        const id = 10 + idx;
        client.ws.send(JSON.stringify({ id, sessionId: 'page-sess', method }));
        const errReply = await client.nextMessage((m) => m.id === id);
        assert.equal(errReply.sessionId, 'page-sess');
        assert.equal((errReply.error as { code: number }).code, -32000);
        assert.ok(!forwardedMethods.includes(method));
      }

      // Out-of-scope TARGET_SCOPED_METHODS blocked with sessionId echo
      for (const [idx, method] of [
        'Target.attachToTarget',
        'Target.activateTarget',
        'Target.getTargetInfo',
        'Browser.getWindowForTarget',
        'Target.autoAttachRelated',
      ].entries()) {
        const id = 30 + idx;
        client.ws.send(
          JSON.stringify({
            id,
            sessionId: 'helper-1',
            method,
            params: { targetId: siblingTargetId },
          }),
        );
        const errReply = await client.nextMessage((m) => m.id === id);
        assert.equal(errReply.sessionId, 'helper-1');
        assert.equal((errReply.error as { code: number }).code, -32000);
      }

      // Target.setAutoAttach (autoAttach: true) rewritten; autoAttach: false passed untouched
      client.ws.send(
        JSON.stringify({
          id: 50,
          method: 'Target.setAutoAttach',
          params: { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
        }),
      );
      await client.nextMessage((m) => m.id === 50);

      client.ws.send(
        JSON.stringify({
          id: 51,
          method: 'Target.setAutoAttach',
          params: { autoAttach: false, waitForDebuggerOnStart: false },
        }),
      );
      await client.nextMessage((m) => m.id === 51);

      assert.equal(forwardedAutoAttachParams.length, 2);
      assert.equal(forwardedAutoAttachParams[0]!.waitForDebuggerOnStart, false);
      assert.deepEqual(forwardedAutoAttachParams[0]!.filter, [{ type: 'page' }, { exclude: true }]);
      assert.deepEqual(forwardedAutoAttachParams[1], {
        autoAttach: false,
        waitForDebuggerOnStart: false,
      });

      // Out-of-scope attach is suppressed and detached via Target.detachFromTarget only
      upstream.sendEventToAll({
        method: 'Target.attachedToTarget',
        params: {
          sessionId: 'sibling-sess',
          targetInfo: { targetId: siblingTargetId, type: 'page' },
        },
      });
      await new Promise((r) => setTimeout(r, 40));
      assert.ok(detachedSessions.includes('sibling-sess'));
      assert.ok(!forwardedMethods.includes('Runtime.runIfWaitingForDebugger'));
      assert.ok(
        !client.messages.some(
          (m) =>
            m.method === 'Target.detachedFromTarget' &&
            ((m.params as { sessionId?: string })?.sessionId === 'probe-tab-session' ||
              (m.params as { sessionId?: string })?.sessionId === 'probe-child-page-session'),
        ),
        'probe detach events must never leak to client',
      );

      client.ws.close();
      await client.closed;
    });
  } finally {
    await upstream.close();
  }
});

test('cursor button/iframe hiding, unclamped 1280x5000 mirroring, and per-connection mirror isolation from eventQueue', async () => {
  const upstream = await startMockUpstream((msg, _sock, reply) => {
    if (msg.method === 'Target.getTargets') {
      reply({ id: msg.id, result: { targetInfos: [] } });
    } else {
      reply({ id: msg.id, result: {} });
    }
  });
  const driver = makeFakeDriver(upstream.wsUrl);

  try {
    await withProxyServer({ driver }, async ({ wsBase, run }) => {
      const session1 = await run(seedSession);
      const session2 = await run(seedSession);
      await run(BrowserService.use((s) => s.ensureLiveTarget(session1.id)));
      await run(BrowserService.use((s) => s.ensureLiveTarget(session2.id)));
      const target1 = driver.targets[0]!;
      const target2 = driver.targets[1]!;

      const endpoint1 = await run(BrowserService.use((s) => s.cdpEndpointForSession(session1.id)));
      const endpoint2 = await run(BrowserService.use((s) => s.cdpEndpointForSession(session2.id)));

      const cursors1: BrowserStreamAgentCursorMessage[] = [];
      const states1: BrowserLiveState[] = [];
      const viewer1 = await run(
        BrowserService.use((s) =>
          s.attachViewer(durableTargetId(session1.id), {
            id: 'v1',
            onState: (st) => states1.push(st),
            onAgentCursor: (c) => cursors1.push(c),
          }),
        ),
      );

      const cursors2: BrowserStreamAgentCursorMessage[] = [];
      const viewer2 = await run(
        BrowserService.use((s) =>
          s.attachViewer(durableTargetId(session2.id), {
            id: 'v2',
            onAgentCursor: (c) => cursors2.push(c),
          }),
        ),
      );

      const client1 = await connectWsClient(`${wsBase}${endpoint1.path}?token=${endpoint1.token}`);
      const client2 = await connectWsClient(`${wsBase}${endpoint2.path}?token=${endpoint2.token}`);

      // Wait until startup discovery finishes (ready = true) on both connections before pushing events.
      client1.ws.send(JSON.stringify({ id: 9001, method: 'Browser.getVersion' }));
      client2.ws.send(JSON.stringify({ id: 9002, method: 'Browser.getVersion' }));
      await client1.nextMessage((m) => m.id === 9001);
      await client2.nextMessage((m) => m.id === 9002);

      // Attach page session & iframe session on client1, page session on client2
      upstream.connections[0]!.send(
        JSON.stringify({
          method: 'Target.attachedToTarget',
          params: {
            sessionId: 'page-s1',
            targetInfo: { targetId: target1.cdpTargetId, type: 'page' },
          },
        }),
      );
      await client1.nextMessage((m) => m.method === 'Target.attachedToTarget');

      upstream.connections[0]!.send(
        JSON.stringify({
          method: 'Target.attachedToTarget',
          sessionId: 'page-s1',
          params: {
            sessionId: 'iframe-s1',
            targetInfo: { targetId: 'oopif-1', type: 'iframe' },
          },
        }),
      );
      await client1.nextMessage((m) => m.method === 'Target.attachedToTarget');

      upstream.connections[1]!.send(
        JSON.stringify({
          method: 'Target.attachedToTarget',
          params: {
            sessionId: 'page-s2',
            targetInfo: { targetId: target2.cdpTargetId, type: 'page' },
          },
        }),
      );
      await client2.nextMessage((m) => m.method === 'Target.attachedToTarget');

      // 1. Unclamped 1280x5000 metrics with screen/orientation preserved verbatim
      const tallParams = {
        width: 1280,
        height: 5000,
        deviceScaleFactor: 2,
        mobile: false,
        screenWidth: 1440,
        screenHeight: 5000,
        screenOrientation: { type: 'portraitPrimary', angle: 0 },
      };
      client1.ws.send(
        JSON.stringify({
          id: 1,
          sessionId: 'page-s1',
          method: 'Emulation.setDeviceMetricsOverride',
          params: tallParams,
        }),
      );
      await client1.nextMessage((m) => m.id === 1);
      await new Promise((r) => setTimeout(r, 40));

      assert.deepEqual(target1.mirroredParams[0], tallParams);
      const latestState = states1.at(-1)!;
      assert.equal(latestState.viewport.width, 1280);
      assert.equal(latestState.viewport.height, 5000);

      // 2. Cursor button only on down/up, exact coords on tall viewport, iframe hides cursor
      client1.ws.send(
        JSON.stringify({
          id: 2,
          sessionId: 'page-s1',
          method: 'Input.dispatchMouseEvent',
          params: { type: 'mousePressed', x: 640, y: 4500, button: 'right' },
        }),
      );
      await client1.nextMessage((m) => m.id === 2);
      assert.equal(cursors1.at(-1)?.visible, true);
      assert.equal(cursors1.at(-1)?.x, 640);
      assert.equal(cursors1.at(-1)?.y, 4500);
      assert.equal(cursors1.at(-1)?.action, 'down');
      assert.equal(cursors1.at(-1)?.button, 'right');

      client1.ws.send(
        JSON.stringify({
          id: 3,
          sessionId: 'iframe-s1',
          method: 'Input.dispatchMouseEvent',
          params: { type: 'mousePressed', x: 10, y: 10, button: 'left' },
        }),
      );
      await client1.nextMessage((m) => m.id === 3);
      assert.equal(cursors1.at(-1)?.visible, false);

      // 3. Slow mirror on pane 1 does not stall pane 2 and coalesces latest-wins
      const blockMirror = Deferred.makeUnsafe<void>();
      let firstMirrorBlocked = false;
      driver.mirrorHook = (cdpTargetId) =>
        Effect.gen(function* () {
          if (cdpTargetId === target1.cdpTargetId && !firstMirrorBlocked) {
            firstMirrorBlocked = true;
            yield* Deferred.await(blockMirror);
          }
        });

      client1.ws.send(
        JSON.stringify({
          id: 4,
          sessionId: 'page-s1',
          method: 'Emulation.setDeviceMetricsOverride',
          params: { width: 800, height: 600, deviceScaleFactor: 1, mobile: false },
        }),
      );
      await client1.nextMessage((m) => m.id === 4);
      // Queue two more rapid overrides while first is blocked: only the latest (1024x768) should run after unblock.
      client1.ws.send(
        JSON.stringify({
          id: 5,
          sessionId: 'page-s1',
          method: 'Emulation.setDeviceMetricsOverride',
          params: { width: 900, height: 700, deviceScaleFactor: 1, mobile: false },
        }),
      );
      client1.ws.send(
        JSON.stringify({
          id: 6,
          sessionId: 'page-s1',
          method: 'Emulation.setDeviceMetricsOverride',
          params: { width: 1024, height: 768, deviceScaleFactor: 1, mobile: false },
        }),
      );
      await client1.nextMessage((m) => m.id === 6);

      // Meanwhile pane 2's cursor & eventQueue stay completely responsive!
      client2.ws.send(
        JSON.stringify({
          id: 1,
          sessionId: 'page-s2',
          method: 'Input.dispatchMouseEvent',
          params: { type: 'mousePressed', x: 50, y: 60, button: 'left' },
        }),
      );
      await client2.nextMessage((m) => m.id === 1);
      assert.equal(cursors2.at(-1)?.x, 50);

      Deferred.doneUnsafe(blockMirror, Exit.succeed(undefined));
      await new Promise((r) => setTimeout(r, 50));
      assert.deepEqual(
        target1.mirroredParams.slice(1).map((p) => p?.width),
        [800, 1024],
      );

      client1.ws.close();
      client2.ws.close();
      await Promise.all([client1.closed, client2.closed]);
      await run(viewer1.detach);
      await run(viewer2.detach);
    });
  } finally {
    await upstream.close();
  }
});

test('close codes 1000, 4001 (with post-eviction message drop), 4408, 4404, 4410, and 1012', async () => {
  const upstream = await startMockUpstream((msg, _sock, reply) => {
    if (msg.method === 'Target.getTargets') {
      reply({ id: msg.id, result: { targetInfos: [] } });
    } else {
      reply({ id: msg.id, result: {} });
    }
  });
  const driver = makeFakeDriver(upstream.wsUrl);

  try {
    // 1000, 4001, 4404, 4410
    await withProxyServer({ driver }, async ({ wsBase, run }) => {
      const session = await run(seedSession);
      await run(BrowserService.use((s) => s.ensureLiveTarget(session.id)));
      const endpoint = await run(BrowserService.use((s) => s.cdpEndpointForSession(session.id)));

      // 1000 via releaseControl('agent')
      const c1 = await connectWsClient(`${wsBase}${endpoint.path}?token=${endpoint.token}`);
      await run(BrowserService.use((s) => s.releaseControl(session.id, 'agent')));
      const close1 = await c1.closed;
      assert.equal(close1.code, BROWSER_CDP_CLOSE_CODES.CONTROL_RELEASED);

      // 4001 via takeControl + post-eviction message drop
      const c2 = await connectWsClient(`${wsBase}${endpoint.path}?token=${endpoint.token}`);
      const receivedBefore = upstream.received.length;
      const takePromise = run(BrowserService.use((s) => s.takeControl(session.id)));
      try {
        c2.ws.send(
          JSON.stringify({ id: 999, method: 'Runtime.evaluate', params: { expression: '1' } }),
        );
      } catch {
        // Socket may already be closing.
      }
      await takePromise;
      const close2 = await c2.closed;
      assert.equal(close2.code, BROWSER_CDP_CLOSE_CODES.CONTROL_REVOKED);
      assert.equal(close2.reason, 'BROWSER_CONTROL_HELD_BY_HUMAN');
      const postEvictForwarded = upstream.received
        .slice(receivedBefore)
        .filter((m) => m.method === 'Runtime.evaluate');
      assert.equal(postEvictForwarded.length, 0);

      // Release human -> connect -> 4410 on Chromium crash
      await run(BrowserService.use((s) => s.releaseControl(session.id, 'human')));
      const c3 = await connectWsClient(`${wsBase}${endpoint.path}?token=${endpoint.token}`);
      driver.triggerCrash();
      const close3 = await c3.closed;
      assert.equal(close3.code, BROWSER_CDP_CLOSE_CODES.TERMINAL_ERROR);

      // Restart target -> connect -> 4404 on pane close
      await run(BrowserService.use((s) => s.ensureLiveTarget(session.id)));
      const c4 = await connectWsClient(`${wsBase}${endpoint.path}?token=${endpoint.token}`);
      await run(BrowserService.use((s) => s.closeTargetsForSessions([session.id])));
      const close4 = await c4.closed;
      assert.equal(close4.code, BROWSER_CDP_CLOSE_CODES.TARGET_CLOSED);
    });

    // 4408 on shortened agent lease expiry
    await withProxyServer({ driver, agentLeaseMs: 120 }, async ({ wsBase, run }) => {
      const session = await run(seedSession);
      await run(BrowserService.use((s) => s.ensureLiveTarget(session.id)));
      const endpoint = await run(BrowserService.use((s) => s.cdpEndpointForSession(session.id)));
      const client = await connectWsClient(`${wsBase}${endpoint.path}?token=${endpoint.token}`);
      const closed = await client.closed;
      assert.equal(closed.code, BROWSER_CDP_CLOSE_CODES.LEASE_EXPIRED);
      assert.equal(closed.reason, 'BROWSER_CONTROL_LEASE_EXPIRED');
    });

    // 1012 on server shutdown
    await withProxyServer({ driver }, async ({ wsBase, run, interruptRoutes }) => {
      const session = await run(seedSession);
      await run(BrowserService.use((s) => s.ensureLiveTarget(session.id)));
      const endpoint = await run(BrowserService.use((s) => s.cdpEndpointForSession(session.id)));
      const client = await connectWsClient(`${wsBase}${endpoint.path}?token=${endpoint.token}`);
      await interruptRoutes();
      const closed = await client.closed;
      assert.equal(closed.code, BROWSER_CDP_CLOSE_CODES.RUNTIME_SHUTDOWN);
    });
  } finally {
    await upstream.close();
  }
});

test('DatabaseError during admission maps to 500 runtime_database_failed with data.operation', async () => {
  const failingServiceLayer = Layer.succeed(BrowserService, {
    acquireAgentCdpLease: () =>
      Effect.fail(
        new DatabaseError({
          operation: 'browser_sessions.findById',
          cause: new Error('SQLITE_BUSY'),
        }),
      ),
  } as unknown as BrowserService['Service']);

  await withListeningServer(
    failingServiceLayer,
    (fastify, runtime) => {
      void fastify.register(websocket);
      void fastify.register((app, _opts, done) => {
        registerCdpProxy(app, runtime);
        done();
      });
    },
    async (server) => {
      const port = Number(new URL(server.origin).port);
      const res = await httpUpgradeRaw({
        port,
        path: `/api/browsers/1/cdp?token=${'a'.repeat(64)}`,
      });
      assert.equal(res.status, 500);
      const body = JSON.parse(res.body) as {
        error: { code: string; status: number; data: { operation: string } };
      };
      assert.equal(body.error.code, 'runtime_database_failed');
      assert.equal(body.error.status, 500);
      assert.equal(body.error.data.operation, 'browser_sessions.findById');
    },
  );
});

test('tab discovery not_found and timed_out stop probing on timeout and continue cleanly for page commands', async () => {
  // 1. not_found: upstream returns only unrelated tabs; proxy still becomes ready for page commands
  const notFoundUpstream = await startMockUpstream((msg, _sock, reply) => {
    if (
      msg.method === 'Target.getTargets' &&
      Array.isArray((msg.params as { filter?: unknown })?.filter)
    ) {
      reply({ id: msg.id, result: { targetInfos: [{ targetId: 'tab-other', type: 'tab' }] } });
      return;
    }
    if (msg.method === 'Target.attachToTarget') {
      reply({ id: msg.id, result: { sessionId: 'probe-other' } });
      return;
    }
    reply({ id: msg.id, result: { ok: true } });
  });
  const driver1 = makeFakeDriver(notFoundUpstream.wsUrl);
  try {
    await withProxyServer({ driver: driver1 }, async ({ wsBase, run }) => {
      const session = await run(seedSession);
      await run(BrowserService.use((s) => s.ensureLiveTarget(session.id)));
      const endpoint = await run(BrowserService.use((s) => s.cdpEndpointForSession(session.id)));
      const client = await connectWsClient(`${wsBase}${endpoint.path}?token=${endpoint.token}`);
      client.ws.send(JSON.stringify({ id: 1, method: 'Browser.getVersion' }));
      const reply = await client.nextMessage((m) => m.id === 1);
      assert.deepEqual(reply.result, { ok: true });
      client.ws.close();
      await client.closed;
    });
  } finally {
    await notFoundUpstream.close();
  }

  // 2. timed_out: first tab attach stalls past discoveryTimeoutMs; proxy stops probing tab-2 and becomes ready
  const probedTabs: string[] = [];
  let releaseFirstAttach: (() => void) | null = null;
  const timeoutUpstream = await startMockUpstream((msg, _sock, reply) => {
    if (
      msg.method === 'Target.getTargets' &&
      Array.isArray((msg.params as { filter?: unknown })?.filter)
    ) {
      reply({
        id: msg.id,
        result: {
          targetInfos: [
            { targetId: 'tab-stalled', type: 'tab' },
            { targetId: 'tab-never-probed', type: 'tab' },
          ],
        },
      });
      return;
    }
    if (msg.method === 'Target.attachToTarget') {
      const targetId = (msg.params as { targetId?: string })?.targetId ?? '';
      probedTabs.push(targetId);
      if (targetId === 'tab-stalled') {
        releaseFirstAttach = () => reply({ id: msg.id, result: { sessionId: 'probe-stalled' } });
        return;
      }
      reply({ id: msg.id, result: { sessionId: 'probe-2' } });
      return;
    }
    reply({ id: msg.id, result: { ok: true } });
  });
  const driver2 = makeFakeDriver(timeoutUpstream.wsUrl);
  try {
    await withProxyServer(
      { driver: driver2, proxyOptions: { discoveryTimeoutMs: 60 } },
      async ({ wsBase, run }) => {
        const session = await run(seedSession);
        await run(BrowserService.use((s) => s.ensureLiveTarget(session.id)));
        const endpoint = await run(BrowserService.use((s) => s.cdpEndpointForSession(session.id)));
        const client = await connectWsClient(`${wsBase}${endpoint.path}?token=${endpoint.token}`);
        client.ws.send(JSON.stringify({ id: 7, method: 'Browser.getVersion' }));
        const reply = await client.nextMessage((m) => m.id === 7);
        assert.deepEqual(reply.result, { ok: true });

        // Now resolve the stalled probe reply: because discovery's AbortSignal already fired,
        // the loop must NOT proceed to probe tab-never-probed.
        releaseFirstAttach?.();
        await new Promise((r) => setTimeout(r, 40));
        assert.deepEqual(probedTabs, ['tab-stalled']);

        client.ws.close();
        await client.closed;
      },
    );
  } finally {
    await timeoutUpstream.close();
  }
});

test('createCdpScopeProtocol is pure and testable without sockets', () => {
  const protocol = createCdpScopeProtocol('page-1');
  protocol.admitOwningTab('tab-1');
  protocol.markReady();

  const blocked = protocol.handleClientMessage(
    JSON.stringify({ id: 1, sessionId: 's1', method: 'Target.createTarget' }),
  );
  assert.equal(blocked.kind, 'reply');
  assert.equal(blocked.payload.sessionId, 's1');
  assert.equal((blocked.payload.error as { code: number }).code, -32000);

  const outAttach = protocol.handleUpstreamMessage(
    JSON.stringify({
      method: 'Target.attachedToTarget',
      params: { sessionId: 'other-s', targetInfo: { targetId: 'other-page', type: 'page' } },
    }),
  );
  assert.deepEqual(outAttach, {
    kind: 'detach_out_of_scope',
    sessionId: 'other-s',
    outerSessionId: undefined,
  });
});
