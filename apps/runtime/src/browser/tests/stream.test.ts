import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import websocket from '@fastify/websocket';
import { Duration, Effect, Fiber, Layer } from 'effect';
import Fastify from 'fastify';

import { BROWSER_STREAM_CLOSE_CODES, type BrowserViewportState } from '@isagi/shared/contracts';

import { InternalEvents } from '../../platform/events/index.js';
import {
  acquireBinaryWsConnection,
  webSocketServerOptions,
  installAllowedOrigins,
  type BinaryWebSocketLike,
  type RouteRuntime,
} from '../../platform/http/index.js';
import {
  DataDirectory,
  RuntimeDatabase,
  type RuntimeDrizzleDatabase,
} from '../../platform/persistence/index.js';
import { makeTestDataDirectory } from '../../platform/persistence/testing.js';
import { ProjectRepository } from '../../projects/repository.js';
import { registerBrowserRoutes } from '../api.js';
import { BrowserHostSetupRequired, BrowserLaunchFailed, BrowserRejected } from '../errors.js';
import {
  makeFrameWindow,
  MAX_FRAMES_IN_FLIGHT,
  MAX_SOCKET_BUFFER_BYTES,
  MAX_UNSENT_FRAME_BYTES,
} from '../session/frame-window.js';
import { makeMotionDetailTracker, MOTION_DETAILS } from '../session/motion-detail.js';
import { presetViewport } from '../session/presets.js';
import { BrowserRepository } from '../session/repository.js';
import {
  captureInMotion,
  createScreencastController,
  MOTION_AFTER_FRAMES,
  SCREENCAST_SETTLE_MS,
  type ScreencastController,
  shouldFreezeTarget,
} from '../session/screencast.js';
import { BrowserService, durableTargetId } from '../session/service.js';
import {
  BrowserTargetDriver,
  type BrowserTargetCallbacks,
  type BrowserTargetDriverShape,
  type LiveBrowserTarget,
} from '../session/target.js';
import { stubBrowserDownloadsStoreLayer, stubHeldPopupOverrides } from '../testing.js';

interface RecordedFakeTarget {
  readonly cdpTargetId: string;
  readonly callbacks: BrowserTargetCallbacks;
  viewport: BrowserViewportState;
  screencastStarts: Array<{ maxWidth: number; maxHeight: number; quality: number }>;
  screencastStops: number;
  /** How long starting a screencast takes, and so how long a pause or resume holds the target. */
  screencastStartMs: number;
  ackedSessions: number[];
  freezeCount: number;
  thawCount: number;
  screenshotCalls: number;
  keyEvents: unknown[];
  insertedTexts: string[];
  /** Every viewport sent to the page, in order. */
  viewports: BrowserViewportState[];
  /** Holds `setViewport` until it resolves, as a page busy in script does. */
  viewportGate: Promise<void> | null;
  debuggerWatch: boolean[];
  closed: boolean;
}

function makeStreamingFakeDriver(
  options: {
    readonly failEnsure?: BrowserHostSetupRequired | BrowserLaunchFailed;
    readonly stillBytes?: Uint8Array | null;
  } = {},
) {
  let seq = 0;
  const targets: RecordedFakeTarget[] = [];
  const crashListeners = new Set<() => void>();

  const driver: BrowserTargetDriverShape = {
    ensureReady: options.failEnsure ? Effect.fail(options.failEnsure) : Effect.void,
    wsEndpoint: Effect.succeed('ws://127.0.0.1:9222/devtools/browser/fake'),
    createTarget: (callbacks) =>
      Effect.sync(() => {
        const cdpTargetId = `cdp-stream-${++seq}`;
        const record: RecordedFakeTarget = {
          cdpTargetId,
          callbacks,
          viewport: {
            width: 1280,
            height: 800,
            deviceScaleFactor: 2,
            presetId: 'responsive',
            orientation: 'portrait',
            mobile: false,
          },
          screencastStarts: [],
          screencastStops: 0,
          screencastStartMs: 0,
          ackedSessions: [],
          freezeCount: 0,
          thawCount: 0,
          screenshotCalls: 0,
          keyEvents: [],
          insertedTexts: [],
          viewports: [],
          viewportGate: null,
          debuggerWatch: [],
          closed: false,
        };
        targets.push(record);
        const live: LiveBrowserTarget = {
          cdpTargetId,
          mainFrameId: cdpTargetId,
          frameIds: new Set([cdpTargetId]),
          isInitiallyLoaded: true,
          syncNavigationSeq: () => {},
          get viewport() {
            return record.viewport;
          },
          beginNavigation: () => {},
          navigate: () => Effect.void,
          goBack: () => Effect.succeed(false),
          goForward: () => Effect.succeed(false),
          reload: () => Effect.succeed(false),
          startScreencast: (opts) =>
            Effect.sync(() => {
              record.screencastStarts.push(opts);
              return record.screencastStartMs;
            }).pipe(Effect.flatMap((ms) => (ms > 0 ? Effect.sleep(ms) : Effect.void))),
          stopScreencast: () =>
            Effect.sync(() => {
              record.screencastStops += 1;
            }),
          ackScreencastFrame: (sessionId) =>
            Effect.sync(() => {
              record.ackedSessions.push(sessionId);
            }),
          captureScreenshot: () =>
            Effect.sync(() => {
              record.screenshotCalls += 1;
              return options.stillBytes ?? null;
            }),
          reloadForDevice: () => Effect.void,
          setViewport: (vp) =>
            Effect.gen(function* () {
              record.viewports.push(vp);
              const gate = record.viewportGate;
              if (gate) yield* Effect.promise(() => gate);
              record.viewport = vp;
            }),
          mirrorAgentDeviceMetrics: () => Effect.void,
          restoreDeviceState: () => Effect.void,
          setDebuggerWatch: (watching) =>
            Effect.sync(() => {
              record.debuggerWatch.push(watching);
            }),
          freeze: () =>
            Effect.sync(() => {
              record.freezeCount += 1;
            }),
          thaw: () =>
            Effect.sync(() => {
              record.thawCount += 1;
            }),
          dispatchMouse: () => Effect.void,
          dispatchWheel: () => Effect.void,
          dispatchKey: (input) =>
            Effect.sync(() => {
              record.keyEvents.push(input);
            }),
          insertText: (text) =>
            Effect.sync(() => {
              record.insertedTexts.push(text);
            }),
          replyDialog: () => Effect.succeed(false),
          replySelect: () => Effect.succeed(false),
          uploadFiles: () =>
            Effect.fail(
              new BrowserRejected({
                reason: 'file_chooser_not_open',
                message: 'No file chooser open.',
              }),
            ),
          cancelFileChooser: () => Effect.succeed(false),
          close: () =>
            Effect.sync(() => {
              record.closed = true;
            }),
        };
        return live;
      }),
    adoptTarget: () => Effect.die('adoptTarget not used'),
    sendHeldPopupOverrides: stubHeldPopupOverrides,
    onCrash: (listener) => {
      crashListeners.add(listener);
      return () => crashListeners.delete(listener);
    },
    onPopupAttached: () => () => {},
    onTargetDestroyed: () => () => {},
    onDownloadEvent: () => () => {},
  };

  return {
    driver,
    targets,
    triggerCrash: () => {
      for (const listener of [...crashListeners]) listener();
    },
  };
}

function makeTestLayer(dataRoot: string, driver: BrowserTargetDriverShape) {
  const dataDir = Layer.succeed(DataDirectory, makeTestDataDirectory(dataRoot));
  const database = RuntimeDatabase.layer.pipe(Layer.provide(dataDir));
  const events = InternalEvents.layer;
  const projects = ProjectRepository.layer.pipe(Layer.provide(database));
  const repo = BrowserRepository.layer.pipe(Layer.provide(database));
  const fakeDriver = Layer.succeed(BrowserTargetDriver, driver);
  const service = BrowserService.layerNoDeps.pipe(
    Layer.provide([repo, fakeDriver, stubBrowserDownloadsStoreLayer, events]),
  );
  return Layer.mergeAll(database, events, projects, repo, service);
}

async function seedSession(
  runPromise: <A, E>(
    effect: Effect.Effect<A, E, RuntimeDatabase | ProjectRepository | BrowserService>,
  ) => Promise<A>,
  rootPath: string,
  worktreeName = 'wt-1',
) {
  return runPromise(
    Effect.gen(function* () {
      const db = yield* RuntimeDatabase;
      const projects = yield* ProjectRepository;
      const service = yield* BrowserService;
      const { id: projectId } = yield* projects.createProject({
        name: `proj-${worktreeName}`,
        rootPath,
        kind: 'folder',
      });
      yield* projects.reconcileProjectWorktrees({
        projectId,
        discovered: [{ path: rootPath, branch: null, head: null }],
      });
      const worktrees = yield* projects.listWorktrees;
      const worktree = worktrees.find((w) => w.projectId === projectId)!;
      const row = yield* db.transaction('seed-browser', (tx: RuntimeDrizzleDatabase) =>
        service.insertInTransaction(tx, {
          worktreeId: worktree.id,
          lastUrl: 'http://localhost:3000',
          title: 'Test Page',
        }),
      );
      return { worktreeId: worktree.id, sessionId: row.id, targetId: durableTargetId(row.id) };
    }),
  );
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function probeUpgrade(
  port: number,
  path: string,
  headers: Record<string, string>,
): Promise<{
  readonly statusCode: number;
  readonly headers: Record<string, string | string[] | undefined>;
}> {
  return new Promise((resolve, reject) => {
    const key = randomBytes(16).toString('base64');
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      path,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': key,
        ...headers,
      },
    });
    req.once('upgrade', (res, socket) => {
      const expectedAccept = createHash('sha1')
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');
      assert.equal(res.headers['sec-websocket-accept'], expectedAccept);
      socket.destroy();
      resolve({ statusCode: 101, headers: res.headers });
    });
    req.once('response', (res) => {
      // `@fastify/websocket` destroys the refused upgrade socket after sending 403.
      req.removeListener('error', reject);
      req.on('error', () => {});
      res.on('error', () => {});
      res.resume();
      resolve({ statusCode: res.statusCode ?? 0, headers: res.headers });
    });
    req.once('error', reject);
    req.end();
  });
}

test('acquireBinaryWsConnection ignores client binary frames and supports binary send, close code and terminate', async () => {
  const emitter = new EventEmitter();
  const sent: Array<string | Uint8Array> = [];
  let closedWith: { code?: number; reason?: string } | null = null;
  let terminated = false;
  let readyState = 1;
  const fakeSocket: BinaryWebSocketLike = {
    get readyState() {
      return readyState;
    },
    bufferedAmount: 42,
    ping: () => {},
    send: (data: string | Uint8Array) => sent.push(data),
    close: (code, reason) => {
      readyState = 3;
      closedWith = {
        ...(code !== undefined ? { code } : {}),
        ...(reason !== undefined ? { reason } : {}),
      };
    },
    terminate: () => {
      readyState = 3;
      terminated = true;
    },
    on: (event, listener) => emitter.on(event, listener),
    once: (event, listener) => emitter.once(event, listener),
    off: (event, listener) => emitter.off(event, listener),
  };

  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const ws = yield* acquireBinaryWsConnection(fakeSocket);
        assert.equal(yield* ws.bufferedAmount, 42);
        yield* ws.sendJson({ type: 'state' });
        yield* ws.sendBinary(new Uint8Array([1, 2, 3]), { compress: false });
        // Binary client messages are ignored; text messages are queued.
        emitter.emit('message', Buffer.from([0xff, 0xd8]), true);
        emitter.emit('message', Buffer.from('{"type":"ack"}'), false);
        yield* ws.terminate;
        // Re-open mock state to verify `close(code, reason)` independently.
        readyState = 1;
        yield* ws.close(4404, 'target_closed');
      }),
    ),
  );

  assert.equal(sent[0], JSON.stringify({ type: 'state' }));
  assert.deepEqual(sent[1], new Uint8Array([1, 2, 3]));
  assert.deepEqual(closedWith, { code: 4404, reason: 'target_closed' });
  assert.equal(terminated, true);
});

/**
 * Sixty frames a second into a window over a link that carries one frame every `serviceMs` and delays each by `delayMs`.
 * Returns how many arrived in the last second and how long the last of them took.
 */
function simulateLink(serviceMs: number, delayMs: number) {
  const win = makeFrameWindow();
  const arrivals: Array<{ readonly at: number; readonly sentAt: number }> = [];
  const arrived: Array<{ readonly at: number; readonly tookMs: number }> = [];
  let linkFreeAt = 0;
  for (let now = 0; now < 10_000; now++) {
    while (arrivals[0] && arrivals[0].at <= now) {
      const { at, sentAt } = arrivals.shift()!;
      win.acked(now);
      arrived.push({ at, tookMs: at - sentAt });
    }
    if (now % 17 === 0 && win.canSend(0)) {
      win.sent(now);
      linkFreeAt = Math.max(linkFreeAt, now) + serviceMs;
      arrivals.push({ at: linkFreeAt + delayMs, sentAt: now });
    }
  }
  const recent = arrived.filter(({ at }) => at >= 9_000);
  return { fps: recent.length, slowestMs: Math.max(...recent.map(({ tookMs }) => tookMs)) };
}

test('makeFrameWindow overlaps frames for 60 fps however long the trip, and barely queues on a slow link', () => {
  const near = simulateLink(5, 30);
  assert.ok(near.fps >= 58, `near: ${near.fps}`);
  const far = simulateLink(5, 200);
  assert.ok(far.fps >= 58, `far: ${far.fps}`);
  // Carries about 10 frames a second. The window may queue a frame or two behind it, never a window of them.
  const slow = simulateLink(100, 10);
  assert.ok(slow.fps >= 8, `slow: ${slow.fps}`);
  assert.ok(slow.slowestMs <= 3 * 100, `slow: ${slow.slowestMs} ms`);
});

test('makeFrameWindow bounds the frames in flight, ignores stray acks, and waits while bytes pile up unsent', () => {
  const win = makeFrameWindow();
  win.acked(1);
  let inFlight = 0;
  for (let round = 0; round < 50; round++) {
    while (win.canSend(0)) {
      win.sent(round);
      inFlight += 1;
    }
    win.acked(round + 1);
    inFlight -= 1;
  }
  assert.ok(inFlight < MAX_FRAMES_IN_FLIGHT);
  assert.equal(win.canSend(MAX_UNSENT_FRAME_BYTES + 1), false);
  assert.equal(win.canSend(0), true);
  for (; inFlight > 0; inFlight--) win.acked(51);
  assert.equal(win.canSend(MAX_UNSENT_FRAME_BYTES + 1), true, 'an acknowledgement must follow');
});

test('motion detail coarsens for a viewer that drops frames and retries a finer level less often each time', () => {
  const tracker = makeMotionDetailTracker();
  let now = 0;
  const run = (seconds: number, dropsAt: (level: number) => boolean) => {
    const levels: number[] = [];
    for (let i = 0; i < seconds * 60; i++) {
      now += 1_000 / 60;
      const level = tracker.frame(now, i % 2 === 0 && dropsAt(levels.at(-1) ?? 0));
      if (levels.at(-1) !== level) levels.push(level);
    }
    return levels;
  };
  assert.deepEqual(
    run(3, () => false),
    [0],
  );
  // A link that carries only level 1.
  const first = run(20, (level) => level === 0);
  const second = run(20, (level) => level === 0);
  assert.equal(first.at(-1), 1);
  assert.ok(first.filter((level) => level === 0).length >= 2, 'the finer level is tried again');
  assert.ok(second.length < first.length, `${second.length} switches after ${first.length}`);
  assert.equal(Math.max(...first, ...second), 1);
});

test('motion detail does not judge the link by single changes of a resting page', () => {
  const tracker = makeMotionDetailTracker();
  for (let i = 0; i < 400; i++) assert.equal(tracker.frame(i * 500, true), 0);
});

test('captureInMotion keeps the shape, never enlarges, and never raises the quality', () => {
  const small = { maxWidth: 2560, maxHeight: 1600, quality: 70 };
  assert.deepEqual(captureInMotion(small, MOTION_DETAILS[0]), { ...small, everyNthFrame: 1 });
  const large = captureInMotion(
    { maxWidth: 3840, maxHeight: 2160, quality: 60 },
    MOTION_DETAILS[0],
  );
  assert.ok(large.maxWidth * large.maxHeight <= MOTION_DETAILS[0].maxPixels * 1.001);
  assert.ok(Math.abs(large.maxWidth / large.maxHeight - 16 / 9) < 0.002);
  assert.equal(large.quality, 60);
});

async function withScreencast(
  use: (harness: {
    readonly controller: ScreencastController;
    /** Capture commands since the last look. */
    readonly calls: string[];
    /** What viewers were sent: `frame N` for the Nth capture, `still N`. */
    readonly shown: string[];
    readonly frames: (count: number, everyMs: number) => Effect.Effect<void>;
  }) => Effect.Effect<void>,
  screenshot: (still: number) => Uint8Array | null = (still) => new Uint8Array([1, still]),
) {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const calls: string[] = [];
        const shown: string[] = [];
        let stills = 0;
        let sequence = 0;
        const controller = createScreencastController(
          yield* Effect.scope,
          {
            startScreencast: (config) =>
              Effect.sync(() => {
                calls.push(`start ${config.maxWidth} every ${config.everyNthFrame}`);
              }),
            stopScreencast: () => Effect.void,
            ackScreencastFrame: () => Effect.void,
            captureScreenshot: () => Effect.sync(() => screenshot(++stills)),
          },
          ({ data }) => shown.push(`${data[0] === 1 ? 'still' : 'frame'} ${data[1]}`),
        );
        const frames = (count: number, everyMs: number) =>
          Effect.gen(function* () {
            for (let i = 0; i < count; i++) {
              sequence += 1;
              yield* controller.onScreencastFrame(new Uint8Array([2, sequence]), sequence);
              yield* Effect.sleep(Duration.millis(everyMs));
            }
          });
        yield* use({ controller, calls, shown, frames });
        yield* controller.stop();
      }),
    ),
  );
}

const largePane = { maxWidth: 3840, maxHeight: 2160, quality: 70 };

test('a large page at rest changes only through full-size stills, and answers input at once with a smaller frame', () =>
  withScreencast(({ controller, calls, shown, frames }) =>
    Effect.gen(function* () {
      yield* controller.start(largePane);
      assert.deepEqual(calls.splice(0), ['start 2698 every 1']);
      yield* Effect.sleep(Duration.millis(20));
      assert.deepEqual(shown.splice(0), ['still 1']);

      // A caret blinking for as long as it likes never blurs the page.
      yield* frames(3, 260);
      assert.deepEqual(shown.splice(0), ['still 2', 'still 3', 'still 4']);

      yield* controller.noteInput();
      yield* frames(1, 10);
      assert.deepEqual(shown.splice(0), ['frame 4']);
      yield* Effect.sleep(Duration.millis(SCREENCAST_SETTLE_MS + 50));
      assert.deepEqual(shown, ['still 5']);
      assert.deepEqual(calls, [], 'none of it restarts the capture');
    }),
  ));

test('a large page that starts moving by itself streams from its second frame', () =>
  withScreencast(({ controller, shown, frames }) =>
    Effect.gen(function* () {
      yield* controller.start(largePane);
      yield* Effect.sleep(Duration.millis(20));
      shown.length = 0;
      yield* frames(4, 10);
      assert.deepEqual(shown, ['frame 2', 'frame 3', 'frame 4']);
    }),
  ));

test('a held frame is shown after all when its still cannot be taken', () =>
  withScreencast(
    ({ controller, shown, frames }) =>
      Effect.gen(function* () {
        yield* controller.start(largePane);
        yield* Effect.sleep(Duration.millis(20));
        yield* frames(1, 120);
        assert.deepEqual(shown, ['still 1', 'frame 1']);
      }),
    (still) => (still === 1 ? new Uint8Array([1, still]) : null),
  ));

test('a weak link skips frames only while the page moves', () =>
  withScreencast(({ controller, calls, frames }) =>
    Effect.gen(function* () {
      yield* controller.start(largePane);
      calls.length = 0;
      yield* controller.setMotionDetail(2);
      assert.deepEqual(calls.splice(0), ['start 1908 every 1']);
      yield* frames(MOTION_AFTER_FRAMES + 1, 10);
      assert.deepEqual(calls.splice(0), ['start 1908 every 2']);
      yield* Effect.sleep(Duration.millis(SCREENCAST_SETTLE_MS + 50));
      assert.deepEqual(calls, ['start 1908 every 1']);
    }),
  ));

test('shouldFreezeTarget enforces every condition in program design §4.4', () => {
  const base = {
    worktreeId: 1,
    activeWorktreeId: 2,
    activeUnpausedViewerCount: 0,
    devToolsAttachmentCount: 0,
    hasActiveDialog: false,
    activeTransferCount: 0,
    hasAgentControl: false,
    status: 'ready',
  };
  assert.equal(shouldFreezeTarget(base), true);
  assert.equal(shouldFreezeTarget({ ...base, activeWorktreeId: 1 }), false, 'active worktree');
  assert.equal(
    shouldFreezeTarget({ ...base, activeUnpausedViewerCount: 1 }),
    false,
    'unpaused viewer',
  );
  assert.equal(
    shouldFreezeTarget({ ...base, devToolsAttachmentCount: 1 }),
    false,
    'DevTools attached',
  );
  assert.equal(shouldFreezeTarget({ ...base, hasActiveDialog: true }), false, 'active dialog');
  assert.equal(shouldFreezeTarget({ ...base, activeTransferCount: 1 }), false, 'active transfer');
  assert.equal(shouldFreezeTarget({ ...base, hasAgentControl: true }), false, 'agent control');
  assert.equal(shouldFreezeTarget({ ...base, status: 'frozen' }), false, 'already frozen');
  assert.equal(shouldFreezeTarget({ ...base, status: 'crashed' }), false, 'crashed');
});

test('stream route compresses frames only for a slow viewer, rejects Origin: null and foreign origins, supersedes unsent frames, and enforces close codes', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-browser-stream-'));
  const fake = makeStreamingFakeDriver();
  const layer = makeTestLayer(dataRoot, fake.driver);

  const fastify = Fastify({ logger: false });
  installAllowedOrigins(fastify, ['http://allowed.test']);
  await fastify.register(websocket, { options: webSocketServerOptions });
  const framesCompressed: boolean[] = [];
  fastify.websocketServer.on(
    'connection',
    (socket: { send: (...args: readonly unknown[]) => void }) => {
      const send = socket.send.bind(socket);
      Object.assign(socket, {
        send: (data: unknown, options?: { readonly compress: boolean }) => {
          if (options) framesCompressed.push(options.compress);
          send(data, options);
        },
      });
    },
  );

  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const services = yield* Layer.build(layer);
          const runPromise = <A, E>(
            effect: Effect.Effect<
              A,
              E,
              | RuntimeDatabase
              | InternalEvents
              | ProjectRepository
              | BrowserRepository
              | BrowserService
            >,
          ) => Effect.runPromise(Effect.provide(effect, services));

          const routeRuntime: RouteRuntime<BrowserService> = {
            runPromise: (effect) => Effect.runPromise(Effect.provide(effect, services)),
            runFork: (effect) => {
              void Effect.runPromise(Effect.provide(effect, services)).catch(() => {});
            },
          };
          registerBrowserRoutes(fastify, routeRuntime);

          yield* Effect.tryPromise(() => fastify.listen({ host: '127.0.0.1', port: 0 }));
          const port = (fastify.server.address() as AddressInfo).port;
          const baseWs = `ws://127.0.0.1:${port}/api/v1/browser/targets`;

          const { targetId } = yield* Effect.tryPromise(() => seedSession(runPromise, dataRoot));

          // 1. Reject Origin: null and foreign origin with 403
          const nullOrigin = yield* Effect.tryPromise(() =>
            fastify.inject({
              method: 'GET',
              url: `/api/v1/browser/targets/${targetId}/stream`,
              headers: { origin: 'null' },
            }),
          );
          assert.equal(nullOrigin.statusCode, 403);

          const foreignOrigin = yield* Effect.tryPromise(() =>
            fastify.inject({
              method: 'GET',
              url: `/api/v1/browser/targets/${targetId}/stream`,
              headers: { origin: 'https://evil.example' },
            }),
          );
          assert.equal(foreignOrigin.statusCode, 403);

          // 2. Valid upgrade negotiates compression with a client that offers it
          const deflateProbe = yield* Effect.tryPromise(() =>
            probeUpgrade(port, `/api/v1/browser/targets/${targetId}/stream`, {
              Origin: 'http://allowed.test',
              'Sec-WebSocket-Extensions': 'permessage-deflate; client_max_window_bits',
            }),
          );
          assert.equal(deflateProbe.statusCode, 101);
          assert.match(
            String(deflateProbe.headers['sec-websocket-extensions']),
            /^permessage-deflate/,
          );

          // 3. Missing target returns close code 4404
          const missingCode = yield* Effect.tryPromise(
            () =>
              new Promise<number>((resolve) => {
                const ws = new WebSocket(`${baseWs}/durable:99999/stream`);
                ws.addEventListener('close', (event) => resolve(event.code), { once: true });
              }),
          );
          assert.equal(missingCode, BROWSER_STREAM_CLOSE_CODES.TARGET_CLOSED);

          // 4. Open real WebSocket client (no Origin header -> admitted local client)
          const receivedBinaries: Uint8Array[] = [];
          const receivedJson: unknown[] = [];

          const client = yield* Effect.tryPromise(
            () =>
              new Promise<WebSocket>((resolve, reject) => {
                const ws = new WebSocket(`${baseWs}/${targetId}/stream`);
                ws.binaryType = 'arraybuffer';
                ws.addEventListener('message', (event) => {
                  if (event.data instanceof ArrayBuffer) {
                    receivedBinaries.push(new Uint8Array(event.data));
                  } else if (typeof event.data === 'string') {
                    receivedJson.push(JSON.parse(event.data));
                  }
                });
                ws.addEventListener('open', () => resolve(ws), { once: true });
                ws.addEventListener('error', (err) => reject(err), { once: true });
              }),
          );

          yield* Effect.tryPromise(() => wait(50));
          assert.equal(fake.targets.length, 1);
          const target = fake.targets[0]!;
          assert.ok(target.screencastStarts.length >= 1);

          // 5. Emit 3 frames while client does not ack:
          //    - Frame 1 goes out
          //    - Frame 2 becomes pending
          //    - Frame 3 supersedes Frame 2
          const f1 = new Uint8Array([0xff, 0xd8, 1]);
          const f2 = new Uint8Array([0xff, 0xd8, 2]);
          const f3 = new Uint8Array([0xff, 0xd8, 3]);
          target.callbacks.onEvent({ kind: 'screencast_frame', data: f1, sessionId: 101 });
          target.callbacks.onEvent({ kind: 'screencast_frame', data: f2, sessionId: 102 });
          target.callbacks.onEvent({ kind: 'screencast_frame', data: f3, sessionId: 103 });

          yield* Effect.tryPromise(() => wait(80));
          assert.deepEqual(receivedBinaries, [f1]);
          // Chromium hears back about every frame, whatever this viewer could take.
          assert.deepEqual(target.ackedSessions, [101, 102, 103]);

          // Ack f1 -> f3 is now delivered (never f2!)
          client.send(JSON.stringify({ type: 'ack' }));
          yield* Effect.tryPromise(() => wait(80));

          assert.ok(
            receivedBinaries.some((b) => b.byteLength === 3 && b[2] === 3),
            'newest pending frame f3 delivered after ack',
          );
          assert.equal(
            receivedBinaries.some((b) => b.byteLength === 3 && b[2] === 2),
            false,
            'superseded frame f2 must never be sent',
          );
          assert.deepEqual(framesCompressed, [false, false]);

          // A viewer that keeps missing frames is on a slow link, where smaller ones are worth the work.
          for (let sessionId = 100; sessionId < 160; sessionId += 1) {
            target.callbacks.onEvent({
              kind: 'screencast_frame',
              data: new Uint8Array([0xff, 0xd8, sessionId]),
              sessionId,
            });
            yield* Effect.tryPromise(() => wait(2));
          }
          yield* Effect.tryPromise(() => wait(50));
          // Both frames still on their way arrive.
          client.send(JSON.stringify({ type: 'ack' }));
          client.send(JSON.stringify({ type: 'ack' }));
          yield* Effect.tryPromise(() => wait(50));
          assert.equal(framesCompressed.at(-1), true);
          assert.deepEqual(receivedBinaries.at(-1), new Uint8Array([0xff, 0xd8, 159]));

          // 6. Last-active-viewer responsive resize (debounced 100 ms, clamped)
          client.send(JSON.stringify({ type: 'resize', width: 900, height: 600 }));
          yield* Effect.tryPromise(() => wait(160));
          assert.equal(target.viewport.width, 900);
          assert.equal(target.viewport.height, 600);
          const lastStart = target.screencastStarts[target.screencastStarts.length - 1]!;
          // 2x, within what the slow link just left it.
          const resized = captureInMotion(
            { maxWidth: 1800, maxHeight: 1200, quality: 70 },
            MOTION_DETAILS[1],
          );
          assert.equal(lastStart.maxWidth, resized.maxWidth);
          assert.equal(lastStart.maxHeight, resized.maxHeight);

          // 7. Pause stops screencast; resume restarts it
          const stopsBefore = target.screencastStops;
          client.send(JSON.stringify({ type: 'pause' }));
          yield* Effect.tryPromise(() => wait(50));
          assert.ok(target.screencastStops > stopsBefore, 'pause stops screencast');

          const startsBefore = target.screencastStarts.length;
          client.send(JSON.stringify({ type: 'resume' }));
          yield* Effect.tryPromise(() => wait(50));
          assert.ok(target.screencastStarts.length > startsBefore, 'resume restarts screencast');

          // 8. Crash sends error control frame + close code 4410
          const closeCodePromise = new Promise<number>((resolve) => {
            client.addEventListener('close', (event) => resolve(event.code), { once: true });
          });
          fake.triggerCrash();
          const crashCloseCode = yield* Effect.tryPromise(() => closeCodePromise);
          assert.equal(crashCloseCode, BROWSER_STREAM_CLOSE_CODES.TERMINAL_ERROR);
          assert.ok(
            receivedJson.some(
              (m) =>
                typeof m === 'object' &&
                m !== null &&
                (m as { type?: string; code?: string }).type === 'error' &&
                (m as { code?: string }).code === 'chromium_crashed',
            ),
          );
        }),
      ),
    );
  } finally {
    await fastify.close();
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('freeze/thaw driven by worktree activation and viewer pause; paused viewer never thaws a frozen page', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-browser-freeze-'));
  const fake = makeStreamingFakeDriver();
  const layer = makeTestLayer(dataRoot, fake.driver);

  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const services = yield* Layer.build(layer);
        const runPromise = <A, E>(
          effect: Effect.Effect<
            A,
            E,
            | RuntimeDatabase
            | InternalEvents
            | ProjectRepository
            | BrowserRepository
            | BrowserService
          >,
        ) => Effect.runPromise(Effect.provide(effect, services));

        const { worktreeId, targetId } = yield* Effect.tryPromise(() =>
          seedSession(runPromise, dataRoot),
        );

        const events = yield* Effect.provide(InternalEvents, services);
        const service = yield* Effect.provide(BrowserService, services);

        // Announce restored active worktree = worktreeId
        yield* events.publish({
          type: 'worktree_activation_change',
          previousWorktreeId: null,
          nextWorktreeId: worktreeId,
          cause: 'startup_restored',
        });
        yield* Effect.tryPromise(() => wait(30));

        // Attach viewer 1 (unpaused) -> starts screencast, not frozen
        const v1 = yield* service.attachViewer(targetId, { id: 'v1', paused: false });
        assert.equal(fake.targets.length, 1);
        const target = fake.targets[0]!;
        assert.equal(target.freezeCount, 0);

        // Detach viewer 1 while worktree is still ACTIVE -> stops screencast, does NOT freeze
        yield* v1.detach;
        assert.equal(target.screencastStops, 1);
        assert.equal(target.freezeCount, 0, 'unwatched target in active worktree must not freeze');

        // Switch active worktree away -> unwatched target in inactive worktree freezes!
        yield* events.publish({
          type: 'worktree_activation_change',
          previousWorktreeId: worktreeId,
          nextWorktreeId: worktreeId + 999,
          cause: 'active_context_changed',
        });
        yield* Effect.tryPromise(() => wait(40));
        assert.equal(target.freezeCount, 1, 'unwatched target in inactive worktree freezes');

        // Attach a PAUSED viewer (e.g. background tab reconnecting) -> MUST NOT thaw or start screencast!
        const startsBeforePausedAttach = target.screencastStarts.length;
        const vPaused = yield* service.attachViewer(targetId, { id: 'v-paused', paused: true });
        assert.equal(target.thawCount, 0, 'paused viewer must NOT thaw a frozen page');
        assert.equal(
          target.screencastStarts.length,
          startsBeforePausedAttach,
          'paused viewer must NOT start screencast',
        );

        // Resume that viewer -> thaws and starts screencast!
        yield* vPaused.setPaused(false);
        assert.equal(target.thawCount, 1, 'resuming viewer thaws frozen page');
        assert.equal(target.screencastStarts.length, startsBeforePausedAttach + 1);

        yield* vPaused.detach;
      }),
    ),
  );

  rmSync(dataRoot, { recursive: true, force: true });
});

test('8 MiB socket bufferedAmount cut-off terminates slow viewer cleanly', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-browser-slow-'));
  const fake = makeStreamingFakeDriver();
  const layer = makeTestLayer(dataRoot, fake.driver);

  const fastify = Fastify({ logger: false });
  installAllowedOrigins(fastify, ['http://allowed.test']);
  await fastify.register(websocket, { options: { perMessageDeflate: false } });

  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const services = yield* Layer.build(layer);
          const runPromise = <A, E>(
            effect: Effect.Effect<
              A,
              E,
              | RuntimeDatabase
              | InternalEvents
              | ProjectRepository
              | BrowserRepository
              | BrowserService
            >,
          ) => Effect.runPromise(Effect.provide(effect, services));

          let terminatedSlow = false;
          const routeRuntime: RouteRuntime<BrowserService> = {
            runPromise: (effect) => Effect.runPromise(Effect.provide(effect, services)),
            runFork: (effect) => {
              void Effect.runPromise(Effect.provide(effect, services)).catch(() => {});
            },
          };
          registerBrowserRoutes(fastify, routeRuntime);

          // Also register a test hook to simulate bufferedAmount > MAX_SOCKET_BUFFER_BYTES on a real socket.
          fastify.addHook('onRequest', async () => {});

          yield* Effect.tryPromise(() => fastify.listen({ host: '127.0.0.1', port: 0 }));
          const port = (fastify.server.address() as AddressInfo).port;
          const { targetId } = yield* Effect.tryPromise(() => seedSession(runPromise, dataRoot));

          // Open a client and push an oversized > 8 MiB frame so `bufferedAmount + frameBytes > MAX_SOCKET_BUFFER_BYTES` triggers `terminate()`.
          const closed = new Promise<number>((resolve) => {
            const ws = new WebSocket(
              `ws://127.0.0.1:${port}/api/v1/browser/targets/${targetId}/stream`,
            );
            ws.addEventListener(
              'open',
              () => {
                setTimeout(() => {
                  const target = fake.targets[0];
                  if (target) {
                    target.callbacks.onEvent({
                      kind: 'screencast_frame',
                      data: new Uint8Array(MAX_SOCKET_BUFFER_BYTES + 1024),
                      sessionId: 777,
                    });
                  }
                }, 30);
              },
              { once: true },
            );
            ws.addEventListener(
              'close',
              (event) => {
                terminatedSlow = true;
                resolve(event.code);
              },
              { once: true },
            );
          });

          const code = yield* Effect.tryPromise(() => closed);
          assert.equal(terminatedSlow, true);
          // Abnormal closure (1006) when server calls `ws.terminate()`.
          assert.equal(code, 1006);
        }),
      ),
    );
  } finally {
    await fastify.close();
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('two-viewer responsive ownership follows interacting viewer, preserves size sent while paused, and surfaces navigationError', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-browser-two-viewers-'));
  const fake = makeStreamingFakeDriver();
  const layer = makeTestLayer(dataRoot, fake.driver);

  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const services = yield* Layer.build(layer);
          const runPromise = <A, E>(
            effect: Effect.Effect<
              A,
              E,
              | RuntimeDatabase
              | InternalEvents
              | ProjectRepository
              | BrowserRepository
              | BrowserService
            >,
          ) => Effect.runPromise(Effect.provide(effect, services));

          const { targetId } = yield* Effect.tryPromise(() => seedSession(runPromise, dataRoot));
          const service = yield* Effect.provide(BrowserService, services);

          const statesA: Array<{
            width: number;
            height: number;
            navError: { url: string; errorText: string } | null;
          }> = [];
          const vA = yield* service.attachViewer(targetId, {
            id: 'viewer-A',
            maxWidth: 2000,
            maxHeight: 1400,
            onState: (s) =>
              statesA.push({
                width: s.viewport.width,
                height: s.viewport.height,
                navError: s.navigationError,
              }),
          });
          const vB = yield* service.attachViewer(targetId, {
            id: 'viewer-B',
            maxWidth: 1000,
            maxHeight: 800,
          });

          assert.equal(fake.targets.length, 1);
          const target = fake.targets[0]!;

          // A resizes to 1000x700 -> viewport becomes 1000x700
          yield* vA.handleInput({ type: 'resize', width: 1000, height: 700 });
          yield* Effect.tryPromise(() => wait(160));
          assert.equal(target.viewport.width, 1000);
          assert.equal(target.viewport.height, 700);

          // B resizes to 500x400 -> viewport becomes 500x400
          yield* vB.handleInput({ type: 'resize', width: 500, height: 400 });
          yield* Effect.tryPromise(() => wait(160));
          assert.equal(target.viewport.width, 500);
          assert.equal(target.viewport.height, 400);

          // A clicks without sending another resize -> viewport follows A back to 1000x700!
          yield* vA.handleInput({
            type: 'mouse',
            action: 'down',
            x: 100,
            y: 100,
            button: 'left',
            buttons: 1,
            clickCount: 1,
            modifiers: 0,
          });
          yield* Effect.tryPromise(() => wait(160));
          assert.equal(target.viewport.width, 1000);
          assert.equal(target.viewport.height, 700);

          // A leaves and comes back at once while B is still watching, and says its size right behind
          // the resume, as a phone does: A takes the page, even while the pause is still being applied.
          target.screencastStartMs = 60;
          const turns = yield* Effect.forEach([true, false], (paused) =>
            Effect.forkChild(vA.setPaused(paused), { startImmediately: true }),
          );
          yield* vA.handleInput({ type: 'resize', width: 1000, height: 700 });
          yield* Effect.forEach(turns, Fiber.join);
          target.screencastStartMs = 0;
          yield* Effect.tryPromise(() => wait(200));
          assert.equal(target.viewport.width, 1000, 'a resize behind a resume takes the page');

          // Pause A, resize A while paused to 820x610, detach B, then resume A -> applies 820x610!
          // While A is paused and B is still unpaused, B takes ownership (500x400), and A's paused
          // resize (820x610) must not apply until A resumes.
          yield* vA.setPaused(true);
          yield* vA.handleInput({ type: 'resize', width: 820, height: 610 });
          yield* Effect.tryPromise(() => wait(160));
          assert.equal(target.viewport.width, 500, 'paused resize must not apply while paused');
          yield* vB.detach;
          yield* vA.setPaused(false);
          yield* Effect.tryPromise(() => wait(160));
          assert.equal(target.viewport.width, 820, 'paused resize must apply on resume');
          assert.equal(target.viewport.height, 610);

          // Navigation failure surfaces in state and clears on next commit
          target.callbacks.onEvent({
            kind: 'navigation_failed',
            url: 'http://127.0.0.1:1/',
            errorText: 'net::ERR_CONNECTION_REFUSED',
            navigationSeq: 0,
          });
          yield* Effect.tryPromise(() => wait(40));
          assert.deepEqual(statesA[statesA.length - 1]?.navError, {
            url: 'http://127.0.0.1:1/',
            errorText: 'net::ERR_CONNECTION_REFUSED',
          });

          target.callbacks.onEvent({
            kind: 'committed',
            url: 'http://localhost:3000/',
            navigationSeq: 0,
          });
          yield* Effect.tryPromise(() => wait(40));
          assert.equal(statesA[statesA.length - 1]?.navError, null);

          yield* vA.detach;
        }),
      ),
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('ScreencastController serializes start/stop races and drops byte-identical frames while acking Chromium', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const scope = yield* Effect.scope;
        const calls: string[] = [];
        const delivered: Uint8Array[] = [];
        const ackedIds: number[] = [];
        let screenshotCalls = 0;

        const controller = createScreencastController(
          scope,
          {
            startScreencast: () =>
              Effect.sleep(Duration.millis(20)).pipe(
                Effect.andThen(Effect.sync(() => calls.push('start'))),
              ),
            stopScreencast: () =>
              Effect.sleep(Duration.millis(20)).pipe(
                Effect.andThen(Effect.sync(() => calls.push('stop'))),
              ),
            ackScreencastFrame: (sid) =>
              Effect.sync(() => {
                ackedIds.push(sid);
              }),
            captureScreenshot: () =>
              Effect.sync(() => {
                screenshotCalls += 1;
                return new Uint8Array([0xff, 0xd8, 0xaa, 0xbb]);
              }),
          },
          (frame) => {
            delivered.push(frame.data);
          },
        );

        // 1. Concurrent start (with config change) and stop with 20 ms backend latency:
        // stop() must win and leave isActive === false.
        yield* controller.start({ maxWidth: 800, maxHeight: 600, quality: 70 });
        assert.equal(controller.isActive, true);

        const restartFiber = yield* controller
          .start({ maxWidth: 1000, maxHeight: 700, quality: 70 })
          .pipe(Effect.forkIn(scope));
        yield* Effect.sleep(Duration.millis(5));
        yield* controller.stop();
        yield* Fiber.join(restartFiber);
        assert.equal(controller.isActive, false);

        // 2. Byte-identical screencast frames are acked to Chromium but dropped without
        // broadcasting or re-scheduling stills.
        delivered.length = 0;
        ackedIds.length = 0;
        screenshotCalls = 0;
        yield* controller.start({ maxWidth: 800, maxHeight: 600, quality: 70 });
        yield* Effect.sleep(Duration.millis(30)); // initial crisp still
        const initialStillCount = screenshotCalls;
        assert.equal(initialStillCount, 1);

        const identical = new Uint8Array([0xff, 0xd8, 0x01, 0x02]);
        yield* controller.onScreencastFrame(identical, 101);
        yield* controller.onScreencastFrame(new Uint8Array([0xff, 0xd8, 0x01, 0x02]), 102);
        yield* controller.onScreencastFrame(new Uint8Array([0xff, 0xd8, 0x01, 0x02]), 103);
        yield* Effect.sleep(Duration.millis(120));
        assert.deepEqual(ackedIds, [101, 102, 103]);
        // Only the first screencast frame (plus initial still) was delivered; duplicates were dropped.
        assert.equal(delivered.filter((b) => b[2] === 0x01).length, 1);
        // Wait for the single settle still from frame 101, then confirm no loop occurs.
        yield* Effect.sleep(Duration.millis(260));
        const afterSettle = screenshotCalls;
        yield* controller.onScreencastFrame(new Uint8Array([0xff, 0xd8, 0x01, 0x02]), 104);
        yield* Effect.sleep(Duration.millis(260));
        assert.equal(
          screenshotCalls,
          afterSettle,
          'duplicate frame after still must not schedule another still',
        );
        assert.ok(
          controller.lastFrame !== null,
          'cached lastFrame is available for joining viewers',
        );

        yield* controller.stop();
      }),
    ),
  );
});

/** Runs `run` with a service over the fake driver and one live page. */
async function withLivePage(
  run: (world: {
    readonly service: BrowserService['Service'];
    readonly events: InternalEvents['Service'];
    readonly targetId: `durable:${number}`;
    readonly worktreeId: number;
    readonly targets: RecordedFakeTarget[];
  }) => Effect.Effect<void, unknown>,
): Promise<void> {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-browser-presets-'));
  const fake = makeStreamingFakeDriver();
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const services = yield* Layer.build(makeTestLayer(dataRoot, fake.driver));
          const seeded = yield* Effect.tryPromise(() =>
            seedSession((effect) => Effect.runPromise(Effect.provide(effect, services)), dataRoot),
          );
          yield* run({
            service: yield* Effect.provide(BrowserService, services),
            events: yield* Effect.provide(InternalEvents, services),
            targetId: seeded.targetId as `durable:${number}`,
            worktreeId: seeded.worktreeId,
            targets: fake.targets,
          });
        }),
      ),
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
}

const device = (
  presetId: BrowserViewportState['presetId'],
  size: { readonly width?: number; readonly height?: number } = {},
  orientation: BrowserViewportState['orientation'] = 'portrait',
) => ({ presetId, orientation, width: size.width ?? null, height: size.height ?? null });

test('presetViewport uses upright sizes, rotates them, and names the orientation of the final size', () => {
  const pane = { width: 900, height: 600 };
  const size = (...input: Parameters<typeof device>) => {
    const viewport = presetViewport(device(...input), pane);
    return [viewport.width, viewport.height, viewport.orientation, viewport.mobile];
  };
  assert.deepEqual(size('mobile_standard'), [390, 844, 'portrait', true]);
  assert.deepEqual(size('mobile_compact'), [375, 667, 'portrait', true]);
  assert.deepEqual(size('tablet_standard'), [768, 1024, 'portrait', true]);
  assert.deepEqual(size('tablet_large'), [834, 1194, 'portrait', true]);
  assert.deepEqual(size('mobile_standard', {}, 'landscape'), [844, 390, 'landscape', true]);
  // Dragged wider than tall while the request still says portrait.
  assert.deepEqual(size('mobile_standard', { width: 700, height: 500 }), [
    700,
    500,
    'landscape',
    true,
  ]);
  // A square keeps the orientation it was asked for.
  assert.deepEqual(size('mobile_standard', { width: 500, height: 500 }, 'landscape'), [
    500,
    500,
    'landscape',
    true,
  ]);
  assert.deepEqual(size('responsive', { width: 10, height: 10 }, 'landscape'), [
    900,
    600,
    'portrait',
    false,
  ]);
});

test('a preset applies for every viewer, ignores their caps, and returns to the last active pane size', async () => {
  await withLivePage(({ service, targetId, targets }) =>
    Effect.gen(function* () {
      const seen: BrowserViewportState[] = [];
      const pane = yield* service.attachViewer(targetId, {
        id: 'pane',
        onState: (state) => seen.push(state.viewport),
      });
      const small = yield* service.attachViewer(targetId, { id: 'small' });
      const target = targets[0]!;
      yield* pane.handleInput({ type: 'resize', width: 1000, height: 700 });
      yield* Effect.sleep(Duration.millis(160));

      const applied = yield* service.setDevicePreset(targetId, device('mobile_standard'));
      assert.deepEqual([applied.width, applied.height], [390, 844]);
      assert.deepEqual(target.viewport, applied);
      assert.deepEqual(seen.at(-1), applied);

      // A viewer drawing the device small may not lower its resolution.
      yield* pane.setFrameCap(200, 200);
      yield* small.setFrameCap(100, 100);
      assert.equal(target.screencastStarts.at(-1)!.maxWidth, 780);
      assert.equal(target.screencastStarts.at(-1)!.maxHeight, 1688);

      // Pane resizes are remembered, not applied, while the device is on.
      yield* pane.handleInput({ type: 'resize', width: 820, height: 610 });
      yield* Effect.sleep(Duration.millis(160));
      assert.deepEqual(target.viewport, applied);

      const back = yield* service.setDevicePreset(targetId, device('responsive'));
      assert.deepEqual([back.width, back.height, back.mobile], [820, 610, false]);
      assert.equal(target.screencastStarts.at(-1)!.maxWidth, 200, 'caps count again');

      yield* pane.handleInput({ type: 'resize', width: 700, height: 500 });
      yield* Effect.sleep(Duration.millis(160));
      assert.equal(target.viewport.width, 700, 'the pane drives the size again');
    }),
  );
});

test('a pane resize and a preset never overwrite each other out of order', async () => {
  await withLivePage(({ service, targetId, targets }) =>
    Effect.gen(function* () {
      const pane = yield* service.attachViewer(targetId, { id: 'pane' });
      const target = targets[0]!;

      // A pending resize is dropped by the preset that follows it.
      yield* pane.handleInput({ type: 'resize', width: 1000, height: 700 });
      yield* service.setDevicePreset(targetId, device('mobile_compact'));
      yield* Effect.sleep(Duration.millis(200));
      assert.deepEqual(
        target.viewports.map((viewport) => viewport.width),
        [375],
      );

      // A resize already on its way to a busy page finishes first; the preset wins after it.
      yield* service.setDevicePreset(targetId, device('responsive'));
      let open = () => {};
      target.viewportGate = new Promise((resolve) => {
        open = resolve;
      });
      yield* pane.handleInput({ type: 'resize', width: 640, height: 480 });
      yield* Effect.sleep(Duration.millis(160));
      const preset = yield* service
        .setDevicePreset(targetId, device('tablet_standard'))
        .pipe(Effect.forkChild);
      yield* Effect.sleep(Duration.millis(30));
      assert.equal(target.viewports.at(-1)!.width, 640, 'the preset waits its turn');
      target.viewportGate = null;
      open();
      const applied = yield* Fiber.join(preset);
      assert.equal(applied.width, 768);
      assert.deepEqual(target.viewport, applied);

      // The other direction: turning the device off is final for everything sent before it.
      const [, off] = yield* Effect.all(
        [
          service.setDevicePreset(targetId, device('tablet_standard', { width: 500, height: 900 })),
          service.setDevicePreset(targetId, device('responsive')),
        ],
        { concurrency: 'unbounded' },
      );
      assert.equal(off.presetId, 'responsive');
      assert.equal(target.viewport.presetId, 'responsive');
    }),
  );
});

test('a preset needs a live page', async () => {
  await withLivePage(({ service, targetId, targets }) =>
    Effect.gen(function* () {
      const closed = yield* service
        .setDevicePreset(targetId, device('mobile_standard'))
        .pipe(Effect.flip);
      assert.equal(closed._tag, 'BrowserRejected');
      assert.equal(closed.reason, 'target_not_found');
      assert.equal(targets.length, 0, 'asking for a preset never opens a page');
    }),
  );
});

test('DevTools attaches to the live window only, holds it thawed, and reports pauses until the last one leaves', async () => {
  await withLivePage(({ service, events, targetId, worktreeId, targets }) =>
    Effect.gen(function* () {
      const paused: boolean[] = [];
      const viewer = yield* service.attachViewer(targetId, {
        id: 'pane',
        onState: (state) => paused.push(state.debuggerPaused),
      });
      const target = targets[0]!;
      const id = target.cdpTargetId;
      assert.equal(yield* service.resolveDevToolsTarget(id), true);
      assert.equal(yield* service.resolveDevToolsTarget('cdp-of-a-sidebar-preview'), false);
      assert.equal(yield* service.onDevToolsAttach('cdp-of-a-sidebar-preview'), false);

      // A pause nobody is there to resume is not shown.
      target.callbacks.onEvent({ kind: 'debugger', paused: true });
      yield* Effect.sleep(Duration.millis(20));
      assert.equal(paused.includes(true), false);

      assert.equal(yield* service.onDevToolsAttach(id), true);
      assert.equal(yield* service.onDevToolsAttach(id), true);
      assert.deepEqual(target.debuggerWatch, [true], 'one watch however many clients');
      target.callbacks.onEvent({ kind: 'debugger', paused: true });
      yield* Effect.sleep(Duration.millis(20));
      assert.equal(paused.at(-1), true);

      yield* events.publish({
        type: 'worktree_activation_change',
        previousWorktreeId: worktreeId,
        nextWorktreeId: worktreeId + 999,
        cause: 'active_context_changed',
      });
      yield* viewer.setPaused(true);
      yield* Effect.sleep(Duration.millis(40));
      yield* service.onDevToolsDetach(id);
      assert.equal(target.freezeCount, 0, 'the second client still holds the page');
      assert.equal(paused.at(-1), true);

      yield* service.onDevToolsDetach(id);
      assert.deepEqual(target.debuggerWatch, [true, false]);
      assert.equal(paused.at(-1), false);
      assert.equal(target.freezeCount, 1);

      yield* service.onDevToolsAttach(id);
      assert.equal(target.thawCount, 1, 'attaching thaws a frozen page');
    }),
  );
});

test('restarting the page forgets the DevTools clients of the closed window', async () => {
  await withLivePage(({ service, events, targetId, worktreeId, targets }) =>
    Effect.gen(function* () {
      const viewer = yield* service.attachViewer(targetId, { id: 'pane' });
      const first = targets[0]!;
      yield* service.onDevToolsAttach(first.cdpTargetId);
      yield* service.restartTarget(targetId);
      const second = targets[1]!;
      assert.equal(yield* service.resolveDevToolsTarget(first.cdpTargetId), false);
      assert.equal(yield* service.resolveDevToolsTarget(second.cdpTargetId), true);

      // The old socket's late detach must not count against a client of the new window.
      yield* service.onDevToolsAttach(second.cdpTargetId);
      yield* service.onDevToolsDetach(first.cdpTargetId);
      yield* events.publish({
        type: 'worktree_activation_change',
        previousWorktreeId: worktreeId,
        nextWorktreeId: worktreeId + 999,
        cause: 'active_context_changed',
      });
      yield* viewer.detach;
      yield* Effect.sleep(Duration.millis(40));
      assert.equal(second.freezeCount, 0);
      yield* service.onDevToolsDetach(second.cdpTargetId);
      assert.equal(second.freezeCount, 1, 'nothing counted twice keeps it awake');
    }),
  );
});

test('pausing or detaching the active viewer restores responsive viewport and cancels superseded resizes', async () => {
  await withLivePage(({ service, targetId, targets }) =>
    Effect.gen(function* () {
      const large = yield* service.attachViewer(targetId, { id: 'large' });
      yield* large.handleInput({ type: 'resize', width: 1000, height: 700 });
      yield* Effect.sleep(Duration.millis(160));

      const small = yield* service.attachViewer(targetId, { id: 'small' });
      yield* small.handleInput({ type: 'resize', width: 450, height: 475 });
      yield* Effect.sleep(Duration.millis(160));

      const target = targets[0]!;
      assert.deepEqual(
        { width: target.viewports.at(-1)?.width, height: target.viewports.at(-1)?.height },
        { width: 450, height: 475 },
      );

      // Pausing the smaller active viewer hands the responsive viewport back to the larger viewer.
      yield* small.setPaused(true);
      yield* Effect.sleep(Duration.millis(160));
      assert.deepEqual(
        { width: target.viewports.at(-1)?.width, height: target.viewports.at(-1)?.height },
        { width: 1000, height: 700 },
      );

      // Detaching a viewer before its 100 ms debounce fires cancels its pending resize.
      yield* small.setPaused(false);
      yield* small.handleInput({ type: 'resize', width: 420, height: 460 });
      yield* Effect.sleep(Duration.millis(20));
      yield* small.detach;
      yield* Effect.sleep(Duration.millis(200));
      assert.deepEqual(
        { width: target.viewports.at(-1)?.width, height: target.viewports.at(-1)?.height },
        { width: 1000, height: 700 },
      );

      // Detaching a viewer after its resize has applied also restores the remaining viewer's size.
      const small2 = yield* service.attachViewer(targetId, { id: 'small-2' });
      yield* small2.handleInput({ type: 'resize', width: 480, height: 500 });
      yield* Effect.sleep(Duration.millis(160));
      assert.deepEqual(
        { width: target.viewports.at(-1)?.width, height: target.viewports.at(-1)?.height },
        { width: 480, height: 500 },
      );

      yield* small2.detach;
      yield* Effect.sleep(Duration.millis(160));
      assert.deepEqual(
        { width: target.viewports.at(-1)?.width, height: target.viewports.at(-1)?.height },
        { width: 1000, height: 700 },
      );

      // Detaching or pausing while the departed viewer's `setViewport` is already in flight
      // still restores both the page and published state to the remaining viewer's size.
      const published: BrowserViewportState[] = [];
      const watcher = yield* service.attachViewer(targetId, {
        id: 'watcher',
        onState: (state) => published.push(state.viewport),
      });
      yield* watcher.setPaused(true);

      for (const action of ['detach', 'pause'] as const) {
        const transient = yield* service.attachViewer(targetId, { id: `in-flight-${action}` });
        let releaseGate = () => {};
        target.viewportGate = new Promise((resolve) => {
          releaseGate = resolve;
        });
        yield* transient.handleInput({ type: 'resize', width: 450, height: 475 });
        yield* Effect.sleep(Duration.millis(160));
        assert.equal(
          target.viewports.at(-1)?.width,
          450,
          `${action}: small resize entered setViewport`,
        );

        if (action === 'detach') {
          yield* transient.detach;
        } else {
          yield* transient.setPaused(true);
        }
        yield* Effect.sleep(Duration.millis(160));
        target.viewportGate = null;
        releaseGate();
        yield* Effect.sleep(Duration.millis(160));

        assert.deepEqual(
          { width: target.viewport.width, height: target.viewport.height },
          { width: 1000, height: 700 },
          `${action}: page viewport returned to remaining viewer`,
        );
        assert.deepEqual(
          { width: published.at(-1)?.width, height: published.at(-1)?.height },
          { width: 1000, height: 700 },
          `${action}: published state returned to remaining viewer`,
        );
        if (action === 'pause') yield* transient.detach;
      }

      yield* watcher.detach;
      yield* large.detach;
    }),
  );
});
