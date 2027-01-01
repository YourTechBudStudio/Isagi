import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { eq } from 'drizzle-orm';
import { Effect, Layer } from 'effect';

import {
  CompositeEnvironmentDeletion,
  CompositeProjectDeletion,
} from '../../app/deletion-ports.js';
import { EnvironmentDeletionParticipant, SurfaceService } from '../../environment/index.js';
import { surfacePanes, worktreeSurfaces } from '../../environment/tables.js';
import { SurfaceRepository, testLayer } from '../../environment/testing.js';
import { InternalEvents, RuntimeEvents } from '../../platform/events/index.js';
import { DataDirectory, RuntimeDatabase } from '../../platform/persistence/index.js';
import { makeTestDataDirectory } from '../../platform/persistence/testing.js';
import { ProjectRepository } from '../../projects/index.js';
import { listRunsIn } from '../../workflows/store/runs.js';
import { ProjectDeletionParticipant, WorkspaceService } from '../../workspace/index.js';
import { createGitProjectFixture, liveWorkspaceLayer } from '../../workspace/testing.js';
import { BrowserRejected } from '../errors.js';
import { BrowserRepository } from '../session/repository.js';
import { BrowserService, durableTargetId } from '../session/service.js';
import {
  BrowserTargetDriver,
  type BrowserTargetDriverShape,
  type LiveBrowserTarget,
} from '../session/target.js';
import { browserSessions } from '../tables.js';
import { stubBrowserDownloadsStoreLayer, stubHeldPopupOverrides } from '../testing.js';

function makeRecordingDriver() {
  let seq = 0;
  const closedCdpIds: string[] = [];
  const createdCdpIds: string[] = [];
  const driver: BrowserTargetDriverShape = {
    ensureReady: Effect.void,
    wsEndpoint: Effect.succeed('ws://127.0.0.1:9222/devtools/browser/fake'),
    createTarget: () =>
      Effect.sync(() => {
        const cdpTargetId = `cdp-${++seq}`;
        createdCdpIds.push(cdpTargetId);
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
              new BrowserRejected({
                reason: 'file_chooser_not_open',
                message: 'No file chooser open.',
              }),
            ),
          cancelFileChooser: () => Effect.succeed(false),
          close: () =>
            Effect.sync(() => {
              closedCdpIds.push(cdpTargetId);
            }),
        };
        return live;
      }),
    adoptTarget: () => Effect.die('adoptTarget not used'),
    sendHeldPopupOverrides: stubHeldPopupOverrides,
    onCrash: () => () => {},
    onPopupAttached: () => () => {},
    onTargetDestroyed: () => () => {},
    onDownloadEvent: () => () => {},
  };
  return { driver, createdCdpIds, closedCdpIds };
}

function seedProjectWorktrees(
  name: string,
  rootPath: string,
  kind: 'git' | 'folder',
  worktrees: readonly {
    readonly path: string;
    readonly branch: string | null;
    readonly head: string | null;
  }[],
) {
  return Effect.gen(function* () {
    const projects = yield* ProjectRepository;
    const { id: projectId } = yield* projects.createProject({ name, rootPath, kind });
    yield* projects.reconcileProjectWorktrees({ projectId, discovered: worktrees });
    const all = yield* projects.listWorktrees;
    const byPath = new Map(
      all.filter((wt) => wt.projectId === projectId).map((wt) => [wt.path, wt.id]),
    );
    return { projectId, worktreeIds: worktrees.map((wt) => byPath.get(wt.path)!) };
  });
}

test('all three placements work atomically and refusals leave zero residue', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-browser-placement-'));
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const surfaces = yield* SurfaceService;
        const repo = yield* SurfaceRepository;
        const db = yield* RuntimeDatabase;

        const {
          worktreeIds: [wt1Id],
        } = yield* seedProjectWorktrees('p1', join(dataRoot, 'p1'), 'folder', [
          { path: join(dataRoot, 'p1'), branch: null, head: null },
        ]);
        const {
          worktreeIds: [wt2Id],
        } = yield* seedProjectWorktrees('p2', join(dataRoot, 'p2'), 'folder', [
          { path: join(dataRoot, 'p2'), branch: null, head: null },
        ]);
        const wt1 = { id: wt1Id! };
        const wt2 = { id: wt2Id! };

        // 1. new_surface (even when ToolProvisioning is unavailable!)
        const openedNew = yield* surfaces.openBrowser({
          worktreeId: wt1.id,
          placement: { kind: 'new_surface' },
          initialUrl: 'localhost:3000',
        });
        assert.equal(openedNew.targetId, durableTargetId(openedNew.browserSessionId));

        // 2. empty_surface
        const emptySurface = yield* surfaces.createEmptySurface({
          worktreeId: wt1.id,
          titleBase: 'Empty',
        });
        const openedEmpty = yield* surfaces.openBrowser({
          worktreeId: wt1.id,
          placement: { kind: 'empty_surface', surfaceId: emptySurface.surfaceId },
          initialUrl: null,
        });
        assert.equal(openedEmpty.surfaceId, emptySurface.surfaceId);

        // 3. split
        const openedSplit = yield* surfaces.openBrowser({
          worktreeId: wt1.id,
          placement: { kind: 'split', paneId: openedEmpty.paneId, direction: 'right' },
          initialUrl: 'https://example.com',
        });
        assert.equal(openedSplit.surfaceId, emptySurface.surfaceId);
        assert.notEqual(openedSplit.paneId, openedEmpty.paneId);

        // Verify detail & workspace summary projections
        const detail = yield* surfaces.getSurfaceDetail(emptySurface.surfaceId);
        assert.equal(detail.panes.length, 2);
        assert.equal(detail.panes[0]?.session?.kind, 'browser_session');
        assert.equal(detail.panes[1]?.session?.kind, 'browser_session');

        const metadata = yield* surfaces.listWorkspaceSurfaceMetadata;
        const emptyMeta = metadata.find((s) => s.id === emptySurface.surfaceId);
        assert.equal(emptyMeta?.panes.length, 2);
        assert.equal(emptyMeta?.panes[0]?.kind, 'browser_session');
        assert.equal(emptyMeta?.panes[1]?.kind, 'browser_session');

        // Refusal: bad scheme leaves no surface or browser_sessions row
        const beforeCount = yield* db.use(
          'count',
          (conn) => conn.select().from(browserSessions).all().length,
        );
        const badUrl = yield* Effect.result(
          surfaces.openBrowser({
            worktreeId: wt1.id,
            placement: { kind: 'new_surface' },
            initialUrl: 'javascript:alert(1)',
          }),
        );
        assert.equal(badUrl._tag, 'Failure');
        assert.ok(badUrl.failure instanceof BrowserRejected);
        assert.equal(badUrl.failure.reason, 'scheme_not_allowed');

        // Refusal: empty_surface on non-empty, missing, and foreign surfaces
        const nonEmpty = yield* Effect.result(
          surfaces.openBrowser({
            worktreeId: wt1.id,
            placement: { kind: 'empty_surface', surfaceId: emptySurface.surfaceId },
            initialUrl: null,
          }),
        );
        assert.equal(nonEmpty._tag, 'Failure');

        const foreignSurface = yield* surfaces.createEmptySurface({
          worktreeId: wt2.id,
          titleBase: 'Foreign',
        });
        const foreignEmpty = yield* Effect.result(
          surfaces.openBrowser({
            worktreeId: wt1.id,
            placement: { kind: 'empty_surface', surfaceId: foreignSurface.surfaceId },
            initialUrl: null,
          }),
        );
        assert.equal(foreignEmpty._tag, 'Failure');

        // Refusal: split on missing pane and foreign pane leaves no pane, row, or layout change
        const panesBefore = yield* db.use(
          'panes_before',
          (conn) => conn.select().from(surfacePanes).all().length,
        );
        const layoutBefore = (yield* surfaces.getSurfaceDetail(emptySurface.surfaceId)).layout;

        const missingSplit = yield* Effect.result(
          surfaces.openBrowser({
            worktreeId: wt1.id,
            placement: { kind: 'split', paneId: 999999, direction: 'right' },
            initialUrl: null,
          }),
        );
        assert.equal(missingSplit._tag, 'Failure');

        // Force an in-transaction failure AFTER inserting a browser_sessions row during split:
        // SQLite rollback must leave zero new browser_sessions, zero new panes, and unchanged layout.
        const forcedSplitFailure = yield* Effect.result(
          repo.splitSurfacePane({
            surfaceId: emptySurface.surfaceId,
            sourcePaneId: openedEmpty.paneId,
            titleBase: 'Browser',
            direction: 'down',
            initialSession: {
              kind: 'browser_session',
              create: (conn) => {
                conn
                  .insert(browserSessions)
                  .values({
                    worktreeId: wt1.id,
                    lastUrl: null,
                    title: null,
                    profileId: 'default',
                    originArtifactKey: null,
                    createdAt: new Date().toISOString(),
                    updatedAt: new Date().toISOString(),
                  })
                  .run();
                throw new Error('simulated mid-transaction split failure');
              },
            },
          }),
        );
        assert.equal(forcedSplitFailure._tag, 'Failure');
        assert.equal(
          yield* db.use(
            'panes_after_failed_split',
            (conn) => conn.select().from(surfacePanes).all().length,
          ),
          panesBefore,
        );
        assert.equal(
          yield* db.use(
            'sessions_after_failed_split',
            (conn) => conn.select().from(browserSessions).all().length,
          ),
          beforeCount,
        );
        assert.deepEqual(
          (yield* surfaces.getSurfaceDetail(emptySurface.surfaceId)).layout,
          layoutBefore,
        );

        const foreignBrowser = yield* surfaces.openBrowser({
          worktreeId: wt2.id,
          placement: { kind: 'new_surface' },
          initialUrl: null,
        });
        const foreignSplit = yield* Effect.result(
          surfaces.openBrowser({
            worktreeId: wt1.id,
            placement: { kind: 'split', paneId: foreignBrowser.paneId, direction: 'down' },
            initialUrl: null,
          }),
        );
        assert.equal(foreignSplit._tag, 'Failure');

        const afterCount = yield* db.use(
          'count_after',
          (conn) => conn.select().from(browserSessions).all().length,
        );
        // Only the 1 valid foreignBrowser row was added after beforeCount
        assert.equal(afterCount, beforeCount + 1);

        // claimPaneSession refuses a pane holding a browser_session
        const claimOutcome = yield* repo.claimPaneSession({
          paneId: openedNew.paneId,
          sessionKind: 'terminal_session',
          sessionId: 1,
        });
        assert.equal(claimOutcome, 'pane_occupied_by_browser');
      }).pipe(
        Effect.scoped,
        Effect.provide(testLayer(dataRoot, { toolProvisioning: 'unavailable' })),
      ),
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('SurfaceService.deleteSurfacePane and deleteSurface drive CompositeEnvironmentDeletion end-to-end', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-browser-real-surface-del-'));
  const recording = makeRecordingDriver();

  // Wire SurfaceService via `testLayer` with the real `CompositeEnvironmentDeletion`
  // over one shared database & BrowserService so live targets and rows are both verified.
  let sharedBrowser: BrowserService['Service'] | null = null;
  const baseLayer = testLayer(dataRoot, {
    deletionParticipant: Layer.effect(
      EnvironmentDeletionParticipant,
      Effect.gen(function* () {
        const db = yield* RuntimeDatabase;
        const ev = yield* InternalEvents;
        const browserLayer = Layer.fresh(BrowserService.layerNoDeps).pipe(
          Layer.provide(
            BrowserRepository.layer.pipe(Layer.provide(Layer.succeed(RuntimeDatabase, db))),
          ),
          Layer.provide(Layer.succeed(BrowserTargetDriver, recording.driver)),
          Layer.provide(stubBrowserDownloadsStoreLayer),
          Layer.provide(Layer.succeed(InternalEvents, ev)),
        );
        const builtBrowser = yield* Layer.build(browserLayer);
        const browser = builtBrowser.mapUnsafe.get(BrowserService.key) as BrowserService['Service'];
        sharedBrowser = browser;
        const built = yield* Layer.build(
          CompositeEnvironmentDeletion.pipe(
            Layer.provide(Layer.succeed(RuntimeDatabase, db)),
            Layer.provide(Layer.succeed(InternalEvents, ev)),
            Layer.provide(Layer.succeed(BrowserService, browser)),
            Layer.provide(RuntimeEvents.layer),
          ),
        );
        return built.mapUnsafe.get(
          EnvironmentDeletionParticipant.key,
        ) as EnvironmentDeletionParticipant['Service'];
      }),
    ),
  });

  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const surfaces = yield* SurfaceService;
        const db = yield* RuntimeDatabase;
        const {
          worktreeIds: [wtId],
        } = yield* seedProjectWorktrees('p1', join(dataRoot, 'p1'), 'folder', [
          { path: join(dataRoot, 'p1'), branch: null, head: null },
        ]);

        const s1 = yield* surfaces.openBrowser({
          worktreeId: wtId!,
          placement: { kind: 'new_surface' },
          initialUrl: null,
        });
        const s1Split = yield* surfaces.openBrowser({
          worktreeId: wtId!,
          placement: { kind: 'split', paneId: s1.paneId, direction: 'right' },
          initialUrl: null,
        });
        const s2 = yield* surfaces.openBrowser({
          worktreeId: wtId!,
          placement: { kind: 'new_surface' },
          initialUrl: null,
        });

        // Attach live viewers to all three so target teardown is verified too.
        assert.ok(sharedBrowser !== null);
        for (const id of [s1.browserSessionId, s1Split.browserSessionId, s2.browserSessionId]) {
          yield* sharedBrowser.attachViewer(durableTargetId(id), { id: `v-${id}` });
        }
        assert.equal(recording.createdCdpIds.length, 3);

        const rowExists = (id: number) =>
          db.use('check_row', (conn) =>
            Boolean(conn.select().from(browserSessions).where(eq(browserSessions.id, id)).get()),
          );

        // Real SurfaceService.deleteSurfacePane invokes inTransaction -> deletes ONLY s1Split
        yield* surfaces.deleteSurfacePane({ surfaceId: s1.surfaceId, paneId: s1Split.paneId });
        assert.equal(yield* rowExists(s1Split.browserSessionId), false);
        assert.equal(yield* rowExists(s1.browserSessionId), true);
        assert.equal(yield* rowExists(s2.browserSessionId), true);
        assert.equal(recording.closedCdpIds.length, 1);

        // Real SurfaceService.deleteSurface deletes s1 and leaves s2 untouched
        yield* surfaces.deleteSurface(s1.surfaceId);
        assert.equal(yield* rowExists(s1.browserSessionId), false);
        assert.equal(yield* rowExists(s2.browserSessionId), true);
        assert.equal(recording.closedCdpIds.length, 2);
      }).pipe(Effect.scoped, Effect.provide(baseLayer)),
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('WorkspaceService deleteWorktree, reconcileWorkspace, and deleteProject drive composite deletion ports end-to-end', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-browser-real-ws-del-'));
  const gitFixture = createGitProjectFixture('browser-ws-del');
  const otherFolder = join(dataRoot, 'other-project');
  mkdirSync(otherFolder, { recursive: true });
  writeFileSync(join(otherFolder, 'README.md'), '# other\n');
  const recording = makeRecordingDriver();

  const dataDir = Layer.succeed(DataDirectory, makeTestDataDirectory(dataRoot));
  const sharedDatabase = RuntimeDatabase.layer.pipe(Layer.provide(dataDir));
  const internalEvents = InternalEvents.layer;
  const runtimeEvents = RuntimeEvents.layer;
  const browserRepo = BrowserRepository.layer.pipe(Layer.provide(sharedDatabase));
  const browserService = BrowserService.layerNoDeps.pipe(
    Layer.provide(browserRepo),
    Layer.provide(Layer.succeed(BrowserTargetDriver, recording.driver)),
    Layer.provide(stubBrowserDownloadsStoreLayer),
    Layer.provide(internalEvents),
  );
  const envDeletion = CompositeEnvironmentDeletion.pipe(
    Layer.provide(sharedDatabase),
    Layer.provide(browserService),
    Layer.provide(internalEvents),
    Layer.provide(runtimeEvents),
  );
  const projectDeletion = CompositeProjectDeletion.pipe(Layer.provide(browserService));

  const workspaceLayer = liveWorkspaceLayer(dataRoot, {
    databaseLayer: sharedDatabase,
    commands: {
      cleanupBeforeWorktreeDelete: () => Effect.void,
      runPostCreateLifecycle: () => Effect.void,
    },
    environmentDeletionParticipant: envDeletion.pipe(Layer.orDie),
    projectDeletionParticipant: projectDeletion.pipe(Layer.orDie),
  });
  const combinedLayer = Layer.mergeAll(workspaceLayer, browserService, sharedDatabase);

  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const workspace = yield* WorkspaceService;
        const projects = yield* ProjectRepository;
        const browser = yield* BrowserService;
        const db = yield* RuntimeDatabase;

        // Register a real git project + an unrelated folder project
        const gitProj = yield* workspace.registerProject({ path: gitFixture.rootPath });
        const otherProj = yield* workspace.registerProject({ path: otherFolder });

        // Create two managed worktrees: one for deleteWorktree, one for reconcileWorkspace
        const wtDel = yield* workspace.openWorktree({
          projectId: gitProj.projectId,
          request: { branch: 'feat-delete', base: { kind: 'branch', ref: 'main' } },
        });
        assert.equal(wtDel.status, 'created');
        const wtPrune = yield* workspace.openWorktree({
          projectId: gitProj.projectId,
          request: { branch: 'feat-prune', base: { kind: 'branch', ref: 'main' } },
        });
        assert.equal(wtPrune.status, 'created');

        const allWts = yield* projects.listWorktrees;
        const rootWt = allWts.find(
          (w) => w.projectId === gitProj.projectId && w.path === gitFixture.rootPath,
        )!;
        const pruneWtRow = allWts.find((w) => w.id === wtPrune.worktreeId)!;
        const otherWt = allWts.find((w) => w.projectId === otherProj.projectId)!;

        const seedBrowserPane = (worktreeId: number) =>
          db.transaction('seed_ws_browser', (conn) => {
            const now = new Date().toISOString();
            const surface = conn
              .insert(worktreeSurfaces)
              .values({
                worktreeId,
                title: 'Browser',
                layoutJson: 'null',
                sortOrder: 0,
                createdAt: now,
                updatedAt: now,
              })
              .returning({ id: worktreeSurfaces.id })
              .get();
            const b = browser.insertInTransaction(conn, { worktreeId, lastUrl: null });
            conn
              .insert(surfacePanes)
              .values({
                surfaceId: surface.id,
                title: 'Browser',
                sortOrder: 0,
                sessionKind: 'browser_session',
                sessionId: b.id,
                createdAt: now,
                updatedAt: now,
              })
              .run();
            return b.id;
          });

        const delSessionId = yield* seedBrowserPane(wtDel.worktreeId);
        const pruneSessionId = yield* seedBrowserPane(wtPrune.worktreeId);
        const rootSessionId = yield* seedBrowserPane(rootWt.id);
        const otherSessionId = yield* seedBrowserPane(otherWt.id);

        for (const id of [delSessionId, pruneSessionId, rootSessionId, otherSessionId]) {
          yield* browser.attachViewer(durableTargetId(id), { id: `v-${id}` });
        }
        assert.equal(recording.createdCdpIds.length, 4);

        const rowExists = (id: number) =>
          db.use('check_ws_row', (conn) =>
            Boolean(conn.select().from(browserSessions).where(eq(browserSessions.id, id)).get()),
          );

        // 1. Real WorkspaceService.deleteWorktree -> removes delSessionId + closes its target
        yield* workspace.deleteWorktree({
          projectId: gitProj.projectId,
          worktreeId: wtDel.worktreeId,
          request: { checkoutRemovalMode: 'force', branchRemovalMode: 'preserve' },
        });
        assert.equal(yield* rowExists(delSessionId), false);
        assert.equal(yield* rowExists(pruneSessionId), true);
        assert.equal(yield* rowExists(rootSessionId), true);
        assert.equal(yield* rowExists(otherSessionId), true);
        assert.equal(recording.closedCdpIds.length, 1);

        // 2. Real WorkspaceService.reconcileWorkspace after worktree disappears -> removes pruneSessionId + closes target
        gitFixture.git(['worktree', 'remove', '--force', pruneWtRow.path]);
        yield* workspace.reconcileWorkspace({ projectId: gitProj.projectId });
        assert.equal(yield* rowExists(pruneSessionId), false);
        assert.equal(yield* rowExists(rootSessionId), true);
        assert.equal(yield* rowExists(otherSessionId), true);
        assert.equal(recording.closedCdpIds.length, 2);

        // 3. Real WorkspaceService.deleteProject -> removes rootSessionId, leaves otherSessionId intact!
        yield* workspace.deleteProject(gitProj.projectId);
        assert.equal(yield* rowExists(rootSessionId), false);
        assert.equal(
          yield* rowExists(otherSessionId),
          true,
          'unrelated project browser row survives',
        );
        assert.equal(recording.closedCdpIds.length, 3, 'unrelated project live target stays open');
      }).pipe(Effect.scoped, Effect.provide(combinedLayer)),
    );
  } finally {
    gitFixture.cleanup();
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('all five deletion paths remove the right rows and close only the right targets', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-browser-deletions-'));
  const recording = makeRecordingDriver();

  const dataDir = Layer.succeed(DataDirectory, makeTestDataDirectory(dataRoot));
  const database = RuntimeDatabase.layer.pipe(Layer.provide(dataDir));
  const projectsLayer = ProjectRepository.layer.pipe(Layer.provide(database));
  const internalEvents = InternalEvents.layer;
  const runtimeEvents = RuntimeEvents.layer;
  const browserRepo = BrowserRepository.layer.pipe(Layer.provide(database));
  const browserService = BrowserService.layerNoDeps.pipe(
    Layer.provide(browserRepo),
    Layer.provide(Layer.succeed(BrowserTargetDriver, recording.driver)),
    Layer.provide(stubBrowserDownloadsStoreLayer),
    Layer.provide(internalEvents),
  );
  const envDeletion = CompositeEnvironmentDeletion.pipe(
    Layer.provide(database),
    Layer.provide(browserService),
    Layer.provide(internalEvents),
    Layer.provide(runtimeEvents),
  );
  const projectDeletion = CompositeProjectDeletion.pipe(Layer.provide(browserService));

  // Build one unified graph sharing the same database, browserService, and composite ports.
  const unifiedLayer = Layer.mergeAll(
    database,
    projectsLayer,
    internalEvents,
    runtimeEvents,
    browserRepo,
    browserService,
    envDeletion,
    projectDeletion,
  );

  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* RuntimeDatabase;
        const browser = yield* BrowserService;
        const envPort = yield* EnvironmentDeletionParticipant;
        const projPort = yield* ProjectDeletionParticipant;

        // Verify workflows listRunsIn returns [] for doomed.kind === 'panes'
        const paneRuns = yield* db.use('list_runs_panes', (conn) =>
          listRunsIn(conn, { kind: 'panes', surfaceId: 1, paneIds: [1] }),
        );
        assert.deepEqual(paneRuns, []);

        // Seed 2 projects, 4 worktrees
        const p1Seed = yield* seedProjectWorktrees('p1', join(dataRoot, 'p1'), 'git', [
          { path: join(dataRoot, 'p1/wt1'), branch: 'main', head: 'aaa' },
          { path: join(dataRoot, 'p1/wt2'), branch: 'feat', head: 'bbb' },
          { path: join(dataRoot, 'p1/wt-prune'), branch: 'pruned', head: 'ddd' },
        ]);
        const p2Seed = yield* seedProjectWorktrees('p2', join(dataRoot, 'p2'), 'git', [
          { path: join(dataRoot, 'p2/wt3'), branch: 'main', head: 'ccc' },
        ]);
        const p1 = p1Seed.projectId;
        const wt1 = { id: p1Seed.worktreeIds[0]! };
        const wt2 = { id: p1Seed.worktreeIds[1]! };
        const wtPrune = { id: p1Seed.worktreeIds[2]! };
        const wt3 = { id: p2Seed.worktreeIds[0]! };

        const makeSurface = (worktreeId: number, title: string) =>
          db.use('mk_surface', (conn) => {
            const now = new Date().toISOString();
            return conn
              .insert(worktreeSurfaces)
              .values({
                worktreeId,
                title,
                layoutJson: 'null',
                sortOrder: 0,
                createdAt: now,
                updatedAt: now,
              })
              .returning({ id: worktreeSurfaces.id })
              .get().id;
          });
        const makePane = (worktreeId: number, surfaceId: number) =>
          db.transaction('mk_pane', (conn) => {
            const now = new Date().toISOString();
            const b = browser.insertInTransaction(conn, { worktreeId, lastUrl: null });
            const p = conn
              .insert(surfacePanes)
              .values({
                surfaceId,
                title: 'Browser',
                sortOrder: 0,
                sessionKind: 'browser_session',
                sessionId: b.id,
                createdAt: now,
                updatedAt: now,
              })
              .returning({ id: surfacePanes.id })
              .get();
            return { paneId: p.id, sessionId: b.id };
          });

        const s1 = yield* makeSurface(wt1.id, 'S1');
        const p1a = yield* makePane(wt1.id, s1); // deleted by pane delete
        const p1b = yield* makePane(wt1.id, s1); // deleted by surface delete
        const s2 = yield* makeSurface(wt1.id, 'S2');
        const p2a = yield* makePane(wt1.id, s2); // deleted by worktree delete
        const s3 = yield* makeSurface(wt2.id, 'S3');
        const p3a = yield* makePane(wt2.id, s3); // deleted by reconcile/prune
        const s4 = yield* makeSurface(wt2.id, 'S4');
        const p4a = yield* makePane(wt2.id, s4); // deleted by project delete (after moving to wt2 or p1)
        const s5 = yield* makeSurface(wt3.id, 'S5');
        const p5a = yield* makePane(wt3.id, s5); // unrelated project p2 -> MUST SURVIVE!

        // Attach a live viewer to every browser session so every target has a live window
        for (const item of [p1a, p1b, p2a, p3a, p4a, p5a]) {
          yield* browser.attachViewer(durableTargetId(item.sessionId), {
            id: `v-${item.sessionId}`,
          });
        }
        assert.equal(recording.createdCdpIds.length, 6);

        const rowExists = (id: number) =>
          db.use('row_exists', (conn) =>
            Boolean(conn.select().from(browserSessions).where(eq(browserSessions.id, id)).get()),
          );

        // 1. Pane delete: deletes ONLY p1a
        const paneFollowUp = yield* db.transaction('del_pane', (conn) =>
          envPort.endInTransaction(conn, { kind: 'panes', surfaceId: s1, paneIds: [p1a.paneId] }),
        );
        yield* paneFollowUp;
        assert.equal(yield* rowExists(p1a.sessionId), false);
        assert.equal(yield* rowExists(p1b.sessionId), true);
        assert.equal(recording.closedCdpIds.length, 1);

        // 2. Surface delete: deletes ONLY p1b (remaining on s1)
        const surfaceFollowUp = yield* db.transaction('del_surface', (conn) =>
          envPort.endInTransaction(conn, { kind: 'surface', surfaceId: s1 }),
        );
        yield* surfaceFollowUp;
        assert.equal(yield* rowExists(p1b.sessionId), false);
        assert.equal(yield* rowExists(p2a.sessionId), true);
        assert.equal(recording.closedCdpIds.length, 2);

        // 3. Worktree delete: deletes p2a (on wt1)
        const wtFollowUp = yield* db.transaction('del_wt1', (conn) =>
          envPort.endInTransaction(conn, { kind: 'worktrees', worktreeIds: [wt1.id] }),
        );
        yield* wtFollowUp;
        assert.equal(yield* rowExists(p2a.sessionId), false);
        assert.equal(yield* rowExists(p3a.sessionId), true);
        assert.equal(recording.closedCdpIds.length, 3);

        // 4. Missing-worktree reconcile / prune (re-uses kind: 'worktrees')
        const sPrune = yield* makeSurface(wtPrune.id, 'SPrune');
        const pPrune = yield* makePane(wtPrune.id, sPrune);
        yield* browser.attachViewer(durableTargetId(pPrune.sessionId), { id: 'v-prune' });
        const pruneFollowUp = yield* db.transaction('del_prune', (conn) =>
          envPort.endInTransaction(conn, { kind: 'worktrees', worktreeIds: [wtPrune.id] }),
        );
        yield* pruneFollowUp;
        assert.equal(yield* rowExists(pPrune.sessionId), false);
        assert.equal(yield* rowExists(p3a.sessionId), true);
        assert.equal(recording.closedCdpIds.length, 4);

        // 5. Project delete: deletes p3a and p4a (remaining in p1), leaves p5a (in p2) untouched!
        const projResult = yield* db.transaction('del_project', (conn) =>
          projPort.eraseInTransaction(conn, p1),
        );
        yield* projResult.afterCommit;
        assert.equal(yield* rowExists(p3a.sessionId), false);
        assert.equal(yield* rowExists(p4a.sessionId), false);
        assert.equal(
          yield* rowExists(p5a.sessionId),
          true,
          'unrelated project browser row survives',
        );
        assert.equal(recording.closedCdpIds.length, 6, 'p5a target remains open');
      }).pipe(Effect.scoped, Effect.provide(unifiedLayer)),
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});
