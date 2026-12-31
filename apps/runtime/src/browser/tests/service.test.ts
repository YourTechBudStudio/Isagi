import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Deferred, Duration, Effect, Fiber, Layer } from 'effect';

import { InternalEvents } from '../../platform/events/index.js';
import { DataDirectory, RuntimeDatabase } from '../../platform/persistence/index.js';
import { makeTestDataDirectory } from '../../platform/persistence/testing.js';
import { ProjectRepository } from '../../projects/index.js';
import { BrowserHostSetupRequired, BrowserLaunchFailed, BrowserRejected } from '../errors.js';
import { BrowserRepository } from '../session/repository.js';
import { BrowserService, durableTargetId } from '../session/service.js';
import {
  BrowserTargetDriver,
  type BrowserTargetCallbacks,
  type BrowserTargetDriverShape,
  type LiveBrowserTarget,
} from '../session/target.js';
import { artifactBrowserUrl, canonicalizeUserBrowserUrl } from '../session/urls.js';
import { stubBrowserDownloadsStoreLayer, stubHeldPopupOverrides } from '../testing.js';

interface FakeTargetRecord {
  readonly cdpTargetId: string;
  readonly navigatedUrls: string[];
  closed: boolean;
  callbacks: BrowserTargetCallbacks;
}

function makeFakeDriver(
  options: {
    readonly onEnsureReady?: () => Effect.Effect<
      void,
      BrowserHostSetupRequired | BrowserLaunchFailed
    >;
    readonly onCreateTarget?: (
      callbacks: BrowserTargetCallbacks,
    ) => Effect.Effect<void, BrowserHostSetupRequired | BrowserLaunchFailed>;
    readonly onNavigate?: (url: string) => Effect.Effect<void, BrowserLaunchFailed>;
  } = {},
) {
  let seq = 0;
  let ensureReadyCalls = 0;
  const targets: FakeTargetRecord[] = [];
  const crashListeners = new Set<() => void>();

  const driver: BrowserTargetDriverShape = {
    ensureReady: Effect.gen(function* () {
      ensureReadyCalls += 1;
      if (options.onEnsureReady) yield* options.onEnsureReady();
    }),
    wsEndpoint: Effect.succeed('ws://127.0.0.1:9222/devtools/browser/fake'),
    createTarget: (callbacks) =>
      Effect.gen(function* () {
        if (options.onCreateTarget) yield* options.onCreateTarget(callbacks);
        const cdpTargetId = `cdp-target-${++seq}`;
        const record: FakeTargetRecord = {
          cdpTargetId,
          navigatedUrls: [],
          closed: false,
          callbacks,
        };
        targets.push(record);
        const live: LiveBrowserTarget = {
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
            Effect.gen(function* () {
              record.navigatedUrls.push(url);
              if (options.onNavigate) yield* options.onNavigate(url);
            }),
          goBack: () => Effect.succeed(true),
          goForward: () => Effect.succeed(false),
          reload: () => Effect.succeed(true),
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
      return () => {
        crashListeners.delete(listener);
      };
    },
    onPopupAttached: () => () => {},
    onTargetDestroyed: () => () => {},
    onDownloadEvent: () => () => {},
  };

  return {
    driver,
    targets,
    getEnsureReadyCalls: () => ensureReadyCalls,
    triggerCrash: () => {
      for (const listener of [...crashListeners]) listener();
    },
  };
}

function makeBrowserTestLayer(dataRoot: string, driver: BrowserTargetDriverShape) {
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

test('urls.ts canonicalizes web addresses and local files, and rejects bad schemes or missing files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'isagi-urls-'));
  const filePath = join(dir, 'report.html');
  writeFileSync(filePath, '<h1>hi</h1>');
  try {
    assert.equal(
      await Effect.runPromise(canonicalizeUserBrowserUrl('localhost:3000/app')),
      'http://localhost:3000/app',
    );
    assert.equal(
      await Effect.runPromise(canonicalizeUserBrowserUrl('[::1]:3000/app')),
      'http://[::1]:3000/app',
    );
    assert.equal(
      await Effect.runPromise(canonicalizeUserBrowserUrl('example.com')),
      'https://example.com/',
    );
    assert.equal(
      await Effect.runPromise(canonicalizeUserBrowserUrl('https://isagi.dev/docs?a=1')),
      'https://isagi.dev/docs?a=1',
    );
    const canonicalFile = await Effect.runPromise(canonicalizeUserBrowserUrl(filePath));
    assert.ok(canonicalFile.startsWith('file://'));
    const canonicalFileWithQueryHash = await Effect.runPromise(
      canonicalizeUserBrowserUrl(`${canonicalFile}?tab=2#section`),
    );
    assert.equal(canonicalFileWithQueryHash, `${canonicalFile}?tab=2#section`);

    for (const bad of [
      'javascript:alert(1)',
      'data:text/html,hi',
      'chrome://settings',
      'about:blank',
    ]) {
      const result = await Effect.runPromise(Effect.result(canonicalizeUserBrowserUrl(bad)));
      assert.equal(result._tag, 'Failure', bad);
      assert.ok(result.failure instanceof BrowserRejected);
      assert.equal(result.failure.reason, 'scheme_not_allowed', bad);
    }

    const missing = await Effect.runPromise(
      Effect.result(canonicalizeUserBrowserUrl(join(dir, 'does-not-exist.html'))),
    );
    assert.equal(missing._tag, 'Failure');
    assert.ok(missing.failure instanceof BrowserRejected);
    assert.equal(missing.failure.reason, 'file_not_found');

    const directoryResult = await Effect.runPromise(Effect.result(canonicalizeUserBrowserUrl(dir)));
    assert.equal(directoryResult._tag, 'Failure');
    assert.ok(directoryResult.failure instanceof BrowserRejected);
    assert.equal(directoryResult.failure.reason, 'file_not_found');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function seedWorktree(name: string, rootPath: string) {
  return Effect.gen(function* () {
    const projects = yield* ProjectRepository;
    const { id: projectId } = yield* projects.createProject({ name, rootPath, kind: 'folder' });
    yield* projects.reconcileProjectWorktrees({
      projectId,
      discovered: [{ path: rootPath, branch: null, head: null }],
    });
    const list = yield* projects.listWorktrees;
    const wt = list.find(
      (candidate) => candidate.projectId === projectId && candidate.path === rootPath,
    );
    if (!wt) throw new Error(`Failed to seed worktree for ${rootPath}`);
    return { projectId, worktreeId: wt.id };
  });
}

test('navigate on an idle pane saves lastUrl without starting Chromium', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-browser-idle-nav-'));
  const fake = makeFakeDriver();
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* RuntimeDatabase;
        const repo = yield* BrowserRepository;
        const service = yield* BrowserService;

        const { worktreeId } = yield* seedWorktree('p', dataRoot);
        const row = yield* db.transaction('seed', (conn) =>
          service.insertInTransaction(conn, { worktreeId, lastUrl: null }),
        );

        const nav = yield* service.navigate(durableTargetId(row.id), 'localhost:4173');
        assert.equal(nav.url, 'http://localhost:4173/');
        assert.equal(fake.getEnsureReadyCalls(), 0);
        assert.equal(fake.targets.length, 0);

        const updated = yield* repo.findById(row.id);
        assert.equal(updated?.lastUrl, 'http://localhost:4173/');

        // Idle navigation controls return false without starting Chromium
        assert.deepEqual(yield* service.goBack(durableTargetId(row.id)), { navigated: false });
        assert.deepEqual(yield* service.goForward(durableTargetId(row.id)), { navigated: false });
        assert.deepEqual(yield* service.reload(durableTargetId(row.id), false), {
          reloaded: false,
        });
        assert.equal(fake.getEnsureReadyCalls(), 0);
      }).pipe(Effect.scoped, Effect.provide(makeBrowserTestLayer(dataRoot, fake.driver))),
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('two simultaneous first viewers share one window and delete during creation leaves no window', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-browser-races-'));
  const createEntered = Deferred.makeUnsafe<void>();
  const releaseCreate = Deferred.makeUnsafe<void>();
  let blockCreate = false;
  const fake = makeFakeDriver({
    onCreateTarget: () =>
      blockCreate
        ? Effect.andThen(Deferred.succeed(createEntered, undefined), Deferred.await(releaseCreate))
        : Effect.void,
  });

  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* RuntimeDatabase;
        const service = yield* BrowserService;

        const { worktreeId } = yield* seedWorktree('p', dataRoot);

        // Race 2: two simultaneous first viewers on an idle session -> exactly one window
        const row1 = yield* db.transaction('seed1', (conn) =>
          service.insertInTransaction(conn, {
            worktreeId,
            lastUrl: 'http://localhost:3000/',
          }),
        );
        const [v1, v2] = yield* Effect.all(
          [
            service.attachViewer(durableTargetId(row1.id), { id: 'viewer-1' }),
            service.attachViewer(durableTargetId(row1.id), { id: 'viewer-2' }),
          ],
          { concurrency: 'unbounded' },
        );
        assert.equal(fake.targets.length, 1);
        yield* Effect.repeat(Effect.sleep(Duration.millis(5)), {
          until: () => (fake.targets[0]?.navigatedUrls.length ?? 0) > 0,
        }).pipe(
          Effect.timeoutOrElse({
            duration: Duration.seconds(2),
            orElse: () => Effect.void,
          }),
        );
        assert.deepEqual(fake.targets[0]?.navigatedUrls, ['http://localhost:3000/']);
        yield* v1.detach;
        yield* v2.detach;

        // Race 1: session deleted while target is being created -> post-create re-check closes it
        const row2 = yield* db.transaction('seed2', (conn) =>
          service.insertInTransaction(conn, { worktreeId, lastUrl: null }),
        );
        blockCreate = true;
        const attachFiber = yield* Effect.forkChild(
          Effect.result(service.attachViewer(durableTargetId(row2.id), { id: 'viewer-race' })),
        );
        yield* Deferred.await(createEntered);
        // Delete row in DB while createTarget is paused
        yield* db.transaction('delete_row2', (conn) => {
          service.deleteSessionsInTransaction(conn, [row2.id]);
        });
        yield* Deferred.succeed(releaseCreate, undefined);
        const attachOutcome = yield* Fiber.join(attachFiber);
        assert.equal(attachOutcome._tag, 'Failure');
        assert.ok(attachOutcome.failure instanceof BrowserRejected);
        assert.equal(attachOutcome.failure.reason, 'target_not_found');
        assert.equal(fake.targets.length, 2);
        assert.equal(
          fake.targets[1]?.closed,
          true,
          'target created for deleted row is immediately closed',
        );
      }).pipe(Effect.scoped, Effect.provide(makeBrowserTestLayer(dataRoot, fake.driver))),
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('deleting a pane during a slow Chromium launch finishes promptly and leaves no window (Correction 2)', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-browser-slow-launch-'));
  const ensureStarted = Deferred.makeUnsafe<void>();
  const releaseLaunch = Deferred.makeUnsafe<void>();
  const fake = makeFakeDriver({
    onEnsureReady: () =>
      Effect.andThen(Deferred.succeed(ensureStarted, undefined), Deferred.await(releaseLaunch)),
  });

  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* RuntimeDatabase;
        const service = yield* BrowserService;

        const { worktreeId } = yield* seedWorktree('p', dataRoot);
        const row = yield* db.transaction('seed', (conn) =>
          service.insertInTransaction(conn, { worktreeId, lastUrl: null }),
        );

        const attachFiber = yield* Effect.forkChild(
          Effect.result(service.attachViewer(durableTargetId(row.id), { id: 'viewer-slow' })),
        );
        yield* Deferred.await(ensureStarted);

        // Delete completes promptly WITHOUT waiting for `releaseLaunch`!
        const followUp = yield* db.transaction('delete_during_launch', (conn) =>
          service.deleteSessionsInTransaction(conn, [row.id]),
        );
        yield* followUp.pipe(
          Effect.timeoutOrElse({
            duration: Duration.millis(500),
            orElse: () => Effect.die('delete blocked on slow Chromium launch'),
          }),
        );

        // Now let the slow launch finish: attachViewer must see the row is gone and create zero windows.
        yield* Deferred.succeed(releaseLaunch, undefined);
        const outcome = yield* Fiber.join(attachFiber);
        assert.equal(outcome._tag, 'Failure');
        assert.ok(outcome.failure instanceof BrowserRejected);
        assert.equal(outcome.failure.reason, 'target_not_found');
        assert.equal(fake.targets.length, 0);
      }).pipe(Effect.scoped, Effect.provide(makeBrowserTestLayer(dataRoot, fake.driver))),
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('attachViewer, navigate, restartTarget, and delete all return promptly on a hung page load', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-browser-hung-load-'));
  const navStarted = Deferred.makeUnsafe<void>();
  const neverResolves = Deferred.makeUnsafe<void>();
  let hangNextNav = true;
  const fake = makeFakeDriver({
    onNavigate: () =>
      hangNextNav
        ? Effect.andThen(Deferred.succeed(navStarted, undefined), Deferred.await(neverResolves))
        : Effect.void,
  });

  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* RuntimeDatabase;
        const service = yield* BrowserService;

        const { worktreeId } = yield* seedWorktree('p', dataRoot);
        const row = yield* db.transaction('seed', (conn) =>
          service.insertInTransaction(conn, {
            worktreeId,
            lastUrl: 'http://localhost:9999/initial-hang',
          }),
        );

        // attachViewer returns promptly even though initial navigation hangs forever
        yield* service.attachViewer(durableTargetId(row.id), { id: 'viewer-1' }).pipe(
          Effect.timeoutOrElse({
            duration: Duration.millis(500),
            orElse: () => Effect.die('attachViewer blocked on hung initial page load'),
          }),
        );
        yield* Deferred.await(navStarted);

        // navigate returns promptly even though remote page load hangs forever
        yield* service.navigate(durableTargetId(row.id), 'http://localhost:9999/hang').pipe(
          Effect.timeoutOrElse({
            duration: Duration.millis(500),
            orElse: () => Effect.die('navigate blocked on hung page load'),
          }),
        );

        // restartTarget returns promptly even though recreated page load hangs forever
        yield* service.restartTarget(durableTargetId(row.id)).pipe(
          Effect.timeoutOrElse({
            duration: Duration.millis(500),
            orElse: () => Effect.die('restartTarget blocked on hung page load'),
          }),
        );

        // Close/delete completes immediately despite hung navigation
        const followUp = yield* db.transaction('delete_hung', (conn) =>
          service.deleteSessionsInTransaction(conn, [row.id]),
        );
        yield* followUp.pipe(
          Effect.timeoutOrElse({
            duration: Duration.millis(500),
            orElse: () => Effect.die('delete blocked on hung page load'),
          }),
        );
        assert.equal(fake.targets[1]?.closed, true);
      }).pipe(Effect.scoped, Effect.provide(makeBrowserTestLayer(dataRoot, fake.driver))),
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('ADR 0006: failed first attach, createTarget, and restart keep recoverable failure state and notify viewers', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-browser-adr0006-'));
  let failEnsure: BrowserHostSetupRequired | null = new BrowserHostSetupRequired({
    reason: 'missing_libraries',
    missingLibraries: ['libnss3.so'],
    diagnostic: 'libnss3.so not found',
  });
  let failCreate: BrowserLaunchFailed | null = null;
  const fake = makeFakeDriver({
    onEnsureReady: () => (failEnsure ? Effect.fail(failEnsure) : Effect.void),
    onCreateTarget: () => (failCreate ? Effect.fail(failCreate) : Effect.void),
  });

  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* RuntimeDatabase;
        const service = yield* BrowserService;
        const { worktreeId } = yield* seedWorktree('p', dataRoot);
        const row = yield* db.transaction('seed', (conn) =>
          service.insertInTransaction(conn, { worktreeId, lastUrl: null }),
        );

        // 1. Failed first attach preserves failureReason, diagnostic, and missingLibraries
        const v1Errors: string[] = [];
        const v1Closes: number[] = [];
        const firstAttach = yield* Effect.result(
          service.attachViewer(durableTargetId(row.id), {
            id: 'v1',
            onError: (e) => v1Errors.push(e.code),
            onClose: (c) => v1Closes.push(c),
          }),
        );
        assert.equal(firstAttach._tag, 'Failure');
        assert.deepEqual(v1Errors, ['browser_host_setup_required']);
        assert.deepEqual(v1Closes, [4410]);

        const afterFirst = yield* service.factsForSessions([row]);
        assert.equal(afterFirst[0]?.status, 'failed');
        assert.equal(afterFirst[0]?.failureReason, 'missing_libraries');
        assert.deepEqual(afterFirst[0]?.missingLibraries, ['libnss3.so']);
        assert.equal(afterFirst[0]?.failureDiagnostic, 'libnss3.so not found');

        // 2. Now allow launch & attach, then fail restartTarget -> stays failed and notifies viewer
        failEnsure = null;
        const v2Errors: string[] = [];
        const v2Closes: number[] = [];
        yield* service.attachViewer(durableTargetId(row.id), {
          id: 'v2',
          onError: (e) => v2Errors.push(e.code),
          onClose: (c) => v2Closes.push(c),
        });
        failCreate = new BrowserLaunchFailed({
          reason: 'target_create_failed',
          diagnostic: 'boom',
          status: 503,
        });
        const failedRestart = yield* Effect.result(service.restartTarget(durableTargetId(row.id)));
        assert.equal(failedRestart._tag, 'Failure');
        assert.deepEqual(v2Errors, ['browser_launch_failed']);
        assert.deepEqual(v2Closes, [4410]);

        const afterRestartFail = yield* service.factsForSessions([row]);
        assert.equal(afterRestartFail[0]?.status, 'failed');
        assert.equal(afterRestartFail[0]?.failureReason, 'launch_failed');
        assert.equal(afterRestartFail[0]?.failureDiagnostic, 'boom');
      }).pipe(Effect.scoped, Effect.provide(makeBrowserTestLayer(dataRoot, fake.driver))),
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('stale loading and commit events never overwrite user-entered URL, and title resets on commit + updates after load', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-browser-stale-events-'));
  const fake = makeFakeDriver();
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* RuntimeDatabase;
        const repo = yield* BrowserRepository;
        const service = yield* BrowserService;
        const { worktreeId } = yield* seedWorktree('p', dataRoot);
        const row = yield* db.transaction('seed', (conn) =>
          service.insertInTransaction(conn, { worktreeId, lastUrl: 'http://localhost:3000/a' }),
        );

        yield* service.attachViewer(durableTargetId(row.id), { id: 'v1' });
        const target = fake.targets[0]!;
        target.callbacks.onEvent({
          kind: 'committed',
          url: 'http://localhost:3000/a',
          navigationSeq: 0,
        });
        target.callbacks.onEvent({
          kind: 'title',
          title: 'Page A',
          navigationSeq: 0,
        });
        yield* Effect.sleep(Duration.millis(50));

        // User navigates to /hang while debounced patch for /a is still pending
        yield* service.navigate(durableTargetId(row.id), 'http://localhost:3000/hang');
        // Stale commit and loading events from navigationSeq 0 arrive late -> MUST be ignored!
        target.callbacks.onEvent({
          kind: 'committed',
          url: 'http://localhost:3000/a',
          navigationSeq: 0,
        });
        target.callbacks.onEvent({
          kind: 'loading',
          isLoading: true,
          flushNow: false,
          navigationSeq: 0,
        });
        yield* Effect.sleep(Duration.millis(350));

        const afterHang = yield* repo.findById(row.id);
        assert.equal(afterHang?.lastUrl, 'http://localhost:3000/hang');
        const factsAfterHang = yield* service.factsForSessions([afterHang!]);
        assert.equal(factsAfterHang[0]?.lastUrl, 'http://localhost:3000/hang');

        // Commit new page at current navigationSeq (1) -> resets previous title; then dynamic title update persists
        target.callbacks.onEvent({
          kind: 'committed',
          url: 'http://localhost:3000/b',
          navigationSeq: 1,
        });
        target.callbacks.onEvent({
          kind: 'loading',
          isLoading: false,
          flushNow: true,
          navigationSeq: 1,
        });
        yield* Effect.sleep(Duration.millis(50));
        assert.equal((yield* repo.findById(row.id))?.title, null);

        target.callbacks.onEvent({ kind: 'title', title: 'Dynamic B', navigationSeq: 1 });
        yield* Effect.sleep(Duration.millis(350));
        assert.equal((yield* repo.findById(row.id))?.title, 'Dynamic B');
      }).pipe(Effect.scoped, Effect.provide(makeBrowserTestLayer(dataRoot, fake.driver))),
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('crash marks live targets crashed and restartTarget recreates them at lastUrl', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-browser-crash-'));
  const fake = makeFakeDriver();
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* RuntimeDatabase;
        const service = yield* BrowserService;

        const { worktreeId } = yield* seedWorktree('p', dataRoot);
        const row = yield* db.transaction('seed', (conn) =>
          service.insertInTransaction(conn, {
            worktreeId,
            lastUrl: 'http://localhost:3000/dashboard',
          }),
        );

        const errors: string[] = [];
        const closes: number[] = [];
        yield* service.attachViewer(durableTargetId(row.id), {
          id: 'v1',
          onError: (err) => errors.push(err.code),
          onClose: (code) => closes.push(code),
        });

        fake.triggerCrash();
        yield* Effect.sleep(Duration.millis(50));

        assert.deepEqual(errors, ['chromium_crashed']);
        assert.deepEqual(closes, [4410]);
        const crashedFacts = yield* service.factsForSessions([row]);
        assert.equal(crashedFacts[0]?.status, 'crashed');
        assert.equal(crashedFacts[0]?.failureReason, 'chromium_crashed');

        const restarted = yield* service.restartTarget(durableTargetId(row.id));
        assert.deepEqual(restarted, { restarted: true });
        assert.equal(fake.targets.length, 2);
        yield* Effect.repeat(Effect.sleep(Duration.millis(5)), {
          until: () => (fake.targets[1]?.navigatedUrls.length ?? 0) > 0,
        }).pipe(
          Effect.timeoutOrElse({
            duration: Duration.seconds(2),
            orElse: () => Effect.void,
          }),
        );
        assert.deepEqual(fake.targets[1]?.navigatedUrls, ['http://localhost:3000/dashboard']);
        const readyFacts = yield* service.factsForSessions([row]);
        assert.equal(readyFacts[0]?.status, 'ready');
      }).pipe(Effect.scoped, Effect.provide(makeBrowserTestLayer(dataRoot, fake.driver))),
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('artifact addresses: a fragment only ever sets the fragment, and only HTML files and web pages open', async () => {
  const exists = { isExistingRegularFile: () => true };
  const file = {
    key: '/w/a b#c.html',
    source: 'file',
    format: 'html',
    name: 'a b#c.html',
    displayPath: 'a b#c.html',
    location: '/w/a b#c.html',
  } as const;
  const page = {
    ...file,
    source: 'url',
    location: 'http://localhost:5173/app?x=1',
  } as const;
  const url = (artifact: Parameters<typeof artifactBrowserUrl>[0], fragment?: string) =>
    Effect.runPromise(artifactBrowserUrl(artifact, { fragment }, exists));

  assert.equal(await url(file, 'totals'), 'file:///w/a%20b%23c.html#totals');
  assert.equal(await url(page, '/cart'), 'http://localhost:5173/app?x=1#/cart');
  assert.equal(
    await url(page, '@evil.example/../x'),
    'http://localhost:5173/app?x=1#@evil.example/../x',
  );
  assert.equal(await url(page), page.location);

  for (const refused of [
    { ...file, format: 'markdown' as const },
    { ...file, location: '/w/notes.txt' },
    { ...file, location: 'w/a.html' },
    { ...page, location: 'file:///etc/hosts' },
  ]) {
    const error = await Effect.runPromise(Effect.flip(artifactBrowserUrl(refused, {}, exists)));
    assert.equal(error.reason, 'artifact_unsupported');
  }
});
