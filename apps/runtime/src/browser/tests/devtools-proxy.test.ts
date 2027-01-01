import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import test from 'node:test';

import websocket from '@fastify/websocket';
import { Context, Effect, Layer } from 'effect';
import Fastify, { type FastifyInstance } from 'fastify';

import { InternalEvents } from '../../platform/events/index.js';
import { installAllowedOrigins, type RouteRuntime } from '../../platform/http/index.js';
import { DataDirectory, RuntimeDatabase } from '../../platform/persistence/index.js';
import { makeTestDataDirectory } from '../../platform/persistence/testing.js';
import { ProjectRepository } from '../../projects/index.js';
import { classifyDevToolsRequest, registerDevToolsProxy } from '../devtools-proxy.js';
import { BrowserRejected } from '../errors.js';
import { ChromiumHost } from '../host/process.js';
import { BrowserRepository } from '../session/repository.js';
import { BrowserService } from '../session/service.js';
import { BrowserTargetDriver, type LiveBrowserTarget } from '../session/target.js';
import { stubBrowserDownloadsStoreLayer, stubHeldPopupOverrides } from '../testing.js';

const LIVE = 'A1B2C3D4E5F60718293A4B5C6D7E8F90';

interface SeenRequest {
  readonly method: string;
  readonly url: string;
  readonly rawHeaders: readonly string[];
}

/** Stands in for Chromium's debug port and records everything that reaches it. */
async function startDebugPort() {
  const requests: SeenRequest[] = [];
  const upgrades: SeenRequest[] = [];
  const received: string[] = [];
  const sockets = new Set<Duplex>();
  let connections = 0;
  const record = (request: http.IncomingMessage): SeenRequest => ({
    method: request.method ?? '',
    url: request.url ?? '',
    rawHeaders: request.rawHeaders,
  });
  const server = http.createServer((request, response) => {
    requests.push(record(request));
    response.writeHead(200, {
      'Content-Type': 'text/html',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "frame-ancestors 'none'",
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'X-Kept': 'yes',
    });
    response.end('devtools');
  });
  server.on('connection', () => {
    connections += 1;
  });
  server.on('upgrade', (request, socket) => {
    upgrades.push(record(request));
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    // Chromium closes its side when the client goes; Node keeps a half-open socket unless told to.
    socket.on('end', () => socket.end());
    const accept = createHash('sha1')
      .update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    socket.on('data', (chunk: Buffer) => {
      received.push(chunk.toString('latin1'));
      socket.write(chunk);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    requests,
    upgrades,
    received,
    connections: () => connections,
    dropSockets: () => {
      for (const socket of sockets) socket.destroy();
    },
    close: () => {
      for (const socket of sockets) socket.destroy();
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const unused = (): never => {
  throw new Error('not used by the DevTools proxy');
};

async function withProxy(
  run: (world: {
    readonly port: number;
    readonly upstream: Awaited<ReturnType<typeof startDebugPort>>;
    readonly calls: string[];
    readonly setDebugPort: (port: number | null) => void;
    readonly setLive: (live: boolean) => void;
    /** Holds every exchange on `step` until the returned function is called. */
    readonly hold: (step: 'attach' | 'debugPort') => () => void;
    /** Client connections the runtime still has open. */
    readonly clients: () => Promise<number>;
  }) => Promise<void>,
): Promise<void> {
  const upstream = await startDebugPort();
  const calls: string[] = [];
  let debugPort: number | null = upstream.port;
  let attachable = true;
  const gates = { attach: Promise.resolve(), debugPort: Promise.resolve() };
  const services = Context.empty().pipe(
    Context.add(
      BrowserService,
      new Proxy({} as BrowserService['Service'], {
        get: (_target, name) => {
          if (name === 'resolveDevToolsTarget')
            return (id: string) => Effect.sync(() => id === LIVE);
          if (name === 'onDevToolsAttach')
            return (id: string) =>
              Effect.promise(async () => {
                calls.push(`attach ${id}`);
                await gates.attach;
                return attachable;
              });
          if (name === 'onDevToolsDetach')
            return (id: string) => Effect.sync(() => void calls.push(`detach ${id}`));
          return unused;
        },
      }),
    ),
    Context.add(ChromiumHost, {
      ensureStarted: Effect.die('the proxy never launches Chromium'),
      currentConnection: Effect.succeed(null),
      debugPort: Effect.promise(async () => {
        await gates.debugPort;
        return debugPort;
      }),
      onCrash: () => () => {},
      onPopupAttached: () => () => {},
      onTargetDestroyed: () => () => {},
      onDownloadEvent: () => () => {},
    }),
  );
  const runtime: RouteRuntime<BrowserService | ChromiumHost> = {
    runPromise: (effect) => Effect.runPromise(Effect.provide(effect, services)),
    runFork: (effect) => {
      void Effect.runPromise(Effect.provide(effect, services)).catch(() => {});
    },
  };
  const fastify: FastifyInstance = Fastify({ logger: false });
  installAllowedOrigins(fastify, ['http://allowed.test']);
  await fastify.register(websocket, { options: { perMessageDeflate: false } });
  registerDevToolsProxy(fastify, runtime);
  await fastify.listen({ host: '127.0.0.1', port: 0 });
  try {
    await run({
      port: (fastify.server.address() as AddressInfo).port,
      upstream,
      calls,
      setDebugPort: (port) => {
        debugPort = port;
      },
      setLive: (live) => {
        attachable = live;
      },
      hold: (step) => {
        let release = () => {};
        gates[step] = new Promise<void>((resolve) => {
          release = resolve;
        });
        return release;
      },
      clients: () =>
        new Promise((resolve, reject) =>
          fastify.server.getConnections((error, count) => (error ? reject(error) : resolve(count))),
        ),
    });
  } finally {
    upstream.dropSockets();
    fastify.server.closeAllConnections();
    await fastify.close();
    await upstream.close();
  }
}

/** Raw, so no HTTP client normalizes the path before the proxy sees it. */
function send(
  port: number,
  path: string,
  options: { readonly method?: string; readonly headers?: readonly string[] } = {},
): Promise<{ readonly status: number; readonly text: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    let text = '';
    socket.on('data', (chunk: Buffer) => {
      text += chunk.toString('latin1');
    });
    socket.on('error', reject);
    socket.on('close', () => resolve({ status: Number(text.split(' ')[1] ?? 0), text }));
    const headers = [`Host: 127.0.0.1:${port}`, 'Connection: close', ...(options.headers ?? [])];
    socket.write(`${options.method ?? 'GET'} ${path} HTTP/1.1\r\n${headers.join('\r\n')}\r\n\r\n`);
  });
}

function upgrade(
  port: number,
  path: string,
  headers: readonly string[] = [],
): Promise<{ readonly status: number; readonly socket: net.Socket; readonly body: () => string }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    let text = '';
    let settled = false;
    socket.on('data', (chunk: Buffer) => {
      text += chunk.toString('latin1');
      if (!settled && text.includes('\r\n\r\n')) {
        settled = true;
        const head = text.indexOf('\r\n\r\n') + 4;
        resolve({
          status: Number(text.split(' ')[1]),
          socket,
          body: () => text.slice(head),
        });
      }
    });
    socket.on('error', (error) => {
      if (!settled) reject(error);
    });
    socket.on('close', () => {
      if (!settled) reject(new Error('closed without an answer'));
    });
    socket.write(
      [
        `GET ${path} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        'Connection: Upgrade',
        'Upgrade: websocket',
        'Sec-WebSocket-Version: 13',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        ...headers,
        '',
        '',
      ].join('\r\n'),
    );
  });
}

function headerMap(rawHeaders: readonly string[]): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
    const name = rawHeaders[index]!.toLowerCase();
    map.set(name, [...(map.get(name) ?? []), rawHeaders[index + 1]!]);
  }
  return map;
}

async function until(condition: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Paths that must never reach the debug port, whichever way they are spelled. */
const FORBIDDEN_PATHS = [
  '/devtools/../json/version',
  '/devtools/../json/new?http://example.com/',
  '/devtools/./page/x',
  '/devtools/%2e%2e/json/version',
  '/devtools/%2E%2E/json/version',
  '/devtools/.%2e/json/version',
  '/devtools/..%2fjson/version',
  '/devtools/%2e%2e%2fjson%2fversion',
  '/devtools/%252e%252e/json/version',
  '/devtools/front_end/../../json/version',
  '/devtools/..\\json\\version',
  '/devtools//json/version',
  '/devtools/;/json/version',
  '/devtools/json',
  '/devtools/json/version',
  '/devtools/JSON/list',
  '/devtools/browser/0b5b5cd2-6d51-4d0c-9f0e-5f0a2c1f7a11',
  '/devtools/Browser/x',
  `/devtools/page/${LIVE}`,
  '/devtools/',
];

test('the allowlist passes the frontend and one page socket, and nothing else', () => {
  const get = (rawUrl: string, method = 'GET') =>
    classifyDevToolsRequest({ rawUrl, method, upgrade: false });
  const upgradeTo = (rawUrl: string) =>
    classifyDevToolsRequest({ rawUrl, method: 'GET', upgrade: true });

  assert.deepEqual(get('/devtools/devtools_app.html?ws=x/devtools/page/y'), {
    kind: 'asset',
    path: '/devtools/devtools_app.html?ws=x/devtools/page/y',
  });
  assert.equal(get('/devtools/core/i18n/locales/en-US.json').kind, 'asset');
  assert.equal(get('/devtools/devtools_app.html', 'HEAD').kind, 'asset');
  assert.deepEqual(get('/devtools/devtools_app.html', 'POST'), { kind: 'refused', status: 405 });
  for (const page of ['inspector.html', 'INSPECTOR.HTML', 'node_app.html', 'a/b/js_app.html'])
    assert.deepEqual(get(`/devtools/${page}`), { kind: 'refused', status: 404 }, page);
  for (const path of FORBIDDEN_PATHS)
    assert.deepEqual(get(path), { kind: 'refused', status: 403 }, path);

  assert.deepEqual(upgradeTo(`/devtools/page/${LIVE}`), {
    kind: 'page',
    path: `/devtools/page/${LIVE}`,
    cdpTargetId: LIVE,
  });
  // A query could only confuse the match, so it is dropped.
  assert.equal(
    (upgradeTo(`/devtools/page/${LIVE}?x=/devtools/browser/y`) as { path: string }).path,
    `/devtools/page/${LIVE}`,
  );
  for (const path of [
    ...FORBIDDEN_PATHS.filter((candidate) => candidate !== `/devtools/page/${LIVE}`),
    `/devtools/page/${LIVE}/`,
    `/devtools/page/${LIVE}/../../browser/x`,
    `/devtools/page/%41${LIVE}`,
    '/devtools/page/',
    '/devtools/devtools_app.html',
  ])
    assert.deepEqual(upgradeTo(path), { kind: 'refused', status: 403 }, path);
});

test('refused paths open no connection to the debug port, over HTTP or as an upgrade', async () => {
  await withProxy(async ({ port, upstream, calls }) => {
    for (const path of FORBIDDEN_PATHS) {
      const { status } = await send(port, path);
      // Fastify itself answers 400 to a path it cannot decode, before any route runs.
      assert.ok([400, 403, 404].includes(status), `${path} answered ${status}`);
    }
    assert.equal((await send(port, '/devtools/inspector.html')).status, 404);
    assert.equal((await send(port, '/devtools/devtools_app.html', { method: 'PUT' })).status, 405);

    for (const path of [
      '/devtools/browser/0b5b5cd2-6d51-4d0c-9f0e-5f0a2c1f7a11',
      '/devtools/../devtools/browser/x',
      '/devtools/%2e%2e/devtools/browser/x',
      `/devtools/page/${LIVE}/%2e%2e/%2e%2e/browser/x`,
      '/devtools/json/version',
    ]) {
      const refused = await upgrade(port, path);
      assert.ok([400, 403, 404].includes(refused.status), `${path} answered ${refused.status}`);
      refused.socket.destroy();
    }
    assert.equal(upstream.connections(), 0);
    assert.deepEqual(calls, []);
  });
});

test('a frontend file reaches the debug port without credentials and comes back frameable only by Isagi', async () => {
  await withProxy(async ({ port, upstream }) => {
    const answer = await send(port, '/devtools/devtools_app.html?ws=a/devtools/page/b', {
      headers: [
        'Origin: http://allowed.test',
        'Authorization: Bearer launcher-secret',
        'Cookie: theme=dark; isagi_session=signed-secret; other=1',
        'Cookie: isagi_session=second-secret',
        'X-Forwarded-For: 10.0.0.1',
        'X-Forwarded-Host: evil.test',
        'Forwarded: for=10.0.0.1',
        'Accept: text/html',
      ],
    });
    assert.equal(answer.status, 200);

    assert.equal(upstream.requests.length, 1);
    const seen = upstream.requests[0]!;
    assert.equal(seen.url, '/devtools/devtools_app.html?ws=a/devtools/page/b');
    const headers = headerMap(seen.rawHeaders);
    assert.deepEqual(headers.get('host'), [`127.0.0.1:${upstream.port}`]);
    assert.deepEqual(headers.get('origin'), [`http://127.0.0.1:${upstream.port}`]);
    assert.deepEqual(headers.get('cookie'), ['theme=dark; other=1']);
    assert.deepEqual(headers.get('accept'), ['text/html']);
    for (const absent of ['authorization', 'forwarded', 'x-forwarded-for', 'x-forwarded-host'])
      assert.equal(headers.has(absent), false, absent);
    assert.doesNotMatch(seen.rawHeaders.join('\n'), /secret/u);

    const head = answer.text.slice(0, answer.text.indexOf('\r\n\r\n')).toLowerCase();
    assert.match(head, /content-security-policy: frame-ancestors 'self'/u);
    assert.match(head, /x-kept: yes/u);
    assert.doesNotMatch(head, /x-frame-options|frame-ancestors 'none'|cross-origin-/u);
  });
});

test('a page socket reaches the debug port without credentials, attached for exactly as long as it is open', async () => {
  await withProxy(async ({ port, upstream, calls }) => {
    const socket = await upgrade(port, `/devtools/page/${LIVE}?token=query-secret`, [
      `Origin: http://127.0.0.1:${port}`,
      'Authorization: Bearer launcher-secret',
      'Cookie: isagi_session=signed-secret',
    ]);
    assert.equal(socket.status, 101);
    assert.deepEqual(calls, [`attach ${LIVE}`]);

    const seen = upstream.upgrades[0]!;
    assert.equal(seen.url, `/devtools/page/${LIVE}`);
    const headers = headerMap(seen.rawHeaders);
    assert.deepEqual(headers.get('host'), [`127.0.0.1:${upstream.port}`]);
    assert.deepEqual(headers.get('origin'), [`http://127.0.0.1:${upstream.port}`]);
    assert.deepEqual(headers.get('upgrade'), ['websocket']);
    assert.equal(headers.has('cookie'), false);
    assert.equal(headers.has('authorization'), false);
    assert.doesNotMatch(seen.rawHeaders.join('\n'), /secret/u);

    socket.socket.write('{"id":1}');
    await until(() => socket.body() === '{"id":1}', 'the echo');
    assert.deepEqual(upstream.received, ['{"id":1}']);

    socket.socket.destroy();
    await until(() => calls.length === 2, 'the detach');
    assert.deepEqual(calls, [`attach ${LIVE}`, `detach ${LIVE}`]);
  });
});

test('a client that leaves before the forward starts leaves nothing attached or open', async () => {
  await withProxy(async ({ port, upstream, calls, hold, clients }) => {
    // Resets while DevTools is still attaching, so the socket has closed before the forward can listen to it.
    const attach = hold('attach');
    const leaving = net.connect(port, '127.0.0.1');
    leaving.on('error', () => {});
    leaving.write(
      `GET /devtools/page/${LIVE} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`,
    );
    await until(() => calls.length === 1, 'the attach');
    leaving.resetAndDestroy();
    await until(async () => (await clients()) === 0, 'the reset');
    attach();
    await until(() => calls.length === 2, 'the detach');
    assert.deepEqual(calls, [`attach ${LIVE}`, `detach ${LIVE}`]);

    // The same for a plain request, here while the debug port is being looked up.
    const lookup = hold('debugPort');
    const asset = net.connect(port, '127.0.0.1');
    asset.on('error', () => {});
    asset.write(`GET /devtools/devtools_app.html HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`);
    await until(async () => (await clients()) === 1, 'the request');
    await new Promise((resolve) => setTimeout(resolve, 50));
    asset.resetAndDestroy();
    await until(async () => (await clients()) === 0, 'the reset');
    lookup();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(upstream.connections(), 0);
  });
});

test('the page window closing ends the DevTools socket and detaches', async () => {
  await withProxy(async ({ port, upstream, calls }) => {
    const socket = await upgrade(port, `/devtools/page/${LIVE}`);
    const closed = new Promise<void>((resolve) => socket.socket.on('close', () => resolve()));
    upstream.dropSockets();
    await closed;
    await until(() => calls.length === 2, 'the detach');
  });
});

test('a real pending popup is refused by the DevTools proxy and upgrades once promoted to a durable surface', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-devtools-popup-'));
  const upstream = await startDebugPort();
  const fastify: FastifyInstance = Fastify({ logger: false });
  const pendingCdpId = 'AABBCCDD11223344AABBCCDD11223344';

  const makeLive = (): LiveBrowserTarget => ({
    cdpTargetId: pendingCdpId,
    mainFrameId: pendingCdpId,
    frameIds: new Set([pendingCdpId]),
    isInitiallyLoaded: true,
    syncNavigationSeq: () => {},
    viewport: {
      width: 1280,
      height: 800,
      deviceScaleFactor: 2,
      presetId: 'responsive',
      orientation: 'portrait',
      mobile: false,
    },
    beginNavigation: () => {},
    navigate: () => Effect.void,
    goBack: () => Effect.succeed(false),
    goForward: () => Effect.succeed(false),
    reload: () => Effect.succeed(false),
    startScreencast: () => Effect.void,
    stopScreencast: () => Effect.void,
    ackScreencastFrame: () => Effect.void,
    captureScreenshot: () => Effect.succeed(null),
    reloadForDevice: () => Effect.void,
    setViewport: () => Effect.void,
    mirrorAgentDeviceMetrics: () => Effect.void,
    restoreDeviceState: () => Effect.void,
    setDebuggerWatch: () => Effect.void,
    freeze: () => Effect.void,
    thaw: () => Effect.void,
    dispatchMouse: () => Effect.void,
    dispatchWheel: () => Effect.void,
    dispatchKey: () => Effect.void,
    insertText: () => Effect.void,
    replyDialog: () => Effect.succeed(false),
    replySelect: () => Effect.succeed(false),
    uploadFiles: () =>
      Effect.fail(
        new BrowserRejected({ reason: 'file_chooser_not_open', message: 'No chooser open.' }),
      ),
    cancelFileChooser: () => Effect.succeed(false),
    close: () => Effect.void,
  });

  const dataDir = Layer.succeed(DataDirectory, makeTestDataDirectory(dataRoot));
  const database = RuntimeDatabase.layer.pipe(Layer.provide(dataDir));
  const projects = ProjectRepository.layer.pipe(Layer.provide(database));
  const events = InternalEvents.layer;
  const repo = BrowserRepository.layer.pipe(Layer.provide(database));
  const driver = Layer.succeed(BrowserTargetDriver, {
    ensureReady: Effect.void,
    wsEndpoint: Effect.succeed('ws://127.0.0.1:9222/devtools/browser/fake'),
    createTarget: () => Effect.sync(makeLive),
    adoptTarget: () => Effect.sync(makeLive),
    sendHeldPopupOverrides: stubHeldPopupOverrides,
    onCrash: () => () => {},
    onPopupAttached: () => () => {},
    onTargetDestroyed: () => () => {},
    onDownloadEvent: () => () => {},
  });
  const host = Layer.succeed(ChromiumHost, {
    ensureStarted: Effect.die('the proxy never launches Chromium'),
    currentConnection: Effect.succeed(null),
    debugPort: Effect.succeed(upstream.port),
    onCrash: () => () => {},
    onPopupAttached: () => () => {},
    onTargetDestroyed: () => () => {},
    onDownloadEvent: () => () => {},
  });
  const browserService = BrowserService.layerNoDeps.pipe(
    Layer.provide([repo, driver, stubBrowserDownloadsStoreLayer, events]),
  );
  const fullLayer = Layer.mergeAll(database, projects, events, repo, host, browserService);

  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* RuntimeDatabase;
        const proj = yield* ProjectRepository;
        const browsers = yield* BrowserService;
        const services = yield* Effect.context<BrowserService | ChromiumHost>();

        installAllowedOrigins(fastify, ['http://allowed.test']);
        yield* Effect.tryPromise(() =>
          fastify.register(websocket, { options: { perMessageDeflate: false } }),
        );
        registerDevToolsProxy(fastify, {
          runPromise: (eff) => Effect.runPromise(Effect.provide(eff, services)),
          runFork: (eff) => {
            void Effect.runPromise(Effect.provide(eff, services)).catch(() => {});
          },
        });
        yield* Effect.tryPromise(() => fastify.listen({ host: '127.0.0.1', port: 0 }));
        const proxyPort = (fastify.server.address() as AddressInfo).port;

        const repoPath = join(dataRoot, 'repo');
        const { id: projectId } = yield* proj.createProject({
          name: 'dt',
          rootPath: repoPath,
          kind: 'folder',
        });
        yield* proj.reconcileProjectWorktrees({
          projectId,
          discovered: [{ path: repoPath, branch: null, head: null }],
        });
        const wt = (yield* proj.listWorktrees).find((w) => w.projectId === projectId)!;

        // 1. Real pending popup: DevTools proxy refuses with 404 before touching Chromium's debug port.
        const pending = yield* browsers.createEphemeral({
          worktreeId: wt.id,
          url: 'http://127.0.0.1:41234/popup',
          origin: 'pending_popup',
        });
        const refused = yield* Effect.tryPromise(() =>
          upgrade(proxyPort, `/devtools/page/${pendingCdpId}`),
        );
        assert.equal(refused.status, 404);
        assert.equal(upstream.connections(), 0);

        // 2. Once promoted to a durable surface, DevTools upgrades cleanly (101).
        const row = yield* db.transaction('insert_promoted', (tx) =>
          browsers.insertInTransaction(tx, {
            worktreeId: wt.id,
            lastUrl: 'http://127.0.0.1:41234/popup',
          }),
        );
        const { rebound } = yield* browsers.rebindEphemeralToDurable(pending.targetId, row);
        assert.equal(rebound, true);

        const upgraded = yield* Effect.tryPromise(() =>
          upgrade(proxyPort, `/devtools/page/${pendingCdpId}`),
        );
        assert.equal(upgraded.status, 101);
        upgraded.socket.destroy();
      }).pipe(Effect.scoped, Effect.provide(fullLayer)),
    );
  } finally {
    await fastify.close();
    await upstream.close();
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('unknown windows are refused before the debug port is contacted', async () => {
  await withProxy(async ({ port, upstream, calls, setLive }) => {
    const refused = await upgrade(port, `/devtools/page/00000000000000000000000000000000`);
    assert.equal(refused.status, 404);
    // The page closed between the lookup and the attach.
    setLive(false);
    assert.equal((await upgrade(port, `/devtools/page/${LIVE}`)).status, 404);
    assert.equal(upstream.connections(), 0);
    assert.deepEqual(calls, [`attach ${LIVE}`]);
  });
});

test('foreign and opaque origins are refused, over HTTP and as an upgrade', async () => {
  await withProxy(async ({ port, upstream }) => {
    for (const origin of ['http://evil.test', 'null']) {
      const headers = [`Origin: ${origin}`];
      assert.equal((await send(port, '/devtools/devtools_app.html', { headers })).status, 403);
      assert.equal((await upgrade(port, `/devtools/page/${LIVE}`, headers)).status, 403);
    }
    assert.equal(upstream.connections(), 0);
  });
});

test('answers 503 without a Chromium and 502 when its port refuses, detaching again', async () => {
  await withProxy(async ({ port, calls, setDebugPort }) => {
    setDebugPort(null);
    assert.equal((await send(port, '/devtools/devtools_app.html')).status, 503);
    assert.equal((await upgrade(port, `/devtools/page/${LIVE}`)).status, 503);
    assert.deepEqual(calls, []);

    const probe = net.createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const free = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    setDebugPort(free);
    assert.equal((await send(port, '/devtools/devtools_app.html')).status, 502);
    assert.equal((await upgrade(port, `/devtools/page/${LIVE}`)).status, 502);
    await until(() => calls.length === 2, 'the detach');
    assert.deepEqual(calls, [`attach ${LIVE}`, `detach ${LIVE}`]);
  });
});
