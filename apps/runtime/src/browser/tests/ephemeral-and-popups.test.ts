import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

import { Duration, Effect, Fiber, Layer, Stream } from 'effect';
import { TestClock } from 'effect/testing';

import type { ArtifactDescriptorWire } from '@isagi/shared/contracts';

import { PopupSurfacesLayer } from '../../app/popup-surfaces.js';
import { CliAccess, CliEntry } from '../../cli-access/index.js';
import { FluidcastSessions } from '../../controllers/index.js';
import { ControllerRegistry } from '../../controllers/registry/index.js';
import { EditorContextService } from '../../editor/index.js';
import { EnvironmentDeletionParticipant } from '../../environment/deletion-participant.js';
import { AgentSessionService, SurfaceService } from '../../environment/index.js';
import { SessionLifecycle } from '../../environment/sessions/lifecycle.js';
import { SurfaceRepository } from '../../environment/surfaces/repository.js';
import { TerminalSessionService } from '../../environment/terminal-sessions/service.js';
import { AgentObservations } from '../../harnesses/index.js';
import { InternalEvents } from '../../platform/events/index.js';
import { EntityLock } from '../../platform/locks/index.js';
import { DataDirectory, RuntimeDatabase } from '../../platform/persistence/index.js';
import { makeTestDataDirectory } from '../../platform/persistence/testing.js';
import { ProjectRepository } from '../../projects/index.js';
import { PtyService } from '../../pty-processes/index.js';
import { RuntimeConfig } from '../../runtime-config/index.js';
import { BrowserLaunchFailed, BrowserRejected } from '../errors.js';
import type { HeldPopupInfo, RawCdpSession } from '../host/popup-gate.js';
import type { ChromiumDownloadEvent } from '../host/process.js';
import type { OpenDialogState, TrackedDownloadState } from '../session/bridges.js';
import { BrowserRepository } from '../session/repository.js';
import { BrowserService, durableTargetId } from '../session/service.js';
import {
  BrowserTargetDriver,
  type BrowserTargetCallbacks,
  type BrowserTargetDriverShape,
  type LiveBrowserTarget,
} from '../session/target.js';
import { stubBrowserDownloadsStoreLayer, stubHeldPopupOverrides } from '../testing.js';
import type { BrowserLiveState, PopupEvent } from '../types.js';

interface FakeTarget {
  readonly cdpTargetId: string;
  readonly callbacks: BrowserTargetCallbacks;
  readonly navigatedUrls: string[];
  closed: boolean;
  dialogReplies: Array<{ dialogId: string; accept: boolean; promptText: string | null }>;
}

/**
 * Waits, then lets the event loop turn over. On a busy machine the timer alone can fire before the fibers it was meant
 * to wait for have run.
 */
const settle = (millis: number) =>
  Effect.promise(async () => {
    await delay(millis);
    for (let turn = 0; turn < 50; turn++) await setImmediate();
  });

function makePopupFakeDriver() {
  let seq = 0;
  const targets = new Map<string, FakeTarget>();
  const crashListeners = new Set<() => void>();
  const popupListeners = new Set<(popup: HeldPopupInfo) => void>();
  const destroyedListeners = new Set<(targetId: string) => void>();
  const downloadListeners = new Set<(event: ChromiumDownloadEvent) => void>();

  const buildLive = (cdpTargetId: string, callbacks: BrowserTargetCallbacks): LiveBrowserTarget => {
    const record: FakeTarget = {
      cdpTargetId,
      callbacks,
      navigatedUrls: [],
      closed: false,
      dialogReplies: [],
    };
    targets.set(cdpTargetId, record);
    return {
      cdpTargetId,
      mainFrameId: cdpTargetId,
      frameIds: new Set([cdpTargetId]),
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
      navigate: (url) =>
        Effect.sync(() => {
          record.navigatedUrls.push(url);
          callbacks.onEvent({ kind: 'committed', url, navigationSeq: 0 });
        }),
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
      replyDialog: (dialogId, accept, promptText) =>
        Effect.sync(() => {
          record.dialogReplies.push({ dialogId, accept, promptText });
          callbacks.onEvent({ kind: 'dialog_closed', dialogId });
          return true;
        }),
      replySelect: () => Effect.succeed(true),
      uploadFiles: () =>
        Effect.fail(
          new BrowserRejected({
            reason: 'file_chooser_not_open',
            message: 'No chooser open.',
          }),
        ),
      cancelFileChooser: () => Effect.succeed(true),
      close: () =>
        Effect.sync(() => {
          record.closed = true;
        }),
    };
  };

  const driver: BrowserTargetDriverShape = {
    ensureReady: Effect.void,
    wsEndpoint: Effect.succeed('ws://127.0.0.1:9222/devtools/browser/fake'),
    createTarget: (callbacks) => Effect.sync(() => buildLive(`cdp-${++seq}`, callbacks)),
    adoptTarget: (cdpTargetId, callbacks) => Effect.sync(() => buildLive(cdpTargetId, callbacks)),
    sendHeldPopupOverrides: stubHeldPopupOverrides,
    onCrash: (l) => {
      crashListeners.add(l);
      return () => crashListeners.delete(l);
    },
    onPopupAttached: (l) => {
      popupListeners.add(l);
      return () => popupListeners.delete(l);
    },
    onTargetDestroyed: (l) => {
      destroyedListeners.add(l);
      return () => destroyedListeners.delete(l);
    },
    onDownloadEvent: (l) => {
      downloadListeners.add(l);
      return () => downloadListeners.delete(l);
    },
  };

  const fakeSession: RawCdpSession = {
    sessionId: 'raw-sess',
    send: () => Promise.resolve({}),
    on: () => () => {},
  };

  return {
    driver,
    targets,
    emitPopup: (input: {
      readonly targetId: string;
      readonly openerId: string | null;
      readonly initialUrl: string;
    }) => {
      let released = false;
      let discarded = false;
      const info: HeldPopupInfo = {
        targetId: input.targetId,
        sessionId: `sess-${input.targetId}`,
        session: fakeSession,
        openerId: input.openerId,
        initialUrl: input.initialUrl,
        waitingForDebugger: true,
        release: () => {
          released = true;
        },
        safeDiscard: () => {
          discarded = true;
        },
      };
      for (const l of [...popupListeners]) l(info);
      return {
        wasReleased: () => released,
        wasDiscarded: () => discarded,
      };
    },
    emitTargetDestroyed: (targetId: string) => {
      for (const l of [...destroyedListeners]) l(targetId);
    },
    emitDownload: (event: ChromiumDownloadEvent) => {
      for (const l of [...downloadListeners]) l(event);
    },
    triggerCrash: () => {
      for (const l of [...crashListeners]) l();
    },
  };
}

function makeTestBrowserLayer(dataRoot: string, driver: BrowserTargetDriverShape) {
  const dataDir = Layer.succeed(DataDirectory, makeTestDataDirectory(dataRoot));
  const database = RuntimeDatabase.layer.pipe(Layer.provide(dataDir));
  const projects = ProjectRepository.layer.pipe(Layer.provide(database));
  const events = InternalEvents.layer;
  const repo = BrowserRepository.layer.pipe(Layer.provide(database));
  const service = BrowserService.layerNoDeps.pipe(
    Layer.provide(repo),
    Layer.provide(Layer.succeed(BrowserTargetDriver, driver)),
    Layer.provide(stubBrowserDownloadsStoreLayer),
    Layer.provide(events),
  );
  return Layer.mergeAll(database, projects, events, repo, service);
}

/** `BrowserService` under the real `SurfaceService`, over one fake driver. */
function makeTestSurfacesLayer(dataRoot: string, driver: BrowserTargetDriverShape) {
  const dataDir = Layer.succeed(DataDirectory, makeTestDataDirectory(dataRoot));
  const database = RuntimeDatabase.layer.pipe(Layer.provide(dataDir));
  const projects = ProjectRepository.layer.pipe(Layer.provide(database));
  const events = InternalEvents.layer;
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
      Layer.succeed(
        // Unused by browser popup placement tests.
        AgentObservations,
        { view: Effect.succeed({ bySessionId: new Map() }) } as never,
      ),
    ),
  );
  const surfaceService = SurfaceService.layerNoDeps.pipe(
    Layer.provide(EnvironmentDeletionParticipant.none),
    Layer.provide(surfaceRepo),
    Layer.provide(browserService),
    Layer.provide(events),
    Layer.provide(EntityLock.layer),
    Layer.provide(
      Layer.succeed(AgentSessionService, { releaseControllers: () => Effect.void } as never),
    ),
    Layer.provide(Layer.succeed(TerminalSessionService, {} as never)),
    Layer.provide(
      Layer.succeed(EditorContextService, {
        readinessFor: () => Effect.succeed(new Map()),
      } as never),
    ),
    Layer.provide(Layer.succeed(ControllerRegistry, {} as never)),
    Layer.provide(Layer.succeed(FluidcastSessions, {} as never)),
    Layer.provide(Layer.succeed(PtyService, { terminateMany: () => Effect.void } as never)),
    Layer.provide(Layer.succeed(SessionLifecycle, {} as never)),
    Layer.provide(Layer.succeed(CliAccess, {} as never)),
    Layer.provide(RuntimeConfig.layer.pipe(Layer.provide(dataDir))),
  );
  const base = Layer.mergeAll(
    database,
    projects,
    events,
    browserRepo,
    browserService,
    surfaceRepo,
    surfaceService,
    RuntimeConfig.layer,
  ).pipe(
    Layer.provideMerge(dataDir),
    Layer.provideMerge(Layer.succeed(CliEntry, { path: '/tmp/isagi-test-cli.js' })),
  );
  return Layer.provideMerge(PopupSurfacesLayer, base);
}

function seedWorktree(dataRoot: string) {
  const repoPath = join(dataRoot, 'repo');
  return Effect.gen(function* () {
    const projects = yield* ProjectRepository;
    const { id: projectId } = yield* projects.createProject({
      name: 'phase5',
      rootPath: repoPath,
      kind: 'folder',
    });
    yield* projects.reconcileProjectWorktrees({
      projectId,
      discovered: [{ path: repoPath, branch: null, head: null }],
    });
    const list = yield* projects.listWorktrees;
    const wt = list.find(
      (candidate) => candidate.projectId === projectId && candidate.path === repoPath,
    );
    if (!wt) throw new Error(`Failed to seed worktree for ${repoPath}`);
    return { projectId, wt };
  });
}

test('ephemeral targets expire 10 seconds after creation when unattached, and viewer attach cancels expiry until detach', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-ephem-expiry-'));
  const fake = makePopupFakeDriver();
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { wt } = yield* seedWorktree(dataRoot);
        const browsers = yield* BrowserService;

        // 1. Creation-time expiry with no viewer ever attached.
        yield* browsers.createEphemeral({
          worktreeId: wt.id,
          url: 'http://127.0.0.1:41234/preview',
          origin: 'sidebar_preview',
        });
        const target = fake.targets.get('cdp-1')!;
        assert.equal(target.closed, false);

        yield* TestClock.adjust(Duration.seconds(9));
        assert.equal(target.closed, false);

        yield* TestClock.adjust(Duration.seconds(2));
        assert.equal(target.closed, true);

        // 2. Attaching a viewer cancels creation-time expiry; detaching restarts 10s expiry.
        const created2 = yield* browsers.createEphemeral({
          worktreeId: wt.id,
          url: 'http://127.0.0.1:41234/preview2',
          origin: 'sidebar_preview',
        });
        const target2 = fake.targets.get('cdp-2')!;
        const attachment = yield* browsers.attachViewer(created2.targetId, { id: 'v1' });

        yield* TestClock.adjust(Duration.seconds(20));
        assert.equal(target2.closed, false);

        yield* attachment.detach;
        yield* TestClock.adjust(Duration.seconds(9));
        assert.equal(target2.closed, false);

        yield* TestClock.adjust(Duration.seconds(2));
        assert.equal(target2.closed, true);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          makeTestBrowserLayer(dataRoot, fake.driver).pipe(Layer.provideMerge(TestClock.layer())),
        ),
      ),
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('promotion (`rebindEphemeralToDurable`) serializes cleanly against close and expiry', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-ephem-promote-'));
  const fake = makePopupFakeDriver();
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { wt } = yield* seedWorktree(dataRoot);
        const db = yield* RuntimeDatabase;
        const browsers = yield* BrowserService;

        // Case A: promote wins -> late closeEphemeral is a no-op and expiry is cancelled.
        const e1 = yield* browsers.createEphemeral({
          worktreeId: wt.id,
          url: 'http://127.0.0.1:41234/a',
          origin: 'sidebar_preview',
        });
        const row1 = yield* db.transaction('insert_row_1', (tx) =>
          browsers.insertInTransaction(tx, { worktreeId: wt.id, lastUrl: e1.url }),
        );
        const r1 = yield* browsers.rebindEphemeralToDurable(e1.targetId, row1);
        assert.equal(r1.rebound, true);
        const lateClose = yield* browsers.closeEphemeral(e1.targetId);
        assert.equal(lateClose.closed, false);

        yield* TestClock.adjust(Duration.seconds(20));
        assert.equal(fake.targets.get('cdp-1')!.closed, false);

        // Case B: close wins -> promote returns rebound: false.
        const e2 = yield* browsers.createEphemeral({
          worktreeId: wt.id,
          url: 'http://127.0.0.1:41234/b',
          origin: 'sidebar_preview',
        });
        const row2 = yield* db.transaction('insert_row_2', (tx) =>
          browsers.insertInTransaction(tx, { worktreeId: wt.id, lastUrl: e2.url }),
        );
        const closed = yield* browsers.closeEphemeral(e2.targetId);
        assert.equal(closed.closed, true);
        const r2 = yield* browsers.rebindEphemeralToDurable(e2.targetId, row2);
        assert.equal(r2.rebound, false);

        // Case C: expiry wins -> promote returns rebound: false.
        const e3 = yield* browsers.createEphemeral({
          worktreeId: wt.id,
          url: 'http://127.0.0.1:41234/c',
          origin: 'pending_popup',
        });
        const row3 = yield* db.transaction('insert_row_3', (tx) =>
          browsers.insertInTransaction(tx, { worktreeId: wt.id, lastUrl: e3.url }),
        );
        yield* TestClock.adjust(Duration.seconds(11));
        assert.equal(fake.targets.get('cdp-3')!.closed, true);
        const r3 = yield* browsers.rebindEphemeralToDurable(e3.targetId, row3);
        assert.equal(r3.rebound, false);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          makeTestBrowserLayer(dataRoot, fake.driver).pipe(Layer.provideMerge(TestClock.layer())),
        ),
      ),
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('sidebar preview popups load in place for http/https and block file: from web openers while allowing file: from file: openers', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-sidebar-popup-'));
  const localHtml = join(dataRoot, 'local.html');
  writeFileSync(localHtml, '<title>Local</title>', 'utf8');
  const localUrl = pathToFileURL(localHtml).href;
  const fake = makePopupFakeDriver();
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { wt } = yield* seedWorktree(dataRoot);
        const browsers = yield* BrowserService;

        // Web sidebar preview: http popup loads in place, file: popup is discarded.
        yield* browsers.createEphemeral({
          worktreeId: wt.id,
          url: 'http://127.0.0.1:41234/start',
          origin: 'sidebar_preview',
        });
        const webOpener = fake.targets.get('cdp-1')!;
        yield* Effect.yieldNow;

        webOpener.callbacks.onEvent({
          kind: 'window_open',
          url: 'http://127.0.0.1:41234/next',
          userGesture: true,
        });
        yield* Effect.yieldNow;
        const p1 = fake.emitPopup({
          targetId: 'popup-http',
          openerId: 'cdp-1',
          initialUrl: 'http://127.0.0.1:41234/next',
        });
        yield* settle(20);
        assert.equal(p1.wasDiscarded(), true);
        assert.ok(webOpener.navigatedUrls.includes('http://127.0.0.1:41234/next'));

        // Web opener trying to reach a file: URL via popup is blocked.
        webOpener.callbacks.onEvent({
          kind: 'window_open',
          url: localUrl,
          userGesture: true,
        });
        yield* Effect.yieldNow;
        const pFileBlocked = fake.emitPopup({
          targetId: 'popup-file-blocked',
          openerId: 'cdp-1',
          initialUrl: localUrl,
        });
        yield* settle(20);
        assert.equal(pFileBlocked.wasDiscarded(), true);
        assert.equal(webOpener.navigatedUrls.includes(localUrl), false);

        // File sidebar preview: file: popup loads in place.
        yield* browsers.createEphemeral({
          worktreeId: wt.id,
          url: localUrl,
          origin: 'sidebar_preview',
        });
        const fileOpener = fake.targets.get('cdp-2')!;
        yield* settle(20);
        const siblingUrl = pathToFileURL(join(dataRoot, 'sibling.html')).href;
        fileOpener.callbacks.onEvent({
          kind: 'window_open',
          url: siblingUrl,
          userGesture: true,
        });
        yield* Effect.yieldNow;
        const pFileAllowed = fake.emitPopup({
          targetId: 'popup-file-allowed',
          openerId: 'cdp-2',
          initialUrl: siblingUrl,
        });
        yield* settle(20);
        assert.equal(pFileAllowed.wasDiscarded(), true);
        assert.ok(fileOpener.navigatedUrls.includes(siblingUrl));
      }).pipe(Effect.scoped, Effect.provide(makeTestBrowserLayer(dataRoot, fake.driver))),
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('only the clicking viewer receives popupOpened, and a deleted worktree leaves no target or surface', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-popup-viewer-'));
  const fake = makePopupFakeDriver();
  try {
    const fullLayer = makeTestSurfacesLayer(dataRoot, fake.driver);

    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* RuntimeDatabase;
        const surfaces = yield* SurfaceService;
        const surfRepo = yield* SurfaceRepository;
        const browsers = yield* BrowserService;

        const { wt } = yield* seedWorktree(dataRoot);

        const openerRow = yield* db.transaction('insert_opener', (tx) =>
          browsers.insertInTransaction(tx, {
            worktreeId: wt.id,
            lastUrl: 'http://127.0.0.1:41234/',
          }),
        );
        const openerTargetId = durableTargetId(openerRow.id);

        const v1Popups: Array<{ worktreeId: number; surfaceId: number; paneId: number }> = [];
        const v2Popups: Array<{ worktreeId: number; surfaceId: number; paneId: number }> = [];

        const v1 = yield* browsers.attachViewer(openerTargetId, {
          id: 'viewer-1',
          onPopupOpened: (p) => v1Popups.push(p),
        });
        const v2 = yield* browsers.attachViewer(openerTargetId, {
          id: 'viewer-2',
          onPopupOpened: (p) => v2Popups.push(p),
        });
        // viewer-2 clicks so viewer-2 is the clicking viewer.
        yield* v2.handleInput({
          type: 'mouse',
          action: 'down',
          x: 10,
          y: 10,
          button: 'left',
          buttons: 1,
          clickCount: 1,
          modifiers: 0,
        });

        const openerTarget = fake.targets.get('cdp-1')!;
        openerTarget.callbacks.onEvent({
          kind: 'window_open',
          url: 'http://127.0.0.1:41234/popup',
          userGesture: true,
        });
        yield* Effect.yieldNow;
        const p = fake.emitPopup({
          targetId: 'cdp-popup-1',
          openerId: 'cdp-1',
          initialUrl: 'http://127.0.0.1:41234/popup',
        });
        yield* settle(30);
        assert.equal(p.wasReleased(), true);

        const popupTarget = fake.targets.get('cdp-popup-1')!;
        assert.ok(popupTarget);
        // Simulate popup committing its document -> PopupReady -> PopupSurfacesLayer -> openBrowserPopup.
        popupTarget.callbacks.onEvent({
          kind: 'committed',
          url: 'http://127.0.0.1:41234/popup',
          navigationSeq: 0,
        });
        yield* settle(50);

        // Only viewer-2 (the clicking viewer) receives `popupOpened`!
        assert.equal(v1Popups.length, 0);
        assert.equal(v2Popups.length, 1);
        assert.equal(v2Popups[0]!.worktreeId, wt.id);
        const createdSurfaces = yield* surfRepo.listWorkspaceSurfaceMetadata;
        assert.equal(createdSurfaces.length, 1);
        assert.equal(createdSurfaces[0]!.title, 'Browser');

        // Worktree deleted before popup's surface exists leaves no target or surface.
        const orphanEphem = yield* browsers.createEphemeral({
          worktreeId: 999_999,
          url: 'http://127.0.0.1:41234/orphan',
          origin: 'pending_popup',
        });
        const orphanResult = yield* surfaces.openBrowserPopup({
          worktreeId: 999_999,
          ephemeralTargetId: orphanEphem.targetId,
          url: 'http://127.0.0.1:41234/orphan',
          title: null,
        });
        assert.equal(orphanResult, null);
        assert.equal(fake.targets.get('cdp-2')!.closed, true);
        const afterOrphanSurfaces = yield* surfRepo.listWorkspaceSurfaceMetadata;
        assert.equal(afterOrphanSurfaces.length, 1);

        yield* v1.detach;
        yield* v2.detach;
      }).pipe(Effect.scoped, Effect.provide(fullLayer)),
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('late viewers receive open dialogs, reconnect replays open dialogs, and crash clears open prompts while preserving completed downloads', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-late-viewer-'));
  const fake = makePopupFakeDriver();
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { wt } = yield* seedWorktree(dataRoot);
        const db = yield* RuntimeDatabase;
        const browsers = yield* BrowserService;

        const row = yield* db.transaction('insert_durable', (tx) =>
          browsers.insertInTransaction(tx, {
            worktreeId: wt.id,
            lastUrl: 'http://127.0.0.1:41234/',
          }),
        );
        const targetId = durableTargetId(row.id);

        // Attach v1 to create the live target, then detach so zero viewers are connected.
        const v1 = yield* browsers.attachViewer(targetId, { id: 'v1' });
        yield* v1.detach;

        // Open a dialog while NO viewer is attached.
        const live = fake.targets.get('cdp-1')!;
        const dialog: OpenDialogState = {
          dialogId: 'dlg-1',
          dialogType: 'alert',
          message: 'Wait for me',
          defaultPrompt: '',
        };
        live.callbacks.onEvent({ kind: 'dialog', dialog });
        const focus = { kind: 'field', password: true, x: 1, y: 2, width: 3, height: 4 } as const;
        live.callbacks.onEvent({ kind: 'page_focus', focus });
        yield* settle(20);

        // Dialog must NOT be auto-dismissed.
        assert.equal(live.dialogReplies.length, 0);

        // Late viewer v2 attaches and immediately receives the open dialog.
        const v2Dialogs: OpenDialogState[] = [];
        const v2Downloads: TrackedDownloadState[] = [];
        const v2 = yield* browsers.attachViewer(targetId, {
          id: 'v2',
          onDialog: (d) => v2Dialogs.push(d),
          onDownload: (dl) => v2Downloads.push(dl),
        });
        assert.deepEqual(v2Dialogs, [dialog]);

        // Simulate a completed download, then reconnect v3.
        fake.emitDownload({
          kind: 'will_begin',
          guid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          frameId: 'cdp-1',
          url: 'http://127.0.0.1:41234/file.bin',
          suggestedFilename: 'report.bin',
        });
        fake.emitDownload({
          kind: 'progress',
          guid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          state: 'completed',
          receivedBytes: 128,
          totalBytes: 128,
        });
        yield* settle(20);

        yield* v2.detach;
        const v3Dialogs: OpenDialogState[] = [];
        const v3Focus: unknown[] = [];
        const v3ClosedDialogs: string[] = [];
        const v3Downloads: TrackedDownloadState[] = [];
        const v3 = yield* browsers.attachViewer(targetId, {
          id: 'v3',
          onDialog: (d) => v3Dialogs.push(d),
          onPageFocus: (next) => v3Focus.push(next),
          onDialogClosed: (id) => v3ClosedDialogs.push(id),
          onDownload: (dl) => v3Downloads.push(dl),
        });
        assert.deepEqual(v3Dialogs, [dialog]);
        assert.deepEqual(v3Focus, [focus]);
        assert.equal(v3Downloads.length, 1);
        assert.equal(v3Downloads[0]!.state, 'completed');

        // Crash clears the open dialog so a restarted target never replays stale prompts,
        // while completed downloads remain available after restart.
        fake.triggerCrash();
        yield* settle(20);
        assert.deepEqual(v3ClosedDialogs, ['dlg-1']);
        assert.deepEqual(v3Focus, [focus, null]);

        yield* browsers.restartTarget(targetId);
        const v4Dialogs: OpenDialogState[] = [];
        const v4Focus: unknown[] = [];
        const v4Downloads: TrackedDownloadState[] = [];
        const v4 = yield* browsers.attachViewer(targetId, {
          id: 'v4',
          onDialog: (d) => v4Dialogs.push(d),
          onPageFocus: (next) => v4Focus.push(next),
          onDownload: (dl) => v4Downloads.push(dl),
        });
        assert.deepEqual(v4Dialogs, []);
        // Told even when nothing has focus, so a viewer that reconnects forgets what it knew.
        assert.deepEqual(v4Focus, [null]);
        assert.equal(v4Downloads.length, 1);
        assert.equal(v4Downloads[0]!.fileName, 'report.bin');
        assert.equal(v4Downloads[0]!.state, 'completed');

        yield* v3.detach;
        yield* v4.detach;
      }).pipe(Effect.scoped, Effect.provide(makeTestBrowserLayer(dataRoot, fake.driver))),
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('2s popup commit-fallback publishes without self-interrupting and rebinds before adoptTarget finishes', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-popup-fallback-'));
  const fake = makePopupFakeDriver();
  let releaseAdopt!: () => void;
  const adoptGate = new Promise<void>((resolve) => {
    releaseAdopt = resolve;
  });
  const baseDriver = fake.driver;
  const slowAdoptDriver: BrowserTargetDriverShape = {
    ...baseDriver,
    adoptTarget: (cdpTargetId, callbacks) =>
      Effect.promise(() => adoptGate).pipe(
        Effect.andThen(baseDriver.adoptTarget(cdpTargetId, callbacks)),
      ),
  };

  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { wt } = yield* seedWorktree(dataRoot);
        const browsers = yield* BrowserService;
        const db = yield* RuntimeDatabase;

        const openerRow = yield* db.transaction('insert_opener_fb', (tx) =>
          browsers.insertInTransaction(tx, {
            worktreeId: wt.id,
            lastUrl: 'http://127.0.0.1:41234/opener',
          }),
        );
        const openerAtt = yield* browsers.attachViewer(durableTargetId(openerRow.id), {
          id: 'v-opener',
        });
        const openerTarget = fake.targets.get('cdp-1')!;

        const popupEvents: PopupEvent[] = [];
        const eventsFiber = yield* browsers.popupEvents.pipe(
          Stream.runForEach((ev) => Effect.sync(() => void popupEvents.push(ev))),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;

        openerTarget.callbacks.onEvent({
          kind: 'window_open',
          url: 'http://127.0.0.1:41234/slow-popup',
          userGesture: true,
        });
        yield* Effect.yieldNow;
        fake.emitPopup({
          targetId: 'popup-slow',
          openerId: 'cdp-1',
          initialUrl: 'http://127.0.0.1:41234/slow-popup',
        });
        yield* Effect.yieldNow;

        // Before 2 s: not yet published while adoptTarget is still pending.
        yield* TestClock.adjust(Duration.millis(1_500));
        assert.equal(popupEvents.length, 0);

        // At 2 s: fallback timer publishes popup_ready WITHOUT self-interrupting!
        yield* TestClock.adjust(Duration.millis(600));
        assert.equal(popupEvents.length, 1);
        const ready = popupEvents[0]!;
        assert.equal(ready.kind, 'popup_ready');

        // Rebind to durable BEFORE adoptTarget resolves.
        const popupRow = yield* db.transaction('insert_popup_fb', (tx) =>
          browsers.insertInTransaction(tx, {
            worktreeId: wt.id,
            lastUrl: ready.url,
          }),
        );
        const { rebound } = yield* browsers.rebindEphemeralToDurable(
          ready.ephemeralTargetId,
          popupRow,
        );
        assert.equal(rebound, true);

        // Viewer attaches while popup is still loading (liveTarget not yet bound).
        const states: BrowserLiveState[] = [];
        const popupAtt = yield* browsers.attachViewer(durableTargetId(popupRow.id), {
          id: 'v-popup',
          onState: (s) => states.push(s),
        });
        assert.equal(states[states.length - 1]?.isLoading, true);

        // Now adoptTarget resolves -> live target binds to the already-durable entry!
        releaseAdopt();
        yield* TestClock.adjust(Duration.millis(20));
        yield* Effect.yieldNow;
        const adopted = fake.targets.get('popup-slow');
        assert.ok(adopted, 'slow popup bound after rebind');

        yield* popupAtt.detach;
        yield* openerAtt.detach;
        yield* Fiber.interrupt(eventsFiber);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          makeTestBrowserLayer(dataRoot, slowAdoptDriver).pipe(
            Layer.provideMerge(TestClock.layer()),
          ),
        ),
      ),
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('frame_requested_navigation requires recent trusted viewer input and matches opener-less popups by URL', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-popup-gesture-'));
  const fake = makePopupFakeDriver();
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { wt } = yield* seedWorktree(dataRoot);
        const browsers = yield* BrowserService;
        const db = yield* RuntimeDatabase;

        const row1 = yield* db.transaction('insert_op1', (tx) =>
          browsers.insertInTransaction(tx, {
            worktreeId: wt.id,
            lastUrl: 'http://127.0.0.1:41234/p1',
          }),
        );
        const att1 = yield* browsers.attachViewer(durableTargetId(row1.id), { id: 'v1' });
        const t1 = fake.targets.get('cdp-1')!;

        // 1. Scripted frame_requested_navigation with NO viewer modified click -> discarded!
        t1.callbacks.onEvent({
          kind: 'frame_requested_navigation',
          url: 'http://127.0.0.1:41234/scripted-mod',
          disposition: 'newTab',
        });
        yield* Effect.yieldNow;
        const scriptedPopup = fake.emitPopup({
          targetId: 'popup-scripted-mod',
          openerId: null,
          initialUrl: 'http://127.0.0.1:41234/scripted-mod',
        });
        yield* settle(80);
        assert.equal(scriptedPopup.wasDiscarded(), true);

        // 2. Real modified click followed by frame_requested_navigation with MISMATCHED URL -> discarded!
        yield* att1.handleInput({
          type: 'mouse',
          action: 'down',
          x: 10,
          y: 10,
          button: 'left',
          buttons: 1,
          clickCount: 1,
          modifiers: 4, // Meta
        });
        t1.callbacks.onEvent({
          kind: 'frame_requested_navigation',
          url: 'http://127.0.0.1:41234/expected',
          disposition: 'newTab',
        });
        yield* Effect.yieldNow;
        const mismatchedPopup = fake.emitPopup({
          targetId: 'popup-mismatched',
          openerId: null,
          initialUrl: 'http://127.0.0.1:41234/other-page',
        });
        yield* settle(80);
        assert.equal(mismatchedPopup.wasDiscarded(), true);

        // 3. Matching URL with recent trusted modified click -> adopted!
        const matchedPopup = fake.emitPopup({
          targetId: 'popup-matched',
          openerId: null,
          initialUrl: 'http://127.0.0.1:41234/expected',
        });
        yield* settle(40);
        assert.equal(matchedPopup.wasReleased(), true);

        yield* att1.detach;
      }).pipe(Effect.scoped, Effect.provide(makeTestBrowserLayer(dataRoot, fake.driver))),
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

async function makeTestSurfacePopupLayer(dataRoot: string, driver: BrowserTargetDriverShape) {
  const dataDir = Layer.succeed(DataDirectory, makeTestDataDirectory(dataRoot));
  const database = RuntimeDatabase.layer.pipe(Layer.provide(dataDir));
  const projects = ProjectRepository.layer.pipe(Layer.provide(database));
  const events = InternalEvents.layer;
  const browserRepo = BrowserRepository.layer.pipe(Layer.provide(database));
  const surfaceRepo = SurfaceRepository.layerNoDeps.pipe(
    Layer.provide(database),
    Layer.provide(
      Layer.succeed((await import('../../harnesses/index.js')).AgentObservations, {
        view: Effect.succeed({ bySessionId: new Map() }),
      } as never),
    ),
  );
  const browserService = BrowserService.layerNoDeps.pipe(
    Layer.provide(browserRepo),
    Layer.provide(Layer.succeed(BrowserTargetDriver, driver)),
    Layer.provide(stubBrowserDownloadsStoreLayer),
    Layer.provide(events),
  );
  const surfaceService = SurfaceService.layerNoDeps.pipe(
    Layer.provide(EnvironmentDeletionParticipant.none),
    Layer.provide(surfaceRepo),
    Layer.provide(browserService),
    Layer.provide(events),
    Layer.provide(EntityLock.layer),
    Layer.provide(
      Layer.succeed(AgentSessionService, { releaseControllers: () => Effect.void } as never),
    ),
    Layer.provide(Layer.succeed(TerminalSessionService, {} as never)),
    Layer.provide(
      Layer.succeed(EditorContextService, {
        readinessFor: () => Effect.succeed(new Map()),
      } as never),
    ),
    Layer.provide(Layer.succeed(ControllerRegistry, {} as never)),
    Layer.provide(Layer.succeed(FluidcastSessions, {} as never)),
    Layer.provide(Layer.succeed(PtyService, {} as never)),
    Layer.provide(Layer.succeed(SessionLifecycle, {} as never)),
    Layer.provide(Layer.succeed(CliAccess, {} as never)),
    Layer.provide(RuntimeConfig.layer.pipe(Layer.provide(dataDir))),
  );
  const base = Layer.mergeAll(
    database,
    projects,
    events,
    browserRepo,
    browserService,
    surfaceRepo,
    surfaceService,
    RuntimeConfig.layer,
  ).pipe(
    Layer.provideMerge(dataDir),
    Layer.provideMerge(Layer.succeed(CliEntry, { path: '/tmp/isagi-test-cli.js' })),
  );
  return Layer.provideMerge(PopupSurfacesLayer, base);
}

test('adoption timeout closes the raw popup page, keeps the pane in failed state, and allows Restart', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-popup-adopt-timeout-'));
  const fake = makePopupFakeDriver();
  let rejectAdopt!: () => void;
  const adoptGate = new Promise<void>((resolve) => {
    rejectAdopt = resolve;
  });
  const baseDriver = fake.driver;
  const timingOutDriver: BrowserTargetDriverShape = {
    ...baseDriver,
    adoptTarget: () =>
      Effect.promise(() => adoptGate).pipe(
        Effect.andThen(
          Effect.fail(
            new BrowserLaunchFailed({
              reason: 'target_create_failed',
              diagnostic: 'Timed out binding Playwright page for popup target popup-timeout',
              status: 503,
            }),
          ),
        ),
      ),
  };

  try {
    const layer = (await makeTestSurfacePopupLayer(dataRoot, timingOutDriver)).pipe(
      Layer.provideMerge(TestClock.layer()),
    );
    await Effect.runPromise(
      Effect.gen(function* () {
        const { wt } = yield* seedWorktree(dataRoot);
        const surfaces = yield* SurfaceService;
        const browsers = yield* BrowserService;

        const openerPane = yield* surfaces.openBrowser({
          worktreeId: wt.id,
          placement: { kind: 'new_surface' },
          initialUrl: 'http://127.0.0.1:41234/opener',
        });
        const popupsOpened: { worktreeId: number; surfaceId: number; paneId: number }[] = [];
        const openerAtt = yield* browsers.attachViewer(openerPane.targetId, {
          id: 'v-opener',
          onPopupOpened: (p) => popupsOpened.push(p),
        });
        const openerTarget = fake.targets.get('cdp-1')!;

        openerTarget.callbacks.onEvent({
          kind: 'window_open',
          url: 'http://127.0.0.1:41234/very-slow',
          userGesture: true,
        });
        yield* Effect.yieldNow;
        const heldPopup = fake.emitPopup({
          targetId: 'popup-timeout',
          openerId: 'cdp-1',
          initialUrl: 'http://127.0.0.1:41234/very-slow',
        });
        yield* Effect.yieldNow;

        // 2 s fallback opens the durable surface while adoption is still pending.
        yield* TestClock.adjust(Duration.millis(2_100));
        yield* Effect.yieldNow;
        assert.equal(popupsOpened.length, 1);
        const popupSurfaceId = popupsOpened[0]!.surfaceId;
        const popupDetail = yield* surfaces.getSurfaceDetail(popupSurfaceId);
        const popupSession = popupDetail.panes[0]?.session;
        assert.equal(popupSession?.kind, 'browser_session');
        const popupTargetId = popupSession.browserSession.targetId;

        const viewerErrors: string[] = [];
        const popupAtt = yield* browsers.attachViewer(popupTargetId, {
          id: 'v-popup',
          onError: (err) => viewerErrors.push(err.reason),
        });

        // Adoption times out -> raw page MUST be closed, surface MUST stay in `failed`, Restart works!
        rejectAdopt();
        yield* TestClock.adjust(Duration.millis(50));
        yield* Effect.yieldNow;

        assert.equal(heldPopup.wasDiscarded(), true, 'timed-out raw popup page must be closed');
        assert.deepEqual(viewerErrors, ['target_create_failed']);

        const failedDetail = yield* surfaces.getSurfaceDetail(popupSurfaceId);
        assert.equal(failedDetail.panes[0]?.session?.kind, 'browser_session');
        assert.equal(failedDetail.panes[0]?.session?.browserSession.status, 'failed');

        const restarted = yield* browsers.restartTarget(popupTargetId);
        assert.equal(restarted.restarted, true);
        const restartedDetail = yield* surfaces.getSurfaceDetail(popupSurfaceId);
        assert.equal(restartedDetail.panes[0]?.session?.kind, 'browser_session');
        assert.equal(restartedDetail.panes[0]?.session?.browserSession.status, 'ready');

        yield* popupAtt.detach;
        yield* openerAtt.detach;
      }).pipe(Effect.scoped, Effect.provide(layer)),
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('adoption setup failure keeps the pane failed and restartable in both destroyed-event orders', async () => {
  for (const order of ['destroyed_before_fail', 'fail_before_destroyed'] as const) {
    const dataRoot = mkdtempSync(join(tmpdir(), `isagi-popup-setup-fail-${order}-`));
    const fake = makePopupFakeDriver();
    let triggerSetupFail!: () => void;
    const failGate = new Promise<void>((resolve) => {
      triggerSetupFail = resolve;
    });
    const baseDriver = fake.driver;
    const failingSetupDriver: BrowserTargetDriverShape = {
      ...baseDriver,
      adoptTarget: (cdpTargetId, _callbacks, options) =>
        Effect.promise(() => failGate).pipe(
          Effect.andThen(
            Effect.gen(function* () {
              options?.onAdoptCleanup?.();
              if (order === 'destroyed_before_fail') {
                fake.emitTargetDestroyed(cdpTargetId);
                yield* Effect.yieldNow;
              }
              return yield* new BrowserLaunchFailed({
                reason: 'target_create_failed',
                diagnostic: 'Simulated setupManagedPage error',
                status: 503,
              });
            }),
          ),
        ),
    };

    try {
      const layer = (await makeTestSurfacePopupLayer(dataRoot, failingSetupDriver)).pipe(
        Layer.provideMerge(TestClock.layer()),
      );
      await Effect.runPromise(
        Effect.gen(function* () {
          const { wt } = yield* seedWorktree(dataRoot);
          const surfaces = yield* SurfaceService;
          const browsers = yield* BrowserService;

          const openerPane = yield* surfaces.openBrowser({
            worktreeId: wt.id,
            placement: { kind: 'new_surface' },
            initialUrl: 'http://127.0.0.1:41234/opener',
          });
          const popupsOpened: { worktreeId: number; surfaceId: number; paneId: number }[] = [];
          const openerAtt = yield* browsers.attachViewer(openerPane.targetId, {
            id: 'v-opener',
            onPopupOpened: (p) => popupsOpened.push(p),
          });
          const openerTarget = fake.targets.get('cdp-1')!;

          openerTarget.callbacks.onEvent({
            kind: 'window_open',
            url: 'http://127.0.0.1:41234/setup-fail',
            userGesture: true,
          });
          yield* Effect.yieldNow;
          fake.emitPopup({
            targetId: 'popup-setup-fail',
            openerId: 'cdp-1',
            initialUrl: 'http://127.0.0.1:41234/setup-fail',
          });
          yield* Effect.yieldNow;

          // 2 s fallback opens the durable surface.
          yield* TestClock.adjust(Duration.millis(2_100));
          yield* Effect.yieldNow;
          assert.equal(popupsOpened.length, 1);
          const popupSurfaceId = popupsOpened[0]!.surfaceId;
          const popupDetail = yield* surfaces.getSurfaceDetail(popupSurfaceId);
          const popupSession = popupDetail.panes[0]?.session;
          assert.equal(popupSession?.kind, 'browser_session');
          const popupTargetId = popupSession.browserSession.targetId;

          // Trigger setupManagedPage failure (+ target_destroyed in the tested order).
          triggerSetupFail();
          yield* Effect.promise(() => new Promise<void>((r) => setTimeout(r, 10)));
          yield* TestClock.adjust(Duration.millis(50));
          yield* Effect.yieldNow;
          if (order === 'fail_before_destroyed') {
            fake.emitTargetDestroyed('popup-setup-fail');
            yield* Effect.promise(() => new Promise<void>((r) => setTimeout(r, 10)));
            yield* TestClock.adjust(Duration.millis(50));
            yield* Effect.yieldNow;
          }

          // Surface must NOT be deleted; pane must be `failed` and Restart must work!
          const failedDetail = yield* surfaces.getSurfaceDetail(popupSurfaceId);
          assert.equal(failedDetail.panes[0]?.session?.kind, 'browser_session');
          assert.equal(failedDetail.panes[0]?.session?.browserSession.status, 'failed');

          const restarted = yield* browsers.restartTarget(popupTargetId);
          assert.equal(restarted.restarted, true);
          const restartedDetail = yield* surfaces.getSurfaceDetail(popupSurfaceId);
          assert.equal(restartedDetail.panes[0]?.session?.kind, 'browser_session');
          assert.equal(restartedDetail.panes[0]?.session?.browserSession.status, 'ready');

          yield* openerAtt.detach;
        }).pipe(Effect.scoped, Effect.provide(layer)),
      );
    } finally {
      rmSync(dataRoot, { recursive: true, force: true });
    }
  }
});

const htmlArtifact = (path: string): ArtifactDescriptorWire => ({
  key: path,
  source: 'file',
  format: 'html',
  name: 'report.html',
  displayPath: 'report.html',
  location: path,
});

test('promoting a sidebar page moves it and saves where it is now, not where it was opened', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-promote-live-'));
  const report = join(dataRoot, 'report.html');
  writeFileSync(report, '<p>report</p>');
  const fake = makePopupFakeDriver();
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { wt } = yield* seedWorktree(dataRoot);
        const surfaces = yield* SurfaceService;
        const browsers = yield* BrowserService;
        const repo = yield* BrowserRepository;
        const artifact = htmlArtifact(report);
        const fileUrl = pathToFileURL(report).href;

        const preview = yield* browsers.createArtifactPreview({
          worktreeId: wt.id,
          artifact,
          fragment: 'totals',
        });
        assert.equal(preview.url, `${fileUrl}#totals`);
        yield* settle(20);
        const target = fake.targets.get('cdp-1')!;
        assert.deepEqual(target.navigatedUrls, [`${fileUrl}#totals`]);

        target.callbacks.onEvent({
          kind: 'committed',
          url: 'https://example.com/next',
          navigationSeq: 0,
        });
        target.callbacks.onEvent({ kind: 'title', title: 'Next', navigationSeq: 0 });
        yield* settle(20);

        // The page is still on screen, so it moves even though its file is gone.
        rmSync(report);
        const promoted = yield* surfaces.promoteBrowserArtifact({
          worktreeId: wt.id,
          ephemeralTargetId: preview.targetId,
          artifact,
          fragment: 'ignored',
        });
        assert.equal(target.closed, false);
        assert.equal(target.navigatedUrls.length, 1);
        const row = (yield* repo.findById(promoted.browserSessionId))!;
        assert.equal(row.lastUrl, 'https://example.com/next');
        assert.equal(row.title, 'Next');
        assert.equal(row.originArtifactKey, artifact.key);
        assert.equal((yield* browsers.closeEphemeral(preview.targetId)).closed, false);
        assert.equal(target.closed, false);

        // Without a live page the file has to exist, and nothing is written when it does not.
        const missing = yield* Effect.flip(
          surfaces.promoteBrowserArtifact({
            worktreeId: wt.id,
            ephemeralTargetId: null,
            artifact,
          }),
        );
        assert.ok(missing instanceof BrowserRejected);
        assert.equal(missing.reason, 'file_not_found');
        assert.equal((yield* surfaces.listWorkspaceSurfaceMetadata).length, 1);
      }).pipe(Effect.scoped, Effect.provide(makeTestSurfacesLayer(dataRoot, fake.driver))),
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('a rebind saves what the page did after its row was written, but never an unsavable address', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-rebind-address-'));
  const fake = makePopupFakeDriver();
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { wt } = yield* seedWorktree(dataRoot);
        const db = yield* RuntimeDatabase;
        const browsers = yield* BrowserService;
        const repo = yield* BrowserRepository;
        for (const [now, saved] of [
          ['http://127.0.0.1:41234/later', 'http://127.0.0.1:41234/later'],
          ['blob:http://127.0.0.1:41234/x', 'http://127.0.0.1:41234/a'],
        ] as const) {
          const created = yield* browsers.createEphemeral({
            worktreeId: wt.id,
            url: 'http://127.0.0.1:41234/a',
            origin: 'pending_popup',
          });
          yield* settle(20);
          const row = yield* db.transaction('insert_row', (tx) =>
            browsers.insertInTransaction(tx, { worktreeId: wt.id, lastUrl: created.url }),
          );
          [...fake.targets.values()]
            .at(-1)!
            .callbacks.onEvent({ kind: 'committed', url: now, navigationSeq: 0 });
          yield* settle(20);
          yield* browsers.rebindEphemeralToDurable(created.targetId, row);
          assert.equal((yield* repo.findById(row.id))!.lastUrl, saved);
        }
      }).pipe(Effect.scoped, Effect.provide(makeTestBrowserLayer(dataRoot, fake.driver))),
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('promotion keeps the surface when its page closed first, and refuses pages that are not its own', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-promote-refuse-'));
  const report = join(dataRoot, 'report.html');
  writeFileSync(report, '<p>report</p>');
  const fake = makePopupFakeDriver();
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { wt } = yield* seedWorktree(dataRoot);
        const surfaces = yield* SurfaceService;
        const browsers = yield* BrowserService;
        const repo = yield* BrowserRepository;
        const artifact = htmlArtifact(report);

        const popup = yield* browsers.createEphemeral({
          worktreeId: wt.id,
          url: 'http://127.0.0.1:41234/popup',
          origin: 'pending_popup',
        });
        const elsewhere = yield* browsers.createArtifactPreview({ worktreeId: 999, artifact });
        for (const targetId of [popup.targetId, elsewhere.targetId, durableTargetId(1)]) {
          const refused = yield* Effect.flip(
            surfaces.promoteBrowserArtifact({
              worktreeId: wt.id,
              ephemeralTargetId: targetId,
              artifact,
            }),
          );
          assert.ok(refused instanceof BrowserRejected);
          assert.equal(refused.reason, 'target_not_found');
        }
        assert.equal((yield* surfaces.listWorkspaceSurfaceMetadata).length, 0);

        const closed = yield* browsers.createArtifactPreview({ worktreeId: wt.id, artifact });
        yield* browsers.closeEphemeral(closed.targetId);
        const promoted = yield* surfaces.promoteBrowserArtifact({
          worktreeId: wt.id,
          ephemeralTargetId: closed.targetId,
          artifact,
          fragment: 'totals',
        });
        const row = (yield* repo.findById(promoted.browserSessionId))!;
        assert.equal(row.lastUrl, `${pathToFileURL(report).href}#totals`);
        assert.equal(row.title, 'report.html');

        // Racing them never strands a window: either it moved, or it closed and the surface stayed.
        for (let round = 0; round < 10; round += 1) {
          const live = yield* browsers.createArtifactPreview({ worktreeId: wt.id, artifact });
          const target = [...fake.targets.values()].at(-1)!;
          const [outcome, close] = yield* Effect.all(
            [
              surfaces.promoteBrowserArtifact({
                worktreeId: wt.id,
                ephemeralTargetId: live.targetId,
                artifact,
              }),
              browsers.closeEphemeral(live.targetId),
            ],
            { concurrency: 'unbounded' },
          );
          assert.equal(target.closed, close.closed);
          assert.ok(yield* repo.findById(outcome.browserSessionId));
        }
      }).pipe(Effect.scoped, Effect.provide(makeTestSurfacesLayer(dataRoot, fake.driver))),
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('opening a URL reuses panes by where their page is now, once per app, and survives deletions', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-open-for-url-'));
  const fake = makePopupFakeDriver();
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { wt } = yield* seedWorktree(dataRoot);
        const surfaces = yield* SurfaceService;
        const browsers = yield* BrowserService;
        const repo = yield* BrowserRepository;
        const open = (url: string, preferredPaneId: number | null = null) =>
          surfaces.openBrowserForUrl({ worktreeId: wt.id, url, preferredPaneId });

        // A double click finds the pane the first click made.
        const [first, second] = yield* Effect.all(
          [open('http://localhost:5173/app'), open('http://localhost:5173/app')],
          { concurrency: 'unbounded' },
        );
        assert.equal(first.paneId, second.paneId);
        assert.deepEqual([first.reused, second.reused].toSorted(), [false, true]);

        // The live address decides, before it reaches the database.
        yield* browsers.attachViewer(first.targetId, { id: 'v' });
        yield* settle(20);
        fake.targets.get('cdp-1')!.callbacks.onEvent({
          kind: 'committed',
          url: 'http://localhost:5173/app/home?x=1',
          navigationSeq: 9,
        });
        yield* settle(20);
        assert.equal(
          (yield* repo.findById(first.browserSessionId))!.lastUrl,
          'http://localhost:5173/app',
        );
        const navigations = fake.targets.get('cdp-1')!.navigatedUrls.length;
        assert.equal((yield* open('http://localhost:5173/app/home')).paneId, first.paneId);
        assert.equal(fake.targets.get('cdp-1')!.navigatedUrls.length, navigations);

        // Same app, another path: the pane goes there.
        const docs = yield* open('http://localhost:5173/docs');
        assert.equal(docs.paneId, first.paneId);
        yield* settle(20);
        assert.equal(fake.targets.get('cdp-1')!.navigatedUrls.at(-1), 'http://localhost:5173/docs');

        // Another port: the focused blank pane, then a new one.
        const blank = yield* surfaces.openBrowser({
          worktreeId: wt.id,
          placement: { kind: 'new_surface' },
          initialUrl: null,
        });
        assert.equal((yield* open('http://localhost:6006/', blank.paneId)).paneId, blank.paneId);
        const fresh = yield* open('http://localhost:7007/');
        assert.equal(fresh.reused, false);

        yield* surfaces.deleteSurface(fresh.surfaceId);
        assert.equal((yield* open('http://localhost:7007/')).reused, false);

        const refused = yield* Effect.flip(open('file:///etc/hosts'));
        assert.ok(refused instanceof BrowserRejected);
      }).pipe(Effect.scoped, Effect.provide(makeTestSurfacesLayer(dataRoot, fake.driver))),
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});
