import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import websocket from '@fastify/websocket';
import { Deferred, Duration, Effect, Fiber, Layer, Stream } from 'effect';
import { TestClock } from 'effect/testing';

import {
  apiBasePath,
  BROWSER_CDP_CLOSE_CODES,
  type BrowserControlState,
  type BrowserStreamAgentCursorMessage,
  type BrowserViewportState,
} from '@isagi/shared/contracts';

import { FluidcastSessions } from '../../controllers/fluidcast/index.js';
import { ControllerRegistry } from '../../controllers/registry/index.js';
import { EditorContextService } from '../../editor/index.js';
import { AgentSessionService } from '../../environment/agent-sessions/service.js';
import { EnvironmentDeletionParticipant } from '../../environment/deletion-participant.js';
import { SessionLifecycle } from '../../environment/sessions/lifecycle.js';
import { SurfaceRepository } from '../../environment/surfaces/repository.js';
import { SurfaceService } from '../../environment/surfaces/service.js';
import { TerminalSessionService } from '../../environment/terminal-sessions/service.js';
import { AgentObservations } from '../../harnesses/index.js';
import { InternalEvents } from '../../platform/events/index.js';
import { withListeningServer } from '../../platform/http/testing.js';
import { EntityLock } from '../../platform/locks/index.js';
import { DataDirectory, RuntimeDatabase } from '../../platform/persistence/index.js';
import { makeTestDataDirectory } from '../../platform/persistence/testing.js';
import { ProjectRepository } from '../../projects/index.js';
import { PtyService } from '../../pty-processes/index.js';
import { registerBrowserRoutes } from '../api.js';
import {
  BrowserCdpUnauthorized,
  BrowserControlHeldByAgent,
  BrowserControlHeldByHuman,
  BrowserLaunchFailed,
  BrowserRejected,
} from '../errors.js';
import type { HeldPopupInfo, RawCdpSession } from '../host/popup-gate.js';
import { AGENT_LEASE_MS, HUMAN_IDLE_TIMEOUT_MS } from '../session/control.js';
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

interface RecordedControlTarget {
  readonly cdpTargetId: string;
  viewport: BrowserViewportState;
  readonly viewports: BrowserViewportState[];
  readonly mirroredParams: Array<Record<string, unknown> | null>;
  readonly restoredStates: Array<{
    readonly viewport: BrowserViewportState;
    readonly focused: boolean;
  }>;
  readonly mouseEvents: number[];
  readonly keyEvents: string[];
  readonly navigatedUrls: string[];
  closed: boolean;
  callbacks: BrowserTargetCallbacks;
}

function makeControlFakeDriver(
  options: {
    readonly onEnsureReady?: () => Effect.Effect<void, BrowserLaunchFailed>;
    readonly onCreateTarget?: () => Effect.Effect<void, BrowserLaunchFailed>;
    readonly onStartScreencast?: () => Effect.Effect<void>;
    readonly onThaw?: () => Effect.Effect<void>;
    readonly onAdoptTarget?: (
      cdpTargetId: string,
      callbacks: BrowserTargetCallbacks,
    ) => Effect.Effect<void, BrowserLaunchFailed>;
  } = {},
) {
  let seq = 0;
  const targets: RecordedControlTarget[] = [];
  const crashListeners = new Set<() => void>();
  const popupListeners = new Set<(popup: HeldPopupInfo) => void>();

  const buildLive = (cdpTargetId: string, callbacks: BrowserTargetCallbacks): LiveBrowserTarget => {
    const rec: RecordedControlTarget = {
      cdpTargetId,
      viewport: DEFAULT_BROWSER_VIEWPORT,
      viewports: [],
      mirroredParams: [],
      restoredStates: [],
      mouseEvents: [],
      keyEvents: [],
      navigatedUrls: [],
      closed: false,
      callbacks,
    };
    targets.push(rec);
    return {
      cdpTargetId,
      mainFrameId: cdpTargetId,
      frameIds: new Set([cdpTargetId]),
      isInitiallyLoaded: true,
      get viewport() {
        return rec.viewport;
      },
      beginNavigation: () => {},
      syncNavigationSeq: () => {},
      navigate: (url) =>
        Effect.sync(() => {
          rec.navigatedUrls.push(url);
        }),
      goBack: () => Effect.succeed(true),
      goForward: () => Effect.succeed(true),
      reload: () => Effect.succeed(true),
      startScreencast: () =>
        options.onStartScreencast ? options.onStartScreencast() : Effect.void,
      stopScreencast: () => Effect.void,
      ackScreencastFrame: () => Effect.void,
      captureScreenshot: () => Effect.succeed(null),
      setViewport: (vp) =>
        Effect.sync(() => {
          rec.viewport = vp;
          rec.viewports.push(vp);
        }),
      mirrorAgentDeviceMetrics: (raw) =>
        Effect.sync(() => {
          rec.mirroredParams.push(raw);
        }),
      restoreDeviceState: (viewport, opts) =>
        Effect.sync(() => {
          rec.viewport = viewport;
          rec.restoredStates.push({ viewport, focused: opts.focused });
        }),
      reloadForDevice: () => Effect.void,
      setDebuggerWatch: () => Effect.void,
      freeze: () => Effect.void,
      thaw: () => (options.onThaw ? options.onThaw() : Effect.void),
      dispatchMouse: (m) =>
        Effect.sync(() => {
          rec.mouseEvents.push(m.x);
        }),
      dispatchWheel: () => Effect.void,
      dispatchKey: (k) =>
        Effect.sync(() => {
          rec.keyEvents.push(k.key);
        }),
      insertText: () => Effect.void,
      replyDialog: () => Effect.succeed(true),
      replySelect: () => Effect.succeed(true),
      uploadFiles: () => Effect.succeed({ acceptedCount: 1 }),
      cancelFileChooser: () => Effect.succeed(true),
      close: () =>
        Effect.sync(() => {
          rec.closed = true;
        }),
    };
  };

  const driver: BrowserTargetDriverShape = {
    ensureReady: options.onEnsureReady ? options.onEnsureReady() : Effect.void,
    wsEndpoint: Effect.succeed('ws://127.0.0.1:9222/devtools/browser/test'),
    createTarget: (callbacks) =>
      Effect.gen(function* () {
        if (options.onCreateTarget) yield* options.onCreateTarget();
        return buildLive(`cdp-ctrl-${++seq}`, callbacks);
      }),
    adoptTarget: (cdpTargetId, callbacks) =>
      Effect.gen(function* () {
        if (options.onAdoptTarget) yield* options.onAdoptTarget(cdpTargetId, callbacks);
        return buildLive(cdpTargetId, callbacks);
      }),
    sendHeldPopupOverrides: stubHeldPopupOverrides,
    onCrash: (l) => {
      crashListeners.add(l);
      return () => {
        crashListeners.delete(l);
      };
    },
    onPopupAttached: (l) => {
      popupListeners.add(l);
      return () => {
        popupListeners.delete(l);
      };
    },
    onTargetDestroyed: () => () => {},
    onDownloadEvent: () => () => {},
  };

  return {
    driver,
    targets,
    triggerCrash: () => {
      for (const l of [...crashListeners]) l();
    },
    emitPopup: (popup: HeldPopupInfo) => {
      for (const l of [...popupListeners]) l(popup);
    },
  };
}

function makeControlSurfaceLayer(dataRoot: string, driver: BrowserTargetDriverShape) {
  const dataDir = Layer.succeed(DataDirectory, makeTestDataDirectory(dataRoot));
  const database = RuntimeDatabase.layer.pipe(Layer.provide(dataDir));
  const projects = ProjectRepository.layer.pipe(Layer.provide(database));
  const events = InternalEvents.layer;
  const locks = EntityLock.layer;
  const browserRepo = BrowserRepository.layer.pipe(Layer.provide(database));
  const browserService = BrowserService.layerNoDeps.pipe(
    Layer.provide(browserRepo),
    Layer.provide(Layer.succeed(BrowserTargetDriver, driver)),
    Layer.provide(stubBrowserDownloadsStoreLayer),
    Layer.provide(events),
  );
  const surfaceRepo = SurfaceRepository.layerNoDeps.pipe(
    Layer.provide(database),
    Layer.provide(
      Layer.succeed(AgentObservations, {
        view: Effect.succeed({ bySessionId: new Map() }),
      } as never),
    ),
  );
  const surfaceService = SurfaceService.layerNoDeps.pipe(
    Layer.provide(surfaceRepo),
    Layer.provide(browserService),
    Layer.provide(events),
    Layer.provide(locks),
    Layer.provide(EnvironmentDeletionParticipant.none),
    Layer.provide(
      Layer.succeed(AgentSessionService, { releaseControllers: () => Effect.void } as never),
    ),
    Layer.provide(Layer.succeed(TerminalSessionService, {} as TerminalSessionService['Service'])),
    Layer.provide(Layer.succeed(EditorContextService, {} as EditorContextService['Service'])),
    Layer.provide(Layer.succeed(SessionLifecycle, {} as SessionLifecycle['Service'])),
    Layer.provide(
      Layer.succeed(PtyService, {
        terminateMany: () => Effect.void,
      } as unknown as PtyService['Service']),
    ),
    Layer.provide(Layer.succeed(ControllerRegistry, {} as ControllerRegistry['Service'])),
    Layer.provide(Layer.succeed(FluidcastSessions, {} as FluidcastSessions['Service'])),
  );

  return Layer.mergeAll(
    dataDir,
    database,
    projects,
    events,
    browserRepo,
    browserService,
    surfaceRepo,
    surfaceService,
  );
}

const seedWorktree = (dataRoot: string) => {
  const repoPath = join(dataRoot, 'repo');
  return Effect.gen(function* () {
    const projects = yield* ProjectRepository;
    const project = yield* projects.createProject({
      name: 'ctrl-test',
      rootPath: repoPath,
      kind: 'folder',
    });
    yield* projects.reconcileProjectWorktrees({
      projectId: project.id,
      discovered: [{ path: repoPath, branch: null, head: null }],
    });
    const list = yield* projects.listWorktrees;
    const worktree = list.find(
      (candidate) => candidate.projectId === project.id && candidate.path === repoPath,
    );
    if (!worktree) throw new Error(`Failed to seed worktree for ${repoPath}`);
    return { project, worktree };
  });
};

test('30m human idle timer expires via TestClock; raw mouse move and resize do not reset it', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-browser-ctrl-idle-'));
  const fake = makeControlFakeDriver();
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { worktree } = yield* seedWorktree(dataRoot);
        const surfaces = yield* SurfaceService;
        const browsers = yield* BrowserService;

        const opened = yield* surfaces.openBrowser({
          worktreeId: worktree.id,
          placement: { kind: 'new_surface' },
          initialUrl: null,
        });
        const id = opened.browserSessionId;
        const initial = yield* browsers.controlStateForSession(id);
        assert.equal(initial.mode, 'human');
        assert.ok(initial.idleExpiresAt !== null);

        const att = yield* browsers.attachViewer(durableTargetId(id), { id: 'v1' });

        // Advance 20 minutes; send raw mouse move and resize -> must NOT extend idleExpiresAt.
        yield* TestClock.adjust(Duration.minutes(20));
        yield* att.handleInput({
          type: 'mouse',
          action: 'move',
          x: 100,
          y: 100,
          button: 'none',
          buttons: 0,
          clickCount: 0,
          modifiers: 0,
        });
        yield* att.handleInput({ type: 'resize', width: 900, height: 600 });
        const afterMove = yield* browsers.controlStateForSession(id);
        assert.equal(afterMove.idleExpiresAt, initial.idleExpiresAt);

        // Deliberate mouse down resets idleExpiresAt by +30m from current TestClock (t=20m -> t=50m).
        yield* att.handleInput({
          type: 'mouse',
          action: 'down',
          x: 100,
          y: 100,
          button: 'left',
          buttons: 1,
          clickCount: 1,
          modifiers: 0,
        });
        const afterClick = yield* browsers.controlStateForSession(id);
        assert.notEqual(afterClick.idleExpiresAt, initial.idleExpiresAt);

        // Advance 29 minutes (t=49m) -> still human.
        yield* TestClock.adjust(Duration.minutes(29));
        assert.equal((yield* browsers.controlStateForSession(id)).mode, 'human');

        // Advance 1 more minute (t=50m) -> expires to unclaimed.
        yield* TestClock.adjust(Duration.minutes(1));
        yield* Effect.yieldNow;
        assert.equal((yield* browsers.controlStateForSession(id)).mode, 'unclaimed');

        // A modifier alone, or a key coming up that went down elsewhere, reaches the page but claims nothing.
        const press = (action: 'down' | 'up', key: string, code: string) =>
          att.handleInput({
            type: 'key',
            action,
            key,
            code,
            windowsVirtualKeyCode: 0,
            modifiers: 0,
            autoRepeat: false,
          });
        const keysBefore = fake.targets[0]!.keyEvents.length;
        yield* press('down', 'Meta', 'MetaLeft');
        yield* press('up', 'Meta', 'MetaLeft');
        yield* press('up', 'Enter', 'Enter');
        assert.equal(fake.targets[0]!.keyEvents.length, keysBefore + 3);
        assert.equal((yield* browsers.controlStateForSession(id)).mode, 'unclaimed');
        yield* press('down', 'a', 'KeyA');
        assert.equal((yield* browsers.controlStateForSession(id)).mode, 'human');

        yield* att.detach;
      }).pipe(
        Effect.provide(
          makeControlSurfaceLayer(dataRoot, fake.driver).pipe(
            Layer.provideMerge(TestClock.layer()),
          ),
        ),
      ),
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('10m agent lease persists across disconnect, renews on activity, and evicts with 4408 on expiry', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-browser-ctrl-lease-'));
  const fake = makeControlFakeDriver();
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { worktree } = yield* seedWorktree(dataRoot);
        const surfaces = yield* SurfaceService;
        const browsers = yield* BrowserService;

        const opened = yield* surfaces.openBrowser({
          worktreeId: worktree.id,
          placement: { kind: 'new_surface' },
          initialUrl: null,
          initialControl: 'agent',
        });
        const id = opened.browserSessionId;
        const info = yield* surfaces.getBrowserInfo(id);
        assert.equal(info.control.mode, 'agent');
        assert.ok(info.control.leaseExpiresAt !== null);

        // Connect CDP lease #1, then disconnect within lease -> stays agent!
        const lease1 = yield* browsers.acquireAgentCdpLease(id, info.cdp.token);
        const attached1 = lease1.attachEvictor(() => {});
        assert.equal(attached1.attached, true);
        yield* lease1.beginDeparture();
        yield* lease1.releaseAfterUpstreamClose();
        assert.equal((yield* browsers.controlStateForSession(id)).mode, 'agent');

        // Connect CDP lease #2, advance 6m, renew -> extends lease to t=16m.
        const lease2 = yield* browsers.acquireAgentCdpLease(id, info.cdp.token);
        const evicted: Array<{ code: number; reason: string }> = [];
        const attached2 = lease2.attachEvictor((code, reason) => {
          evicted.push({ code, reason });
        });
        assert.equal(attached2.attached, true);

        yield* TestClock.adjust(Duration.minutes(6));
        lease2.renew();
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        // At t=11m (past original 10m), still agent because renew extended to t=16m.
        yield* TestClock.adjust(Duration.minutes(5));
        assert.equal((yield* browsers.controlStateForSession(id)).mode, 'agent');
        assert.equal(evicted.length, 0);

        // Advance 5m more (t=16m) -> lease expires, evicts socket with 4408!
        yield* TestClock.adjust(Duration.minutes(5));
        yield* Effect.yieldNow;
        assert.equal(evicted.length, 1);
        assert.equal(evicted[0]!.code, BROWSER_CDP_CLOSE_CODES.LEASE_EXPIRED);
        assert.equal(evicted[0]!.reason, 'BROWSER_CONTROL_LEASE_EXPIRED');

        // Cleanup owner finishes departure -> flips to unclaimed.
        yield* lease2.releaseAfterUpstreamClose();
        assert.equal((yield* browsers.controlStateForSession(id)).mode, 'unclaimed');
      }).pipe(
        Effect.provide(
          makeControlSurfaceLayer(dataRoot, fake.driver).pipe(
            Layer.provideMerge(TestClock.layer()),
          ),
        ),
      ),
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('browser_starting refuses Take/Release and startup failure returns to unclaimed with browserSessionId', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-browser-ctrl-start-'));
  const startGate = Effect.runSync(Deferred.make<void>());
  let shouldFail = false;
  const fake = makeControlFakeDriver({
    onCreateTarget: () =>
      Deferred.await(startGate).pipe(
        Effect.andThen(
          Effect.suspend(() =>
            shouldFail
              ? Effect.fail(
                  new BrowserLaunchFailed({
                    reason: 'launch_failed',
                    diagnostic: 'boom',
                    status: 503,
                  }),
                )
              : Effect.void,
          ),
        ),
      ),
  });
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { worktree } = yield* seedWorktree(dataRoot);
        const surfaces = yield* SurfaceService;
        const browsers = yield* BrowserService;

        // Launch agent pane that blocks in `starting`.
        shouldFail = true;
        const openFiber = yield* Effect.forkChild(
          surfaces
            .openBrowser({
              worktreeId: worktree.id,
              placement: { kind: 'new_surface' },
              initialUrl: null,
              initialControl: 'agent',
            })
            .pipe(Effect.result),
        );
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        const listed = yield* surfaces.listBrowsers(worktree.id);
        assert.equal(listed.browsers.length, 1);
        const id = listed.browsers[0]!.id;
        assert.equal(listed.browsers[0]!.control.mode, 'agent');
        assert.equal(listed.browsers[0]!.control.leaseExpiresAt, null);

        // Take and Release must fail with `browser_starting`.
        const takeRes = yield* browsers.takeControl(id).pipe(Effect.result);
        assert.equal(takeRes._tag, 'Failure');
        assert.ok(takeRes.failure instanceof BrowserRejected);
        assert.equal(takeRes.failure.reason, 'browser_starting');

        const relRes = yield* browsers.releaseControl(id, 'agent').pipe(Effect.result);
        assert.equal(relRes._tag, 'Failure');
        assert.ok(relRes.failure instanceof BrowserRejected);
        assert.equal(relRes.failure.reason, 'browser_starting');

        // Unblock and fail startup -> error carries browserSessionId and pane returns to unclaimed.
        yield* Deferred.succeed(startGate, undefined);
        const openResult = yield* Fiber.join(openFiber);
        assert.equal(openResult._tag, 'Failure');
        assert.ok(openResult.failure instanceof BrowserLaunchFailed);
        assert.equal(openResult.failure.browserSessionId, id);
        assert.equal((yield* browsers.controlStateForSession(id)).mode, 'unclaimed');
      }).pipe(
        Effect.provide(
          makeControlSurfaceLayer(dataRoot, fake.driver).pipe(
            Layer.provideMerge(TestClock.layer()),
          ),
        ),
      ),
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('pending control request: Allow, Keep control, duplicate refusal, disconnect withdrawal, timeout, and viewer leave', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-browser-ctrl-req-'));
  const fake = makeControlFakeDriver();
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { worktree } = yield* seedWorktree(dataRoot);
        const surfaces = yield* SurfaceService;
        const browsers = yield* BrowserService;

        const opened = yield* surfaces.openBrowser({
          worktreeId: worktree.id,
          placement: { kind: 'new_surface' },
          initialUrl: null,
        });
        const id = opened.browserSessionId;
        const v1 = yield* browsers.attachViewer(durableTargetId(id), { id: 'v1' });
        const v2 = yield* browsers.attachViewer(durableTargetId(id), { id: 'v2', paused: true });

        // 1. Disconnect withdraws pending request.
        const stream1 = yield* browsers.requestControl(id, 60);
        const fiber1 = yield* Effect.forkChild(Stream.runCollect(stream1));
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        assert.ok((yield* browsers.controlStateForSession(id)).pendingRequest !== null);

        // Duplicate request fails pre-stream with `control_request_pending`.
        const dup = yield* browsers.requestControl(id, 60).pipe(Effect.result);
        assert.equal(dup._tag, 'Failure');
        assert.ok(dup.failure instanceof BrowserRejected);
        assert.equal(dup.failure.reason, 'control_request_pending');

        yield* Fiber.interrupt(fiber1);
        yield* Effect.yieldNow;
        assert.equal((yield* browsers.controlStateForSession(id)).pendingRequest, null);
        assert.equal((yield* browsers.controlStateForSession(id)).mode, 'human');

        // 2. Keep control (deny) resets 30m timer and settles 'denied'.
        const stream2 = yield* browsers.requestControl(id, 60);
        const fiber2 = yield* Effect.forkChild(Stream.runCollect(stream2));
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        const req2Id = (yield* browsers.controlStateForSession(id)).pendingRequest!.requestId;
        const denyRes = yield* browsers.respondControlRequest(id, req2Id, 'deny');
        assert.equal(denyRes.applied, true);
        const events2 = [...(yield* Fiber.join(fiber2))];
        assert.equal(events2.length, 2);
        assert.equal(events2[0]!.type, 'pending');
        assert.equal(events2[1]!.type, 'denied');

        // 3. Timeout settles 'timeout' while keeping human.
        const stream3 = yield* browsers.requestControl(id, 10);
        const fiber3 = yield* Effect.forkChild(Stream.runCollect(stream3));
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* TestClock.adjust(Duration.seconds(10));
        const events3 = [...(yield* Fiber.join(fiber3))];
        assert.equal(events3[1]!.type, 'timeout');
        assert.equal((yield* browsers.controlStateForSession(id)).mode, 'human');

        // 4. Viewer leave with another viewer still attached (even paused) keeps human.
        yield* v1.handleInput({ type: 'leave' });
        assert.equal((yield* browsers.controlStateForSession(id)).mode, 'human');
        yield* v2.detach;
        // Detaching without leave still keeps human.
        assert.equal((yield* browsers.controlStateForSession(id)).mode, 'human');

        // 5. Viewer leave as sole viewer auto-grants a pending request!
        const stream4 = yield* browsers.requestControl(id, 60);
        const fiber4 = yield* Effect.forkChild(Stream.runCollect(stream4));
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* v1.handleInput({ type: 'leave' });
        const events4 = [...(yield* Fiber.join(fiber4))];
        assert.equal(events4[1]!.type, 'granted');
        assert.equal((yield* browsers.controlStateForSession(id)).mode, 'agent');

        yield* v1.detach;
      }).pipe(
        Effect.provide(
          makeControlSurfaceLayer(dataRoot, fake.driver).pipe(
            Layer.provideMerge(TestClock.layer()),
          ),
        ),
      ),
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('agent mode gates human inputs, RPCs, resizes, DevTools claim, and openBrowserForUrl; departure restores device state', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-browser-ctrl-gate-'));
  const fake = makeControlFakeDriver();
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { worktree } = yield* seedWorktree(dataRoot);
        const surfaces = yield* SurfaceService;
        const browsers = yield* BrowserService;

        const opened = yield* surfaces.openBrowser({
          worktreeId: worktree.id,
          placement: { kind: 'new_surface' },
          initialUrl: 'http://localhost:3000/app',
          initialControl: 'agent',
        });
        const id = opened.browserSessionId;
        const targetId = durableTargetId(id);

        const cursors: BrowserStreamAgentCursorMessage[] = [];
        const states: Array<{ state: BrowserLiveState; control: BrowserControlState | null }> = [];
        const v1 = yield* browsers.attachViewer(targetId, {
          id: 'v1',
          onState: (state, control) => states.push({ state, control: control ?? null }),
          onAgentCursor: (cursor) => cursors.push(cursor),
        });

        // Human inputs are dropped during agent control.
        yield* v1.handleInput({
          type: 'mouse',
          action: 'down',
          x: 50,
          y: 50,
          button: 'left',
          buttons: 1,
          clickCount: 1,
          modifiers: 0,
        });
        yield* v1.handleInput({
          type: 'key',
          action: 'down',
          key: 'a',
          code: 'KeyA',
          windowsVirtualKeyCode: 65,
          modifiers: 0,
          autoRepeat: false,
        });
        assert.equal(fake.targets[0]!.mouseEvents.length, 0);
        assert.equal(fake.targets[0]!.keyEvents.length, 0);

        // Resize records viewer size only without calling target.setViewport while agent controls.
        yield* v1.handleInput({ type: 'resize', width: 960, height: 640 });
        yield* TestClock.adjust(Duration.millis(200));
        assert.equal(fake.targets[0]!.viewports.length, 0);

        // RPCs fail with BrowserControlHeldByAgent.
        const navRes = yield* browsers
          .navigate(targetId, 'http://localhost:3000/other')
          .pipe(Effect.result);
        assert.equal(navRes._tag, 'Failure');
        assert.ok(navRes.failure instanceof BrowserControlHeldByAgent);

        // Role-safe releaseControl refuses actor: 'human' while agent holds control.
        const wrongRel = yield* browsers.releaseControl(id, 'human').pipe(Effect.result);
        assert.equal(wrongRel._tag, 'Failure');
        assert.ok(wrongRel.failure instanceof BrowserControlHeldByAgent);

        // DevTools attach does NOT claim human while agent controls.
        assert.equal(yield* browsers.onDevToolsAttach(fake.targets[0]!.cdpTargetId), true);
        assert.equal((yield* browsers.controlStateForSession(id)).mode, 'agent');

        // openBrowserForUrl: focus-only match works on agent pane; different path skips navigate & opens new pane.
        const focused = yield* surfaces.openBrowserForUrl({
          worktreeId: worktree.id,
          url: 'http://localhost:3000/app',
          preferredPaneId: null,
        });
        assert.equal(focused.reused, true);
        assert.equal(focused.browserSessionId, id);

        const newPane = yield* surfaces.openBrowserForUrl({
          worktreeId: worktree.id,
          url: 'http://localhost:3000/other',
          preferredPaneId: null,
        });
        assert.equal(newPane.reused, false);
        assert.notEqual(newPane.browserSessionId, id);

        // Token-first verification rejects wrong token with BrowserCdpUnauthorized.
        const badTok = yield* browsers.acquireAgentCdpLease(id, '0'.repeat(64)).pipe(Effect.result);
        assert.equal(badTok._tag, 'Failure');
        assert.ok(badTok.failure instanceof BrowserCdpUnauthorized);

        // Acquire real CDP lease, mirror unclamped viewport, report cursor, then Take control!
        const info = yield* surfaces.getBrowserInfo(id);
        const lease = yield* browsers.acquireAgentCdpLease(id, info.cdp.token);
        const evictions: Array<{ code: number; reason: string }> = [];
        assert.equal(
          lease.attachEvictor((code, reason) => evictions.push({ code, reason })).attached,
          true,
        );
        yield* lease.mirrorAgentViewport({
          width: 1280,
          height: 5000,
          deviceScaleFactor: 1,
          mobile: false,
        });
        assert.equal(fake.targets[0]!.mirroredParams.length, 1);
        assert.equal(states.at(-1)!.state.viewport.height, 5000);

        lease.reportCursor({ x: 42, y: 84, action: 'down', button: 'left' });
        assert.equal(cursors.at(-1)!.visible, true);
        assert.equal(cursors.at(-1)!.clickSeq, 1);

        // Take control evicts with 4001 and clears cursor.
        const taken = yield* browsers.takeControl(id);
        assert.equal(taken.control.mode, 'human');
        assert.equal(evictions.length, 1);
        assert.equal(evictions[0]!.code, BROWSER_CDP_CLOSE_CODES.CONTROL_REVOKED);
        assert.equal(cursors.at(-1)!.visible, false);

        // Departure cleanup unconditionally restores Isagi's viewport (applying cached 960x640).
        yield* lease.releaseAfterUpstreamClose();
        assert.equal(fake.targets[0]!.restoredStates.length, 1);
        assert.equal(fake.targets[0]!.restoredStates[0]!.viewport.width, 960);
        assert.equal(fake.targets[0]!.restoredStates[0]!.viewport.height, 640);

        // Agent release while human holds control fails with BrowserControlHeldByHuman.
        const wrongAgentRel = yield* browsers.releaseControl(id, 'agent').pipe(Effect.result);
        assert.equal(wrongAgentRel._tag, 'Failure');
        assert.ok(wrongAgentRel.failure instanceof BrowserControlHeldByHuman);

        // closeBrowser succeeds even while human holds control, and revokes token.
        const closed = yield* surfaces.closeBrowser(id);
        assert.equal(closed.closed, true);
        assert.equal(closed.deletedSurface, true);
        const afterClose = yield* surfaces.getBrowserInfo(id).pipe(Effect.result);
        assert.equal(afterClose._tag, 'Failure');

        yield* v1.detach;
      }).pipe(
        Effect.provide(
          makeControlSurfaceLayer(dataRoot, fake.driver).pipe(
            Layer.provideMerge(TestClock.layer()),
          ),
        ),
      ),
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('unified ensureDurableTargetBooted deduplicates concurrent boots and attachEvictor reports pre-attach evictions', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-browser-ctrl-race-'));
  const fake = makeControlFakeDriver();
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { worktree } = yield* seedWorktree(dataRoot);
        const surfaces = yield* SurfaceService;
        const browsers = yield* BrowserService;

        const opened = yield* surfaces.openBrowser({
          worktreeId: worktree.id,
          placement: { kind: 'new_surface' },
          initialUrl: null,
        });
        const id = opened.browserSessionId;

        // Concurrent attachViewer + ensureLiveTarget creates only 1 Chromium target.
        const [att] = yield* Effect.all(
          [
            browsers.attachViewer(durableTargetId(id), { id: 'v-race' }),
            browsers.ensureLiveTarget(id),
          ],
          { concurrency: 'unbounded' },
        );
        assert.equal(fake.targets.length, 1);

        // Release human so agent can admit, then takeControl BEFORE attachEvictor.
        yield* browsers.releaseControl(id, 'human');
        const info = yield* surfaces.getBrowserInfo(id);
        const lease = yield* browsers.acquireAgentCdpLease(id, info.cdp.token);
        yield* browsers.takeControl(id);

        const attachRes = lease.attachEvictor(() => {});
        assert.equal(attachRes.attached, false);
        assert.equal(attachRes.closeCode, BROWSER_CDP_CLOSE_CODES.CONTROL_REVOKED);
        assert.equal(attachRes.closeReason, 'BROWSER_CONTROL_HELD_BY_HUMAN');

        // Verify listBrowsers never leaks CDP tokens.
        const list = yield* surfaces.listBrowsers(worktree.id);
        assert.equal(JSON.stringify(list).includes(info.cdp.token), false);

        // Verify constants match design spec.
        assert.equal(HUMAN_IDLE_TIMEOUT_MS, 30 * 60 * 1_000);
        assert.equal(AGENT_LEASE_MS, 10 * 60 * 1_000);

        yield* att.detach;
      }).pipe(
        Effect.provide(
          makeControlSurfaceLayer(dataRoot, fake.driver).pipe(
            Layer.provideMerge(TestClock.layer()),
          ),
        ),
      ),
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('regression: human click, reload, and setDevicePreset queued behind Allow cannot reach page once agent holds control', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-browser-ctrl-race-input-'));
  let screencastGate: Deferred.Deferred<void> | null = null;
  const fake = makeControlFakeDriver({
    onStartScreencast: () => (screencastGate ? Deferred.await(screencastGate) : Effect.void),
  });
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { worktree } = yield* seedWorktree(dataRoot);
        const surfaces = yield* SurfaceService;
        const browsers = yield* BrowserService;

        const opened = yield* surfaces.openBrowser({
          worktreeId: worktree.id,
          placement: { kind: 'new_surface' },
          initialUrl: null,
        });
        const id = opened.browserSessionId;
        const targetId = durableTargetId(id);
        const v1 = yield* browsers.attachViewer(targetId, { id: 'v1' });

        // Register a pending request while human holds control.
        const reqStream = yield* browsers.requestControl(id, 60);
        const reqFiber = yield* Effect.forkChild(Stream.runCollect(reqStream));
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        const requestId = (yield* browsers.controlStateForSession(id)).pendingRequest!.requestId;

        // Hold durableLock via a paused->unpaused screencast start.
        yield* v1.setPaused(true);
        screencastGate = yield* Deferred.make<void>();
        const lockHolder = yield* Effect.forkChild(v1.setPaused(false));
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        // Queue Allow, then click, reload, and setDevicePreset in that order behind the lock.
        const allowFiber = yield* Effect.forkChild(
          browsers.respondControlRequest(id, requestId, 'allow'),
        );
        yield* Effect.yieldNow;
        const clickFiber = yield* Effect.forkChild(
          v1.handleInput({
            type: 'mouse',
            action: 'down',
            x: 120,
            y: 220,
            button: 'left',
            buttons: 1,
            clickCount: 1,
            modifiers: 0,
          }),
        );
        const reloadFiber = yield* Effect.forkChild(
          browsers.reload(targetId, false).pipe(Effect.result),
        );
        const presetFiber = yield* Effect.forkChild(
          browsers
            .setDevicePreset(targetId, {
              presetId: 'mobile_standard',
              orientation: 'portrait',
              width: null,
              height: null,
            })
            .pipe(Effect.result),
        );
        yield* Effect.yieldNow;

        // Release lock holder.
        yield* Deferred.succeed(screencastGate, undefined);
        screencastGate = null;
        yield* Fiber.join(lockHolder);
        yield* Fiber.join(allowFiber);
        yield* Fiber.join(clickFiber);
        const reloadResult = yield* Fiber.join(reloadFiber);
        const presetResult = yield* Fiber.join(presetFiber);
        const reqEvents = [...(yield* Fiber.join(reqFiber))];

        assert.equal(reqEvents.at(-1)!.type, 'granted');
        assert.equal((yield* browsers.controlStateForSession(id)).mode, 'agent');
        assert.equal(fake.targets[0]!.mouseEvents.length, 0);
        assert.equal(reloadResult._tag, 'Failure');
        assert.ok(reloadResult.failure instanceof BrowserControlHeldByAgent);
        assert.equal(presetResult._tag, 'Failure');
        assert.ok(presetResult.failure instanceof BrowserControlHeldByAgent);
        assert.equal(fake.targets[0]!.viewports.length, 0);

        yield* v1.detach;
      }).pipe(
        Effect.provide(
          makeControlSurfaceLayer(dataRoot, fake.driver).pipe(
            Layer.provideMerge(TestClock.layer()),
          ),
        ),
      ),
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('regression: aborted or interrupted CDP admission rolls back slot and started lease', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-browser-ctrl-abort-adm-'));
  let thawGate: Deferred.Deferred<void> | null = null;
  const fake = makeControlFakeDriver({
    onThaw: () => (thawGate ? Deferred.await(thawGate) : Effect.void),
  });
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { worktree } = yield* seedWorktree(dataRoot);
        const surfaces = yield* SurfaceService;
        const browsers = yield* BrowserService;
        const events = yield* InternalEvents;

        const opened = yield* surfaces.openBrowser({
          worktreeId: worktree.id,
          placement: { kind: 'new_surface' },
          initialUrl: null,
        });
        const id = opened.browserSessionId;
        yield* browsers.ensureLiveTarget(id);
        yield* browsers.releaseControl(id, 'human');
        assert.equal((yield* browsers.controlStateForSession(id)).mode, 'unclaimed');

        const info = yield* surfaces.getBrowserInfo(id);

        // 1. Abort after admission (before attachEvictor is ever called): releaseAfterUpstreamClose
        // must clear the slot, return pane to unclaimed, and skip restoreDeviceState.
        const lease1 = yield* browsers.acquireAgentCdpLease(id, info.cdp.token);
        assert.equal((yield* browsers.controlStateForSession(id)).mode, 'agent');
        yield* lease1.releaseAfterUpstreamClose();
        assert.equal((yield* browsers.controlStateForSession(id)).mode, 'unclaimed');
        assert.equal(fake.targets[0]!.restoredStates.length, 0);

        // 2. Interruption during admission (while thawing a frozen target): must roll back both
        // activeAgentCdp and the started lease so a subsequent admission succeeds.
        yield* events.publish({
          type: 'worktree_activation_change',
          previousWorktreeId: worktree.id,
          nextWorktreeId: worktree.id + 999,
          cause: 'active_context_changed',
        });
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        assert.equal((yield* surfaces.getBrowserInfo(id)).status, 'frozen');

        thawGate = yield* Deferred.make<void>();
        const admFiber = yield* Effect.forkChild(browsers.acquireAgentCdpLease(id, info.cdp.token));
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* Fiber.interrupt(admFiber);
        thawGate = null;

        assert.equal((yield* browsers.controlStateForSession(id)).mode, 'unclaimed');
        const lease2 = yield* browsers.acquireAgentCdpLease(id, info.cdp.token);
        assert.equal(lease2.attachEvictor(() => {}).attached, true);
        yield* lease2.releaseAfterUpstreamClose();
      }).pipe(
        Effect.provide(
          makeControlSurfaceLayer(dataRoot, fake.driver).pipe(
            Layer.provideMerge(TestClock.layer()),
          ),
        ),
      ),
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('regression: stale departure after human take does not end a later agent grant', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-browser-ctrl-stale-dep-'));
  const fake = makeControlFakeDriver();
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { worktree } = yield* seedWorktree(dataRoot);
        const surfaces = yield* SurfaceService;
        const browsers = yield* BrowserService;

        const opened = yield* surfaces.openBrowser({
          worktreeId: worktree.id,
          placement: { kind: 'new_surface' },
          initialUrl: null,
          initialControl: 'agent',
        });
        const id = opened.browserSessionId;
        const info = yield* surfaces.getBrowserInfo(id);

        const oldLease = yield* browsers.acquireAgentCdpLease(id, info.cdp.token);
        assert.equal(oldLease.attachEvictor(() => {}).attached, true);

        // Agent starts release (starts departing with endsControl = true), but upstream hasn't closed yet.
        const releaseFiber = yield* Effect.forkChild(browsers.releaseControl(id, 'agent'));
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        // Human takes control, then releases, then a new agent requests control and is granted!
        yield* browsers.takeControl(id);
        yield* browsers.releaseControl(id, 'human');
        const reqStream = yield* browsers.requestControl(id, 60);
        const events = [...(yield* Stream.runCollect(reqStream))];
        assert.equal(events[0]!.type, 'granted');
        assert.equal((yield* browsers.controlStateForSession(id)).mode, 'agent');

        // Now the old upstream finally closes: must NOT flip the new agent back to unclaimed!
        yield* oldLease.releaseAfterUpstreamClose();
        yield* Fiber.join(releaseFiber);
        assert.equal((yield* browsers.controlStateForSession(id)).mode, 'agent');
      }).pipe(
        Effect.provide(
          makeControlSurfaceLayer(dataRoot, fake.driver).pipe(
            Layer.provideMerge(TestClock.layer()),
          ),
        ),
      ),
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('socketless agent exit applies pending resize; departure reuse, pre-attach expiry/deletion, and crash 4410', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-browser-ctrl-edges-'));
  const fake = makeControlFakeDriver();
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { worktree } = yield* seedWorktree(dataRoot);
        const surfaces = yield* SurfaceService;
        const browsers = yield* BrowserService;

        // 1. Socketless exit from agent applies cached human viewer resize.
        const p1 = yield* surfaces.openBrowser({
          worktreeId: worktree.id,
          placement: { kind: 'new_surface' },
          initialUrl: null,
          initialControl: 'agent',
        });
        const id1 = p1.browserSessionId;
        const v1 = yield* browsers.attachViewer(durableTargetId(id1), { id: 'v1' });
        yield* v1.handleInput({ type: 'resize', width: 880, height: 620 });
        yield* TestClock.adjust(Duration.millis(200));
        assert.equal(fake.targets[0]!.viewports.length, 0);

        // Release with no open agent socket -> applies 880x620 immediately.
        yield* browsers.releaseControl(id1, 'agent');
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        assert.equal(fake.targets[0]!.viewport.width, 880);
        assert.equal(fake.targets[0]!.viewport.height, 620);

        // 2. Departure reuse: beginDeparture (endsControl: false) + releaseControl (escalates endsControl: true).
        const info1 = yield* surfaces.getBrowserInfo(id1);
        const leaseA = yield* browsers.acquireAgentCdpLease(id1, info1.cdp.token);
        assert.equal(leaseA.attachEvictor(() => {}).attached, true);
        yield* leaseA.beginDeparture();
        const relFiber = yield* Effect.forkChild(browsers.releaseControl(id1, 'agent'));
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* leaseA.releaseAfterUpstreamClose();
        const relOut = yield* Fiber.join(relFiber);
        assert.equal(relOut.released, true);
        assert.equal(relOut.control.mode, 'unclaimed');

        // 3. Lease expiry (4408) racing before attachEvictor reports 4408.
        const leaseB = yield* browsers.acquireAgentCdpLease(id1, info1.cdp.token);
        yield* TestClock.adjust(Duration.minutes(10));
        yield* Effect.yieldNow;
        const attachB = leaseB.attachEvictor(() => {});
        assert.equal(attachB.attached, false);
        assert.equal(attachB.closeCode, BROWSER_CDP_CLOSE_CODES.LEASE_EXPIRED);
        assert.equal(attachB.closeReason, 'BROWSER_CONTROL_LEASE_EXPIRED');

        // 4. Chromium crash during agent control evicts with 4410 and flips to unclaimed.
        const leaseC = yield* browsers.acquireAgentCdpLease(id1, info1.cdp.token);
        const crashEvictions: Array<{ code: number; reason: string }> = [];
        assert.equal(
          leaseC.attachEvictor((code, reason) => crashEvictions.push({ code, reason })).attached,
          true,
        );
        fake.triggerCrash();
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        assert.equal(crashEvictions.length, 1);
        assert.equal(crashEvictions[0]!.code, BROWSER_CDP_CLOSE_CODES.TERMINAL_ERROR);
        assert.equal((yield* browsers.controlStateForSession(id1)).mode, 'unclaimed');
        yield* v1.detach;

        // 5. Pane deletion (4404) racing before attachEvictor reports 4404.
        const p2 = yield* surfaces.openBrowser({
          worktreeId: worktree.id,
          placement: { kind: 'new_surface' },
          initialUrl: null,
          initialControl: 'agent',
        });
        const id2 = p2.browserSessionId;
        const info2 = yield* surfaces.getBrowserInfo(id2);
        const leaseD = yield* browsers.acquireAgentCdpLease(id2, info2.cdp.token);
        yield* browsers.closeTargetsForSessions([id2]);
        const attachD = leaseD.attachEvictor(() => {});
        assert.equal(attachD.attached, false);
        assert.equal(attachD.closeCode, BROWSER_CDP_CLOSE_CODES.TARGET_CLOSED);
      }).pipe(
        Effect.provide(
          makeControlSurfaceLayer(dataRoot, fake.driver).pipe(
            Layer.provideMerge(TestClock.layer()),
          ),
        ),
      ),
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('popup opener control inheritance and pending-popup adoption wait in ensureLiveTarget', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-browser-ctrl-popup-'));
  let adoptGate: Deferred.Deferred<void> | null = null;
  const fake = makeControlFakeDriver({
    onAdoptTarget: () => (adoptGate ? Deferred.await(adoptGate) : Effect.void),
  });
  const makeStubPopup = (targetId: string, openerId: string): HeldPopupInfo => ({
    targetId,
    sessionId: `session-${targetId}`,
    openerId,
    initialUrl: 'about:blank',
    waitingForDebugger: true,
    session: {
      send: () => Promise.resolve({}),
      on: () => () => {},
    } as unknown as RawCdpSession,
    release: () => {},
    safeDiscard: () => {},
  });

  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { worktree } = yield* seedWorktree(dataRoot);
        const surfaces = yield* SurfaceService;
        const browsers = yield* BrowserService;

        // Opener 1 is human -> popup must start human.
        const opener1 = yield* surfaces.openBrowser({
          worktreeId: worktree.id,
          placement: { kind: 'new_surface' },
          initialUrl: null,
        });
        yield* browsers.ensureLiveTarget(opener1.browserSessionId);
        const opener1CdpId = fake.targets[0]!.cdpTargetId;

        adoptGate = yield* Deferred.make<void>();
        const popupEventFiber = yield* Effect.forkChild(
          Stream.runHead(browsers.popupEvents.pipe(Stream.filter((e) => e.kind === 'popup_ready'))),
        );
        yield* Effect.yieldNow;
        fake.targets[0]!.callbacks.onEvent({
          kind: 'window_open',
          url: 'about:blank',
          userGesture: true,
        });
        fake.emitPopup(makeStubPopup('popup-human', opener1CdpId));
        const ready1 = yield* Fiber.join(popupEventFiber);
        assert.equal(ready1._tag, 'Some');
        assert.equal(ready1.value.kind, 'popup_ready');

        const popup1 = yield* surfaces.openBrowserPopup({
          worktreeId: worktree.id,
          ephemeralTargetId: ready1.value.ephemeralTargetId,
          url: ready1.value.url,
          title: ready1.value.title,
        });
        assert.ok(popup1 !== null);
        assert.equal(
          (yield* browsers.controlStateForSession(popup1.browserSessionId)).mode,
          'human',
        );

        // While popup1 is still pending adoption, ensureLiveTarget waits on popupAdoptedDeferred
        // instead of creating a duplicate target.
        const targetsBefore = fake.targets.length;
        const ensureFiber = yield* Effect.forkChild(
          browsers.ensureLiveTarget(popup1.browserSessionId),
        );
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* Deferred.succeed(adoptGate, undefined);
        adoptGate = null;
        yield* Fiber.join(ensureFiber);
        assert.equal(fake.targets.length, targetsBefore + 1);

        // Opener 2 is unclaimed -> popup must start unclaimed.
        const opener2 = yield* surfaces.openBrowser({
          worktreeId: worktree.id,
          placement: { kind: 'new_surface' },
          initialUrl: null,
        });
        yield* browsers.ensureLiveTarget(opener2.browserSessionId);
        yield* browsers.releaseControl(opener2.browserSessionId, 'human');
        const opener2CdpId = fake.targets.at(-1)!.cdpTargetId;

        const popup2EventFiber = yield* Effect.forkChild(
          Stream.runHead(browsers.popupEvents.pipe(Stream.filter((e) => e.kind === 'popup_ready'))),
        );
        yield* Effect.yieldNow;
        fake.targets.at(-1)!.callbacks.onEvent({
          kind: 'window_open',
          url: 'about:blank',
          userGesture: true,
        });
        fake.emitPopup(makeStubPopup('popup-unclaimed', opener2CdpId));
        const ready2 = yield* Fiber.join(popup2EventFiber);
        assert.equal(ready2._tag, 'Some');
        assert.equal(ready2.value.kind, 'popup_ready');

        const popup2 = yield* surfaces.openBrowserPopup({
          worktreeId: worktree.id,
          ephemeralTargetId: ready2.value.ephemeralTargetId,
          url: ready2.value.url,
          title: ready2.value.title,
        });
        assert.ok(popup2 !== null);
        assert.equal(
          (yield* browsers.controlStateForSession(popup2.browserSessionId)).mode,
          'unclaimed',
        );
      }).pipe(
        Effect.provide(
          makeControlSurfaceLayer(dataRoot, fake.driver).pipe(
            Layer.provideMerge(TestClock.layer()),
          ),
        ),
      ),
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('HTTP 423 control errors, POST requestControl SSE, and WebSocket leave/control/agentCursor', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-browser-ctrl-http-'));
  let screencastGate: Deferred.Deferred<void> | null = null;
  const fake = makeControlFakeDriver({
    onStartScreencast: () => (screencastGate ? Deferred.await(screencastGate) : Effect.void),
  });
  const layer = makeControlSurfaceLayer(dataRoot, fake.driver);

  const serverLayer = layer.pipe(Layer.orDie);
  let serverRuntime!: {
    readonly runPromise: <A>(
      effect: Effect.Effect<A, never, Layer.Success<typeof serverLayer>>,
    ) => Promise<A>;
  };
  try {
    await withListeningServer(
      serverLayer,
      (fastify, runtime) => {
        serverRuntime = runtime;
        void fastify.register(websocket, { options: { perMessageDeflate: false } });
        void fastify.register(async (instance) => {
          registerBrowserRoutes(instance, runtime);
        });
      },
      async (server) => {
        // Seed a durable browser pane through SurfaceService via server runtime.
        const seeded = await serverRuntime.runPromise(
          Effect.gen(function* () {
            const { worktree } = yield* seedWorktree(dataRoot);
            const surfaces = yield* SurfaceService;
            const browsers = yield* BrowserService;
            const opened = yield* surfaces.openBrowser({
              worktreeId: worktree.id,
              placement: { kind: 'new_surface' },
              initialUrl: null,
            });
            yield* browsers.ensureLiveTarget(opened.browserSessionId);
            const info = yield* surfaces.getBrowserInfo(opened.browserSessionId);
            return { id: opened.browserSessionId, token: info.cdp.token };
          }).pipe(Effect.orDie),
        );

        // 1. HTTP 423 BROWSER_CONTROL_HELD_BY_HUMAN when agent tries to release human control.
        const relHuman = await fetch(
          `${server.origin}${apiBasePath}/browser/sessions/${seeded.id}/control/release`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ actor: 'agent' }),
          },
        );
        assert.equal(relHuman.status, 423);
        const relHumanJson = (await relHuman.json()) as { error: { code: string } };
        assert.equal(relHumanJson.error.code, 'BROWSER_CONTROL_HELD_BY_HUMAN');

        // 2. Real viewer WebSocket receives `control` on `state`, sends `leave` and closes immediately
        // -> `leave` still completes and grants the pending request!
        const wsUrl = `${server.origin.replace(/^http/u, 'ws')}${apiBasePath}/browser/targets/durable:${seeded.id}/stream`;
        const ws = new WebSocket(wsUrl);
        const received: Array<Record<string, unknown>> = [];
        await new Promise<void>((resolve, reject) => {
          ws.addEventListener('error', (err) => reject(err));
          ws.addEventListener('message', (event) => {
            if (typeof event.data !== 'string') return;
            const msg = JSON.parse(event.data) as Record<string, unknown>;
            received.push(msg);
            if (msg.type === 'state') resolve();
          });
        });
        assert.equal((received[0]!.control as BrowserControlState).mode, 'human');

        // Open POST SSE requestControl stream -> receives `pending`, then send `leave` + immediate close.
        const reqResp = await fetch(
          `${server.origin}${apiBasePath}/browser/sessions/${seeded.id}/control/requests`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ timeoutSeconds: 30 }),
          },
        );
        assert.equal(reqResp.status, 200);
        const reader = reqResp.body!.getReader();
        const decoder = new TextDecoder();
        let sseText = '';
        while (!sseText.includes('"type":"pending"')) {
          const { value, done } = await reader.read();
          assert.equal(done, false);
          sseText += decoder.decode(value, { stream: true });
        }

        // Hold `withDurableLock` via a paused->unpaused screencast start, send `leave` and close
        // socket immediately, then release the lock -> `leave` still completes and grants!
        ws.send(JSON.stringify({ type: 'pause' }));
        await new Promise((resolve) => setTimeout(resolve, 20));
        screencastGate = Effect.runSync(Deferred.make<void>());
        ws.send(JSON.stringify({ type: 'resume' }));
        await new Promise((resolve) => setTimeout(resolve, 20));
        ws.send(JSON.stringify({ type: 'leave' }));
        ws.close();
        await new Promise((resolve) => setTimeout(resolve, 20));
        Effect.runSync(Deferred.succeed(screencastGate, undefined));
        screencastGate = null;

        // SSE stream must finish with `granted`!
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          sseText += decoder.decode(value, { stream: true });
        }
        assert.ok(sseText.includes('"type":"granted"'));

        // 3. HTTP 423 BROWSER_CONTROL_HELD_BY_AGENT when navigate is called during agent control.
        const navResp = await fetch(
          `${server.origin}${apiBasePath}/browser/targets/durable:${seeded.id}/navigate`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ url: 'http://localhost:3000' }),
          },
        );
        assert.equal(navResp.status, 423);
        const navJson = (await navResp.json()) as { error: { code: string } };
        assert.equal(navJson.error.code, 'BROWSER_CONTROL_HELD_BY_AGENT');

        // 4. Viewer WebSocket receives `agentCursor` messages during agent control.
        const ws2 = new WebSocket(wsUrl);
        const cursorPromise = new Promise<Record<string, unknown>>((resolve, reject) => {
          ws2.addEventListener('error', (err) => reject(err));
          ws2.addEventListener('message', (event) => {
            if (typeof event.data !== 'string') return;
            const msg = JSON.parse(event.data) as Record<string, unknown>;
            if (msg.type === 'agentCursor') resolve(msg);
          });
        });
        await new Promise<void>((resolve) =>
          ws2.addEventListener('open', () => resolve(), { once: true }),
        );
        await serverRuntime.runPromise(
          BrowserService.use((b) =>
            Effect.gen(function* () {
              const lease = yield* b.acquireAgentCdpLease(seeded.id, seeded.token);
              lease.attachEvictor(() => {});
              lease.reportCursor({ x: 33, y: 44, action: 'down', button: 'left' });
            }),
          ).pipe(Effect.orDie),
        );
        const cursorMsg = await cursorPromise;
        assert.equal(cursorMsg.type, 'agentCursor');
        assert.equal(cursorMsg.visible, true);
        assert.equal(cursorMsg.x, 33);
        assert.equal(cursorMsg.y, 44);
        ws2.close();
      },
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});
