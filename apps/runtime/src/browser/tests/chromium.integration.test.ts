import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import websocket from '@fastify/websocket';
import { Duration, Effect, Fiber, Layer, Stream } from 'effect';
import Fastify from 'fastify';
import { chromium as playwrightChromium } from 'playwright-core';

import type { BrowserPageFocus } from '@isagi/shared/contracts';

import { CompositeEnvironmentDeletion } from '../../app/deletion-ports.js';
import { PopupSurfacesLayer } from '../../app/popup-surfaces.js';
import { CliAccess, CliEntry } from '../../cli-access/index.js';
import { FluidcastSessions } from '../../controllers/index.js';
import { ControllerRegistry } from '../../controllers/registry/index.js';
import { EditorContextService } from '../../editor/index.js';
import { AgentSessionService, SurfaceService } from '../../environment/index.js';
import { SessionLifecycle } from '../../environment/sessions/lifecycle.js';
import { SurfaceRepository } from '../../environment/surfaces/repository.js';
import { TerminalSessionService } from '../../environment/terminal-sessions/service.js';
import { AgentObservations } from '../../harnesses/index.js';
import { InternalEvents, RuntimeEvents } from '../../platform/events/index.js';
import { installAllowedOrigins, type RouteRuntime } from '../../platform/http/index.js';
import { withListeningServer } from '../../platform/http/testing.js';
import { EntityLock } from '../../platform/locks/index.js';
import { DataDirectory, RuntimeDatabase } from '../../platform/persistence/index.js';
import { makeTestDataDirectory } from '../../platform/persistence/testing.js';
import { ProjectRepository } from '../../projects/index.js';
import { PtyService } from '../../pty-processes/index.js';
import { RuntimeConfig } from '../../runtime-config/index.js';
import {
  ToolProvisioning,
  ToolProvisioningSettings,
  makeToolsLayer,
  type ResolvedTool,
} from '../../tools/index.js';
import { ToolInstallIo } from '../../tools/install-io.js';
import { readyToolProvisioningLayer } from '../../tools/testing.js';
import { registerBrowserRoutes } from '../api.js';
import { registerCdpProxy } from '../cdp-proxy.js';
import { chromiumTool } from '../chromium-tool.js';
import { registerDevToolsProxy } from '../devtools-proxy.js';
import { CHROMIUM_OWNER_FILE, ChromiumHost, buildChromiumLaunchArgs } from '../host/process.js';
import type {
  OpenDialogState,
  OpenFileChooserState,
  OpenSelectMenuState,
  TrackedDownloadState,
} from '../session/bridges.js';
import { BrowserDownloadsStore } from '../session/downloads-gc.js';
import { BrowserRepository } from '../session/repository.js';
import { BrowserService, durableTargetId } from '../session/service.js';
import { BrowserTargetDriver } from '../session/target.js';
import type { BrowserLiveState, PopupEvent } from '../types.js';

const RUN_LIVE = process.env.ISAGI_RUN_CHROMIUM_TESTS === '1';
const SKIP_REASON = RUN_LIVE ? false : 'Run via pnpm -C apps/runtime test:chromium';

let cachedChromium: ResolvedTool | null = null;

async function ensureProvisionedChromium(): Promise<ResolvedTool> {
  if (cachedChromium) return cachedChromium;
  const cacheDir =
    process.env.ISAGI_CHROMIUM_TEST_CACHE ?? mkdtempSync(join(tmpdir(), 'isagi-chromium-cache-'));
  const dataDir = makeTestDataDirectory(cacheDir);
  mkdirSync(dataDir.paths.toolsPath, { recursive: true });

  const resolved = await Effect.runPromise(
    Effect.gen(function* () {
      const provisioning = yield* ToolProvisioning;
      const settled = yield* provisioning.retry('chromium');
      if (settled.status !== 'ready') {
        throw new Error(
          `Chromium provisioning failed: ${settled.status === 'failed' ? `${settled.reason}: ${settled.diagnostic ?? ''}` : settled.status}`,
        );
      }
      return yield* provisioning.requireReady('chromium');
    }).pipe(
      Effect.scoped,
      Effect.provide(
        makeToolsLayer(
          Effect.succeed({
            codeServer: chromiumTool as never,
            chromium: chromiumTool,
          }),
        ).pipe(
          Layer.provide(Layer.succeed(DataDirectory, dataDir)),
          Layer.provide(
            Layer.succeed(ToolProvisioningSettings, {
              deadline: Duration.minutes(10),
              startAtBoot: false,
            }),
          ),
        ),
      ),
    ),
  );
  cachedChromium = resolved;
  return resolved;
}

function makeLiveHostLayer(dataRoot: string, installed: ResolvedTool) {
  const dataDir = makeTestDataDirectory(dataRoot);
  mkdirSync(dataDir.paths.browsersPath, { recursive: true });
  return ChromiumHost.layer.pipe(
    Layer.provide(Layer.succeed(DataDirectory, dataDir)),
    Layer.provide(readyToolProvisioningLayer({ chromium: installed })),
  );
}

function makeLiveBrowserLayer(dataRoot: string, installed: ResolvedTool) {
  const dataDir = makeTestDataDirectory(dataRoot);
  mkdirSync(dataDir.paths.browsersPath, { recursive: true });
  const dirLayer = Layer.succeed(DataDirectory, dataDir);
  const database = RuntimeDatabase.layer.pipe(Layer.provide(dirLayer));
  const projects = ProjectRepository.layer.pipe(Layer.provide(database));
  const events = InternalEvents.layer;
  const host = ChromiumHost.layer.pipe(
    Layer.provide(dirLayer),
    Layer.provide(readyToolProvisioningLayer({ chromium: installed })),
  );
  const driver = BrowserTargetDriver.layerNoDeps.pipe(Layer.provide(host));
  const downloadsStore = BrowserDownloadsStore.layer.pipe(Layer.provide(dirLayer));
  const repo = BrowserRepository.layer.pipe(Layer.provide(database));
  const service = BrowserService.layerNoDeps.pipe(
    Layer.provide(repo),
    Layer.provide(driver),
    Layer.provide(downloadsStore),
    Layer.provide(events),
  );
  return Layer.mergeAll(database, projects, events, host, downloadsStore, repo, service);
}

async function startHttpServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
) {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    port,
    origin: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor<T>(fn: () => Promise<T> | T, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await Effect.runPromise(Effect.sleep(Duration.millis(50)));
  }
  throw lastError instanceof Error
    ? lastError
    : new Error(`Timed out waiting for condition: ${fn.toString()}`);
}

test(
  '1. provisioning from the pinned manifest succeeds and a second start downloads nothing',
  { skip: SKIP_REASON },
  async () => {
    const installed = await ensureProvisionedChromium();
    assert.equal(installed.version, '159.0.8154.112');

    // Second start over the same cache with a download-forbidding IO layer must hit fast-path!
    const cacheDir = process.env.ISAGI_CHROMIUM_TEST_CACHE!;
    const dataDir = makeTestDataDirectory(cacheDir);
    let downloadCalls = 0;
    const noDownloadIo = Layer.effect(
      ToolInstallIo,
      Effect.map(ToolInstallIo, (real) =>
        ToolInstallIo.of({
          ...real,
          downloadTo: (input) => {
            downloadCalls += 1;
            return real.downloadTo(input);
          },
        }),
      ),
    ).pipe(Layer.provide(ToolInstallIo.layer));

    const second = await Effect.runPromise(
      Effect.gen(function* () {
        const provisioning = yield* ToolProvisioning;
        const settled = yield* provisioning.retry('chromium');
        assert.equal(settled.status, 'ready');
        return yield* provisioning.requireReady('chromium');
      }).pipe(
        Effect.scoped,
        Effect.provide(
          ToolProvisioning.layerNoDeps(
            Effect.succeed({
              codeServer: chromiumTool as never,
              chromium: chromiumTool,
            }),
          ).pipe(
            Layer.provide(noDownloadIo),
            Layer.provide(Layer.succeed(DataDirectory, dataDir)),
            Layer.provide(
              Layer.succeed(ToolProvisioningSettings, {
                deadline: Duration.minutes(2),
                startAtBoot: false,
              }),
            ),
          ),
        ),
      ),
    );
    assert.equal(downloadCalls, 0, 'second start must reuse verified install without downloading');
    assert.equal(second.executablePath, installed.executablePath);
  },
);

test(
  '2. launch flags are verified on the live process with no --remote-allow-origins=*',
  { skip: SKIP_REASON },
  async () => {
    const installed = await ensureProvisionedChromium();
    const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-live-flags-'));
    try {
      const cmdLine = await Effect.runPromise(
        Effect.gen(function* () {
          const host = yield* ChromiumHost;
          const conn = yield* host.ensureStarted;
          assert.ok(conn.pid && conn.pid > 0);
          return execFileSync('ps', ['-p', String(conn.pid), '-o', 'command='], {
            encoding: 'utf8',
          }).trim();
        }).pipe(Effect.scoped, Effect.provide(makeLiveHostLayer(dataRoot, installed))),
      );
      assert.ok(cmdLine.includes('--remote-debugging-port=0'));
      assert.ok(cmdLine.includes('--force-device-scale-factor=2'));
      assert.ok(!cmdLine.includes('--remote-allow-origins'));
    } finally {
      rmSync(dataRoot, { recursive: true, force: true });
    }
  },
);

test(
  '3. persistent cookies and localStorage survive a graceful runtime restart',
  { skip: SKIP_REASON },
  async () => {
    const installed = await ensureProvisionedChromium();
    const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-live-persist-'));
    const server = await startHttpServer((req, res) => {
      if (req.url === '/set') {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Set-Cookie': 'isagi_persist=alive; Max-Age=3600; Path=/',
        });
        res.end(
          `<!doctype html><script>localStorage.setItem('isagi_ls', 'kept-across-restart');</script>set`,
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        `<!doctype html><script>window.__state = { cookie: document.cookie, ls: localStorage.getItem('isagi_ls') };</script>read`,
      );
    });

    try {
      // Run 1: set cookie + localStorage, then gracefully close ChromiumHost scope.
      await Effect.runPromise(
        Effect.gen(function* () {
          const host = yield* ChromiumHost;
          const conn = yield* host.ensureStarted;
          const managed = yield* conn.createPage();
          yield* Effect.tryPromise(() => managed.page.goto(`${server.origin}/set`));
          const lsWritten = yield* Effect.tryPromise(
            () =>
              managed.page.evaluate('localStorage.getItem("isagi_ls")') as Promise<string | null>,
          );
          assert.equal(lsWritten, 'kept-across-restart');
        }).pipe(Effect.scoped, Effect.provide(makeLiveHostLayer(dataRoot, installed))),
      );

      // Run 2: brand new ChromiumHost over the SAME dataRoot reads back both!
      const readBack = await Effect.runPromise(
        Effect.gen(function* () {
          const host = yield* ChromiumHost;
          const conn = yield* host.ensureStarted;
          const managed = yield* conn.createPage();
          yield* Effect.tryPromise(() => managed.page.goto(`${server.origin}/read`));
          return yield* Effect.tryPromise(
            () =>
              managed.page.evaluate(
                '({ cookie: document.cookie, ls: localStorage.getItem("isagi_ls") })',
              ) as Promise<{ readonly cookie: string; readonly ls: string | null }>,
          );
        }).pipe(Effect.scoped, Effect.provide(makeLiveHostLayer(dataRoot, installed))),
      );

      assert.ok(readBack.cookie.includes('isagi_persist=alive'), `cookie was: ${readBack.cookie}`);
      assert.equal(readBack.ls, 'kept-across-restart');
    } finally {
      await server.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  },
);

test(
  '4. orphaned Chromium is reaped while another profile Chromium and unrelated PID survive',
  { skip: SKIP_REASON },
  async () => {
    const installed = await ensureProvisionedChromium();
    const dataRootA = mkdtempSync(join(tmpdir(), 'isagi-live-orphan-a-'));
    const dataRootB = mkdtempSync(join(tmpdir(), 'isagi-live-orphan-b-'));
    const profileA = join(
      makeTestDataDirectory(dataRootA).paths.browsersPath,
      'profiles',
      'default',
    );
    const profileB = join(
      makeTestDataDirectory(dataRootB).paths.browsersPath,
      'profiles',
      'default',
    );
    mkdirSync(profileA, { recursive: true });
    mkdirSync(profileB, { recursive: true });

    // Spawn an orphaned Chromium on profile A and another live Chromium on profile B
    const orphanA = spawn(installed.executablePath, [...buildChromiumLaunchArgs(profileA)], {
      stdio: 'ignore',
    });
    const otherB = spawn(installed.executablePath, [...buildChromiumLaunchArgs(profileB)], {
      stdio: 'ignore',
    });

    try {
      assert.ok(orphanA.pid && otherB.pid);
      // Point profile A's owner file at orphanA -> must be reaped
      writeFileSync(
        join(profileA, CHROMIUM_OWNER_FILE),
        JSON.stringify({
          pid: orphanA.pid,
          startedAt: new Date().toISOString(),
          executablePath: installed.executablePath,
        }),
      );

      await Effect.runPromise(
        Effect.gen(function* () {
          const host = yield* ChromiumHost;
          yield* host.ensureStarted;
        }).pipe(Effect.scoped, Effect.provide(makeLiveHostLayer(dataRootA, installed))),
      );

      assert.equal(isPidAlive(orphanA.pid), false, 'orphan on profile A must be reaped');
      assert.equal(isPidAlive(otherB.pid), true, 'Chromium on profile B must survive');

      // Now point profile A's owner file at otherB (different profile!) -> otherB must survive!
      writeFileSync(
        join(profileA, CHROMIUM_OWNER_FILE),
        JSON.stringify({
          pid: otherB.pid,
          startedAt: new Date().toISOString(),
          executablePath: installed.executablePath,
        }),
      );

      await Effect.runPromise(
        Effect.gen(function* () {
          const host = yield* ChromiumHost;
          yield* host.ensureStarted;
        }).pipe(Effect.scoped, Effect.provide(makeLiveHostLayer(dataRootA, installed))),
      );
      assert.equal(
        isPidAlive(otherB.pid),
        true,
        'Chromium on a different profile must NEVER be killed even if owner file names its PID',
      );
    } finally {
      try {
        orphanA.kill('SIGKILL');
      } catch {}
      try {
        otherB.kill('SIGKILL');
      } catch {}
      rmSync(dataRootA, { recursive: true, force: true });
      rmSync(dataRootB, { recursive: true, force: true });
    }
  },
);

test(
  '5. a Chromium crash marks live targets crashed, then restartTarget recreates them at lastUrl',
  { skip: SKIP_REASON },
  async () => {
    const installed = await ensureProvisionedChromium();
    const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-live-crash-'));
    const server = await startHttpServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>Recovered Page</title><h1>ok</h1>');
    });

    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* RuntimeDatabase;
          const projects = yield* ProjectRepository;
          const host = yield* ChromiumHost;
          const browser = yield* BrowserService;

          const { id: projectId } = yield* projects.createProject({
            name: 'p',
            rootPath: dataRoot,
            kind: 'folder',
          });
          yield* projects.reconcileProjectWorktrees({
            projectId,
            discovered: [{ path: dataRoot, branch: null, head: null }],
          });
          const wt = (yield* projects.listWorktrees).find(
            (candidate) => candidate.projectId === projectId,
          )!;
          const row = yield* db.transaction('seed', (conn) =>
            browser.insertInTransaction(conn, {
              worktreeId: wt.id,
              lastUrl: `${server.origin}/page`,
            }),
          );

          const errors: string[] = [];
          yield* browser.attachViewer(durableTargetId(row.id), {
            id: 'v1',
            onError: (err) => errors.push(err.code),
          });
          const conn = yield* host.ensureStarted;
          assert.ok(conn.pid);

          // Kill Chromium abruptly
          process.kill(conn.pid, 'SIGKILL');

          yield* Effect.tryPromise(() =>
            waitFor(async () => {
              const facts = await Effect.runPromise(browser.factsForSessions([row]));
              return facts[0]?.status === 'crashed';
            }),
          );
          assert.deepEqual(errors, ['chromium_crashed']);

          // Restart recreates the target at lastUrl
          const restarted = yield* browser.restartTarget(durableTargetId(row.id));
          assert.deepEqual(restarted, { restarted: true });
          const after = yield* browser.factsForSessions([row]);
          assert.equal(after[0]?.status, 'ready');
          assert.equal(after[0]?.lastUrl, `${server.origin}/page`);
        }).pipe(Effect.scoped, Effect.provide(makeLiveBrowserLayer(dataRoot, installed))),
      );
    } finally {
      await server.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  },
);

test(
  '6. file:// loads siblings, Reload shows an edit, and web pages cannot navigate to file://',
  { skip: SKIP_REASON },
  async () => {
    const installed = await ensureProvisionedChromium();
    const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-live-file-'));
    const htmlDir = mkdtempSync(join(tmpdir(), 'isagi-live-file-site-'));
    const htmlPath = join(htmlDir, 'index.html');
    const jsPath = join(htmlDir, 'sibling.js');
    writeFileSync(jsPath, 'window.siblingMarker = "loaded-v1";');
    writeFileSync(
      htmlPath,
      '<!doctype html><script src="./sibling.js"></script><div id="v">v1</div>',
    );
    const fileUrl = pathToFileURL(htmlPath).href;

    const server = await startHttpServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        `<!doctype html><a id="f" href="${fileUrl}">file</a><script>window.tryFile = () => { location.href = ${JSON.stringify(fileUrl)}; };</script>`,
      );
    });

    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const host = yield* ChromiumHost;
          const conn = yield* host.ensureStarted;
          const managed = yield* conn.createPage();

          yield* Effect.tryPromise(() => managed.page.goto(fileUrl));
          const v1 = yield* Effect.tryPromise(
            () =>
              managed.page.evaluate(
                '({ sibling: window.siblingMarker, text: document.getElementById("v")?.textContent })',
              ) as Promise<{ readonly sibling?: string; readonly text?: string | null }>,
          );
          assert.deepEqual(v1, { sibling: 'loaded-v1', text: 'v1' });

          // Edit on disk and reload -> sees v2
          writeFileSync(
            htmlPath,
            '<!doctype html><script src="./sibling.js"></script><div id="v">v2</div>',
          );
          yield* Effect.tryPromise(() => managed.page.reload());
          const v2 = yield* Effect.tryPromise(
            () =>
              managed.page.evaluate('document.getElementById("v")?.textContent') as Promise<
                string | null
              >,
          );
          assert.equal(v2, 'v2');

          // Web page attempting to navigate to file:// is blocked by Chromium
          yield* Effect.tryPromise(() => managed.page.goto(server.origin));
          yield* Effect.tryPromise(() =>
            managed.page.evaluate('try { window.tryFile(); } catch {}'),
          );
          yield* Effect.sleep(Duration.millis(250));
          assert.ok(
            managed.page.url().startsWith(server.origin),
            `web page must not navigate to file:// (got ${managed.page.url()})`,
          );
        }).pipe(Effect.scoped, Effect.provide(makeLiveHostLayer(dataRoot, installed))),
      );
    } finally {
      await server.close();
      rmSync(dataRoot, { recursive: true, force: true });
      rmSync(htmlDir, { recursive: true, force: true });
    }
  },
);

test(
  '7. scripted, noopener, and javascript: popups are discarded with no request, no leaked target, and a working opener',
  { skip: SKIP_REASON },
  async () => {
    const installed = await ensureProvisionedChromium();
    const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-live-popups-'));
    const popupHits: string[] = [];
    const server = await startHttpServer((req, res) => {
      if (req.url === '/popup') {
        popupHits.push(req.url);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><title>popup</title>');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
        <button id="scripted" style="position:fixed;left:10px;top:10px;width:120px;height:30px" onclick="window.open('/popup')">s</button>
        <a id="noopener" style="position:fixed;left:10px;top:50px;width:120px;height:30px" href="/popup" target="_blank" rel="noopener">n</a>
        <button id="js" style="position:fixed;left:10px;top:90px;width:120px;height:30px" onclick="window.open('javascript:void(0)')">j</button>
      `);
    });

    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const host = yield* ChromiumHost;
          const conn = yield* host.ensureStarted;
          const opener = yield* conn.createPage();
          yield* Effect.tryPromise(() => opener.page.goto(server.origin));

          const countPageTargets = async () => {
            const res = await conn.raw.send('Target.getTargets');
            const infos = (res.targetInfos ?? []) as Array<{ readonly type?: string }>;
            return infos.filter((t) => t.type === 'page').length;
          };
          const baselineTargets = yield* Effect.tryPromise(countPageTargets);

          // Trigger all three popup types
          yield* Effect.tryPromise(() => opener.page.click('#scripted'));
          yield* Effect.sleep(Duration.millis(400));
          yield* Effect.tryPromise(() => opener.page.click('#noopener'));
          yield* Effect.sleep(Duration.millis(400));
          yield* Effect.tryPromise(() => opener.page.click('#js'));
          yield* Effect.sleep(Duration.millis(400));

          // Zero server requests from popups
          assert.deepEqual(popupHits, [], 'discarded popups must not hit the server');

          // Zero leaked page targets
          const afterTargets = yield* Effect.tryPromise(countPageTargets);
          assert.equal(afterTargets, baselineTargets, 'no popup target may leak');

          // Opener is still alive and responsive (not wedged)
          const openerCheck = yield* Effect.tryPromise(() => opener.page.evaluate(() => 1 + 1));
          assert.equal(openerCheck, 2, 'opener must stay responsive');
        }).pipe(Effect.scoped, Effect.provide(makeLiveHostLayer(dataRoot, installed))),
      );
    } finally {
      await server.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  },
);

test(
  '8. concurrent createPage calls bind to distinct Chromium pages matching their exact targetIds',
  { skip: SKIP_REASON },
  async () => {
    const installed = await ensureProvisionedChromium();
    const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-live-concurrent-pages-'));
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const host = yield* ChromiumHost;
          const conn = yield* host.ensureStarted;
          const created = yield* Effect.all(
            [conn.createPage(), conn.createPage(), conn.createPage()],
            { concurrency: 'unbounded' },
          );
          const uniqueTargetIds = new Set(created.map((p) => p.targetId));
          const uniquePages = new Set(created.map((p) => p.page));
          assert.equal(uniqueTargetIds.size, 3, 'three distinct targetIds');
          assert.equal(uniquePages.size, 3, 'three distinct Playwright Page instances');

          // Verify each Playwright Page's actual CDP targetId matches its reported targetId
          for (const item of created) {
            const info = (yield* Effect.tryPromise(() =>
              item.cdp.send('Target.getTargetInfo'),
            )) as { readonly targetInfo?: { readonly targetId?: string } };
            assert.equal(info.targetInfo?.targetId, item.targetId);
          }
        }).pipe(Effect.scoped, Effect.provide(makeLiveHostLayer(dataRoot, installed))),
      );
    } finally {
      rmSync(dataRoot, { recursive: true, force: true });
    }
  },
);

test(
  '9. interrupting ensureStarted mid-launch leaves zero orphaned Chromium processes',
  { skip: SKIP_REASON },
  async () => {
    const installed = await ensureProvisionedChromium();
    const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-live-interrupt-launch-'));
    const profilePath = join(
      makeTestDataDirectory(dataRoot).paths.browsersPath,
      'profiles',
      'default',
    );
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const host = yield* ChromiumHost;
          const fiber = yield* Effect.forkChild(host.ensureStarted);
          // Interrupt shortly after spawn starts
          yield* Effect.sleep(Duration.millis(80));
          yield* Fiber.interrupt(fiber);
        }).pipe(Effect.scoped, Effect.provide(makeLiveHostLayer(dataRoot, installed))),
      );

      // Wait briefly and confirm no chrome-headless-shell process is still running for this profile
      await Effect.runPromise(Effect.sleep(Duration.millis(200)));
      const psOut = execFileSync('ps', ['-ax', '-o', 'command='], { encoding: 'utf8' });
      const leaked = psOut
        .split('\n')
        .filter((line) => line.includes('chrome-headless-shell') && line.includes(profilePath));
      assert.deepEqual(leaked, [], 'interrupted launch must not orphan Chromium');
    } finally {
      rmSync(dataRoot, { recursive: true, force: true });
    }
  },
);

test(
  '10. live attach/navigate do not block on hung server, stale loading keeps URL, iframe does not stick loading, and dynamic title persists',
  { skip: SKIP_REASON },
  async () => {
    const installed = await ensureProvisionedChromium();
    const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-live-nav-events-'));
    const hangingSockets: http.ServerResponse[] = [];
    const server = await startHttpServer((req, res) => {
      if (req.url === '/hang') {
        hangingSockets.push(res);
        // Never write headers or end response
        return;
      }
      if (req.url === '/frame') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><p>subframe</p>');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
        <title>Initial Title</title>
        <script>
          setTimeout(() => {
            document.title = 'Updated Dynamic Title';
            const f = document.createElement('iframe');
            f.src = '/frame';
            document.body.appendChild(f);
          }, 100);
        </script>
      `);
    });

    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* RuntimeDatabase;
          const projects = yield* ProjectRepository;
          const repo = yield* BrowserRepository;
          const browser = yield* BrowserService;

          const { id: projectId } = yield* projects.createProject({
            name: 'p',
            rootPath: dataRoot,
            kind: 'folder',
          });
          yield* projects.reconcileProjectWorktrees({
            projectId,
            discovered: [{ path: dataRoot, branch: null, head: null }],
          });
          const wt = (yield* projects.listWorktrees).find(
            (candidate) => candidate.projectId === projectId,
          )!;
          const row = yield* db.transaction('seed', (conn) =>
            browser.insertInTransaction(conn, {
              worktreeId: wt.id,
              lastUrl: `${server.origin}/a`,
            }),
          );

          // Attach returns promptly
          yield* browser.attachViewer(durableTargetId(row.id), { id: 'v1' }).pipe(
            Effect.timeoutOrElse({
              duration: Duration.seconds(5),
              orElse: () => Effect.die('attachViewer timed out'),
            }),
          );

          // Wait for dynamic title update & iframe addition
          yield* Effect.tryPromise(() =>
            waitFor(async () => {
              const updated = await Effect.runPromise(repo.findById(row.id));
              return updated?.title === 'Updated Dynamic Title';
            }),
          );
          const afterIframeFacts = yield* browser.factsForSessions([row]);
          assert.equal(
            afterIframeFacts[0]?.isLoading,
            false,
            'iframe load must not stick isLoading',
          );

          // Navigate to /hang -> returns promptly AND database/state keep /hang (never revert to /a!)
          yield* browser.navigate(durableTargetId(row.id), `${server.origin}/hang`).pipe(
            Effect.timeoutOrElse({
              duration: Duration.millis(1_000),
              orElse: () => Effect.die('navigate blocked on hanging server'),
            }),
          );
          yield* Effect.sleep(Duration.millis(500));
          assert.equal((yield* repo.findById(row.id))?.lastUrl, `${server.origin}/hang`);
          const afterHangFacts = yield* browser.factsForSessions([row]);
          assert.equal(afterHangFacts[0]?.lastUrl, `${server.origin}/hang`);
        }).pipe(Effect.scoped, Effect.provide(makeLiveBrowserLayer(dataRoot, installed))),
      );
    } finally {
      for (const res of hangingSockets) {
        try {
          res.destroy();
        } catch {}
      }
      await server.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  },
);

test(
  '11. interrupting attachViewer and restartTarget at several delays leaks zero pages and never leaves a false ready state',
  { skip: SKIP_REASON },
  async () => {
    const installed = await ensureProvisionedChromium();
    const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-live-interrupt-ops-'));

    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* RuntimeDatabase;
          const projects = yield* ProjectRepository;
          const host = yield* ChromiumHost;
          const browser = yield* BrowserService;

          const { id: projectId } = yield* projects.createProject({
            name: 'p',
            rootPath: dataRoot,
            kind: 'folder',
          });
          yield* projects.reconcileProjectWorktrees({
            projectId,
            discovered: [{ path: dataRoot, branch: null, head: null }],
          });
          const wt = (yield* projects.listWorktrees).find(
            (candidate) => candidate.projectId === projectId,
          )!;

          // Warm Chromium so interruptions hit target creation & restart directly.
          const conn = yield* host.ensureStarted;
          const countPageTargets = async () => {
            const res = await conn.raw.send('Target.getTargets');
            const infos = (res.targetInfos ?? []) as Array<{ readonly type?: string }>;
            return infos.filter((t) => t.type === 'page').length;
          };
          const baselinePages = yield* Effect.tryPromise(countPageTargets);

          // Part A: interrupt attachViewer at 0, 1, and 5 ms, then close any created sessions -> 0 leaked pages.
          const attachRows = [];
          for (const delayMs of [0, 1, 5]) {
            const row = yield* db.transaction(`seed-attach-${delayMs}`, (c) =>
              browser.insertInTransaction(c, { worktreeId: wt.id, lastUrl: null }),
            );
            attachRows.push(row);
            const fiber = yield* Effect.forkChild(
              browser.attachViewer(durableTargetId(row.id), { id: `v-${delayMs}` }),
            );
            if (delayMs > 0) {
              yield* Effect.sleep(Duration.millis(delayMs));
            }
            yield* Fiber.interrupt(fiber);
          }

          // Allow any late async Target.closeTarget cleanup to settle, then close all sessions.
          yield* browser.closeTargetsForSessions(attachRows.map((r) => r.id));
          yield* Effect.tryPromise(() =>
            waitFor(async () => (await countPageTargets()) === baselinePages, 5_000),
          );

          // Part B: interrupt restartTarget at 5, 15, 25, and 35 ms -> never projects a dead target as ready, and 0 leaked pages.
          const restartRow = yield* db.transaction('seed-restart', (c) =>
            browser.insertInTransaction(c, { worktreeId: wt.id, lastUrl: null }),
          );
          const tid = durableTargetId(restartRow.id);
          yield* browser.attachViewer(tid, { id: 'v-restart' });

          for (const delayMs of [5, 15, 25, 35]) {
            const fiber = yield* Effect.forkChild(browser.restartTarget(tid));
            yield* Effect.sleep(Duration.millis(delayMs));
            yield* Fiber.interrupt(fiber);
            yield* Effect.sleep(Duration.millis(100));

            const [facts] = yield* browser.factsForSessions([restartRow]);
            const reloadResult = yield* browser.reload(tid, false);
            if (facts?.status === 'ready') {
              assert.equal(
                reloadResult.reloaded,
                true,
                `at delay ${delayMs}ms: projected ready target must actually be alive`,
              );
            } else {
              assert.ok(
                facts?.status === 'failed' || facts?.status === 'idle',
                `at delay ${delayMs}ms: interrupted restart must leave a recoverable state (got ${facts?.status})`,
              );
            }

            // Ensure target is live again before the next delay iteration.
            if (facts?.status !== 'ready') {
              yield* browser.restartTarget(tid);
            }
          }

          yield* browser.closeTargetsForSessions([restartRow.id]);
          yield* Effect.tryPromise(() =>
            waitFor(async () => (await countPageTargets()) === baselinePages, 5_000),
          );
        }).pipe(Effect.scoped, Effect.provide(makeLiveBrowserLayer(dataRoot, installed))),
      );
    } finally {
      rmSync(dataRoot, { recursive: true, force: true });
    }
  },
);

test(
  '12. navigating away from a main-thread-busy page to a hanging server never reverts the address',
  { skip: SKIP_REASON },
  async () => {
    const installed = await ensureProvisionedChromium();
    const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-live-busy-to-hang-'));
    const hangingSockets: http.ServerResponse[] = [];
    const server = await startHttpServer((req, res) => {
      if (req.url === '/hang') {
        hangingSockets.push(res);
        return;
      }
      if (req.url === '/busy') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
          <title>Busy Page</title>
          <script>
            const end = Date.now() + 2500;
            while (Date.now() < end) {}
          </script>
        `);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>Home</title>');
    });

    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* RuntimeDatabase;
          const projects = yield* ProjectRepository;
          const repo = yield* BrowserRepository;
          const browser = yield* BrowserService;

          const { id: projectId } = yield* projects.createProject({
            name: 'p',
            rootPath: dataRoot,
            kind: 'folder',
          });
          yield* projects.reconcileProjectWorktrees({
            projectId,
            discovered: [{ path: dataRoot, branch: null, head: null }],
          });
          const wt = (yield* projects.listWorktrees).find(
            (candidate) => candidate.projectId === projectId,
          )!;

          const row = yield* db.transaction('seed-busy', (c) =>
            browser.insertInTransaction(c, {
              worktreeId: wt.id,
              lastUrl: `${server.origin}/busy`,
            }),
          );
          const tid = durableTargetId(row.id);

          yield* browser.attachViewer(tid, { id: 'v-busy' });
          // Let /busy commit and enter its 2.5s synchronous JS busy loop.
          yield* Effect.sleep(Duration.millis(250));

          // Navigate to /hang while /busy's main thread is blocked.
          yield* browser.navigate(tid, `${server.origin}/hang`);

          // Check 200 ms later (during busy loop) AND 3 s later (after busy loop finishes).
          yield* Effect.sleep(Duration.millis(200));
          const midRow = yield* repo.findById(row.id);
          const [midFacts] = yield* browser.factsForSessions([midRow!]);
          assert.equal(midRow?.lastUrl, `${server.origin}/hang`, 'DB must keep /hang during busy');
          assert.equal(
            midFacts?.lastUrl,
            `${server.origin}/hang`,
            'projected address must keep /hang during busy',
          );

          yield* Effect.sleep(Duration.millis(2800));
          const settledRow = yield* repo.findById(row.id);
          const [settledFacts] = yield* browser.factsForSessions([settledRow!]);
          assert.equal(
            settledRow?.lastUrl,
            `${server.origin}/hang`,
            'DB must keep /hang after busy settles',
          );
          assert.equal(
            settledFacts?.lastUrl,
            `${server.origin}/hang`,
            'projected address must keep /hang after busy settles',
          );
          assert.ok(
            !settledRow?.title?.startsWith('Loading '),
            `title must not contain Playwright placeholder (got ${String(settledRow?.title)})`,
          );
        }).pipe(Effect.scoped, Effect.provide(makeLiveBrowserLayer(dataRoot, installed))),
      );
    } finally {
      for (const res of hangingSockets) {
        try {
          res.destroy();
        } catch {}
      }
      await server.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  },
);

test(
  '13. navigating to a hanging server milliseconds after attach never lets the initial page commit overwrite the address or save a Loading title',
  { skip: SKIP_REASON },
  async () => {
    const installed = await ensureProvisionedChromium();
    const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-live-attach-race-'));
    const hangingSockets: http.ServerResponse[] = [];
    const server = await startHttpServer((req, res) => {
      if (req.url === '/hang') {
        hangingSockets.push(res);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>Page A</title><p>initial</p>');
    });

    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* RuntimeDatabase;
          const projects = yield* ProjectRepository;
          const repo = yield* BrowserRepository;
          const browser = yield* BrowserService;

          const { id: projectId } = yield* projects.createProject({
            name: 'p',
            rootPath: dataRoot,
            kind: 'folder',
          });
          yield* projects.reconcileProjectWorktrees({
            projectId,
            discovered: [{ path: dataRoot, branch: null, head: null }],
          });
          const wt = (yield* projects.listWorktrees).find(
            (candidate) => candidate.projectId === projectId,
          )!;

          // Repeat across 0, 1, 2, 3, and 5 ms delays (10 trials) to cover the exact in-flight commit window.
          const delays = [0, 1, 2, 3, 5, 1, 2, 3, 1, 2];
          for (let i = 0; i < delays.length; i += 1) {
            const delayMs = delays[i]!;
            const row = yield* db.transaction(`seed-race-${i}`, (c) =>
              browser.insertInTransaction(c, {
                worktreeId: wt.id,
                lastUrl: `${server.origin}/a`,
              }),
            );
            const tid = durableTargetId(row.id);
            yield* browser.attachViewer(tid, { id: `v-${i}` });
            if (delayMs > 0) {
              yield* Effect.sleep(Duration.millis(delayMs));
            }
            yield* browser.navigate(tid, `${server.origin}/hang`);
            yield* Effect.sleep(Duration.millis(400));

            const latest = yield* repo.findById(row.id);
            const [facts] = yield* browser.factsForSessions([latest!]);
            assert.equal(
              latest?.lastUrl,
              `${server.origin}/hang`,
              `trial ${i} (${delayMs}ms): DB must keep /hang`,
            );
            assert.equal(
              facts?.lastUrl,
              `${server.origin}/hang`,
              `trial ${i} (${delayMs}ms): projected address must keep /hang`,
            );
            assert.ok(
              !latest?.title?.startsWith('Loading '),
              `trial ${i} (${delayMs}ms): DB title must not be Playwright placeholder (got ${String(latest?.title)})`,
            );
            assert.ok(
              !facts?.title?.startsWith('Loading '),
              `trial ${i} (${delayMs}ms): projected title must not be Playwright placeholder (got ${String(facts?.title)})`,
            );

            yield* browser.closeTargetsForSessions([row.id]);
          }
        }).pipe(Effect.scoped, Effect.provide(makeLiveBrowserLayer(dataRoot, installed))),
      );
    } finally {
      for (const res of hangingSockets) {
        try {
          res.destroy();
        } catch {}
      }
      await server.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  },
);

test(
  '14. an old SPA calling history.pushState while a new navigation hangs never overwrites the address or title',
  { skip: SKIP_REASON },
  async () => {
    const installed = await ensureProvisionedChromium();
    const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-live-spa-pushstate-'));
    const hangingSockets: http.ServerResponse[] = [];
    const server = await startHttpServer((req, res) => {
      if (req.url === '/hang') {
        hangingSockets.push(res);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
        <title>SPA 1</title>
        <script>
          setInterval(() => {
            history.pushState(null, '', '/spa1/view');
            document.title = 'SPA 1 View';
          }, 50);
        </script>
      `);
    });

    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* RuntimeDatabase;
          const projects = yield* ProjectRepository;
          const repo = yield* BrowserRepository;
          const browser = yield* BrowserService;

          const { id: projectId } = yield* projects.createProject({
            name: 'p',
            rootPath: dataRoot,
            kind: 'folder',
          });
          yield* projects.reconcileProjectWorktrees({
            projectId,
            discovered: [{ path: dataRoot, branch: null, head: null }],
          });
          const wt = (yield* projects.listWorktrees).find(
            (candidate) => candidate.projectId === projectId,
          )!;

          const row = yield* db.transaction('seed-spa', (c) =>
            browser.insertInTransaction(c, {
              worktreeId: wt.id,
              lastUrl: `${server.origin}/spa1`,
            }),
          );
          const tid = durableTargetId(row.id);
          yield* browser.attachViewer(tid, { id: 'v-spa' });
          // Let /spa1 load and start its pushState interval.
          yield* Effect.sleep(Duration.millis(250));

          // Navigate to /hang while /spa1 keeps calling history.pushState every 50 ms.
          yield* browser.navigate(tid, `${server.origin}/hang`);
          yield* Effect.sleep(Duration.millis(500));

          const latest = yield* repo.findById(row.id);
          const [facts] = yield* browser.factsForSessions([latest!]);
          assert.equal(latest?.lastUrl, `${server.origin}/hang`, 'DB must keep /hang');
          assert.equal(
            facts?.lastUrl,
            `${server.origin}/hang`,
            'projected address must keep /hang',
          );
          assert.ok(
            !latest?.title?.startsWith('Loading '),
            `DB title must not be Playwright placeholder (got ${String(latest?.title)})`,
          );
          assert.ok(
            !facts?.title?.startsWith('Loading '),
            `projected title must not be Playwright placeholder (got ${String(facts?.title)})`,
          );
        }).pipe(Effect.scoped, Effect.provide(makeLiveBrowserLayer(dataRoot, installed))),
      );
    } finally {
      for (const res of hangingSockets) {
        try {
          res.destroy();
        } catch {}
      }
      await server.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  },
);

test(
  '15. restoring, navigating to, and reloading an address with a #fragment preserves the fragment in DB and projected state (and Back skips about:blank)',
  { skip: SKIP_REASON },
  async () => {
    const installed = await ensureProvisionedChromium();
    const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-live-fragment-'));
    const server = await startHttpServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><title>Page ${req.url ?? '/'}</title><p>${req.url ?? '/'}</p>`);
    });

    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* RuntimeDatabase;
          const projects = yield* ProjectRepository;
          const repo = yield* BrowserRepository;
          const browser = yield* BrowserService;

          const { id: projectId } = yield* projects.createProject({
            name: 'p',
            rootPath: dataRoot,
            kind: 'folder',
          });
          yield* projects.reconcileProjectWorktrees({
            projectId,
            discovered: [{ path: dataRoot, branch: null, head: null }],
          });
          const wt = (yield* projects.listWorktrees).find(
            (candidate) => candidate.projectId === projectId,
          )!;

          // 1. Restore a pane saved at /b#/settings
          const restoredUrl = `${server.origin}/b#/settings`;
          const row = yield* db.transaction('seed-fragment', (c) =>
            browser.insertInTransaction(c, { worktreeId: wt.id, lastUrl: restoredUrl }),
          );
          const tid = durableTargetId(row.id);
          yield* browser.attachViewer(tid, { id: 'v-frag' });
          yield* Effect.tryPromise(() =>
            waitFor(async () => {
              const latest = await Effect.runPromise(repo.findById(row.id));
              return latest?.title === 'Page /b';
            }),
          );
          // Wait past debounce to confirm nothing overwrites the fragment
          yield* Effect.sleep(Duration.millis(400));

          const afterRestoreRow = yield* repo.findById(row.id);
          const [afterRestoreFacts] = yield* browser.factsForSessions([afterRestoreRow!]);
          assert.equal(afterRestoreRow?.lastUrl, restoredUrl, 'DB preserves fragment on restore');
          assert.equal(
            afterRestoreFacts?.lastUrl,
            restoredUrl,
            'projected address preserves fragment on restore',
          );
          // Back is not offered on the first real page (initial about:blank is excluded)
          assert.equal(afterRestoreFacts?.canGoBack, false);
          assert.deepEqual(yield* browser.goBack(tid), { navigated: false });

          // 2. Navigate to /a#/settings
          const navUrl = `${server.origin}/a#/settings`;
          yield* browser.navigate(tid, navUrl);
          yield* Effect.tryPromise(() =>
            waitFor(async () => {
              const latest = await Effect.runPromise(repo.findById(row.id));
              return latest?.title === 'Page /a';
            }),
          );
          yield* Effect.sleep(Duration.millis(400));

          const afterNavRow = yield* repo.findById(row.id);
          const [afterNavFacts] = yield* browser.factsForSessions([afterNavRow!]);
          assert.equal(afterNavRow?.lastUrl, navUrl, 'DB preserves fragment on navigate');
          assert.equal(
            afterNavFacts?.lastUrl,
            navUrl,
            'projected address preserves fragment on navigate',
          );

          // 3. Reload /a#/settings
          assert.deepEqual(yield* browser.reload(tid, false), { reloaded: true });
          yield* Effect.sleep(Duration.millis(500));

          const afterReloadRow = yield* repo.findById(row.id);
          const [afterReloadFacts] = yield* browser.factsForSessions([afterReloadRow!]);
          assert.equal(afterReloadRow?.lastUrl, navUrl, 'DB preserves fragment on reload');
          assert.equal(
            afterReloadFacts?.lastUrl,
            navUrl,
            'projected address preserves fragment on reload',
          );
        }).pipe(Effect.scoped, Effect.provide(makeLiveBrowserLayer(dataRoot, installed))),
      );
    } finally {
      await server.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  },
);

function parseJpegDimensions(
  bytes: Uint8Array,
): { readonly width: number; readonly height: number } | null {
  if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 4 < bytes.byteLength) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = bytes[offset + 1]!;
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (offset + 9 <= bytes.byteLength) {
        const height = (bytes[offset + 5]! << 8) | bytes[offset + 6]!;
        const width = (bytes[offset + 7]! << 8) | bytes[offset + 8]!;
        return { width, height };
      }
      return null;
    }
    const len = (bytes[offset + 2]! << 8) | bytes[offset + 3]!;
    if (len < 2) return null;
    offset += 2 + len;
  }
  return null;
}

test(
  '16. Phase 3: live 2x screencast frames, freeze/thaw timer halt and restart, paused viewer keeps page frozen',
  { skip: SKIP_REASON },
  async () => {
    const installed = await ensureProvisionedChromium();
    const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-live-stream-freeze-'));
    const server = await startHttpServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html>
<head><title>Freeze Timer Test</title></head>
<body style="margin:0;background:#1e1e2e;color:#cdd6f4;font:24px sans-serif">
  <div id="ticks">0</div>
  <script>
    window.testTicks = 0;
    setInterval(() => {
      window.testTicks += 1;
      document.getElementById('ticks').textContent = String(window.testTicks);
    }, 40);
  </script>
</body>
</html>`);
    });

    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* RuntimeDatabase;
          const projects = yield* ProjectRepository;
          const events = yield* InternalEvents;
          const host = yield* ChromiumHost;
          const browser = yield* BrowserService;

          const { id: projectId } = yield* projects.createProject({
            name: 'p',
            rootPath: dataRoot,
            kind: 'folder',
          });
          yield* projects.reconcileProjectWorktrees({
            projectId,
            discovered: [{ path: dataRoot, branch: null, head: null }],
          });
          const wt = (yield* projects.listWorktrees).find(
            (candidate) => candidate.projectId === projectId,
          )!;
          yield* events.publish({
            type: 'worktree_activation_change',
            previousWorktreeId: null,
            nextWorktreeId: wt.id,
            cause: 'startup_restored',
          });
          yield* Effect.sleep(Duration.millis(50));

          const row = yield* db.transaction('seed-stream', (c) =>
            browser.insertInTransaction(c, { worktreeId: wt.id, lastUrl: `${server.origin}/` }),
          );
          const tid = durableTargetId(row.id);

          const frames: Uint8Array[] = [];
          const v1 = yield* browser.attachViewer(tid, {
            id: 'v-stream-1',
            onFrame: (frame) => {
              frames.push(frame.data);
              void Effect.runPromise(frame.ack);
            },
          });

          // Resize to 640x480 CSS -> expect exact 2x JPEG frames (1280x960)
          yield* v1.handleInput({ type: 'resize', width: 640, height: 480 });
          yield* Effect.tryPromise(() =>
            waitFor(async () =>
              frames.some((f) => {
                const dim = parseJpegDimensions(f);
                return dim !== null && dim.width === 1280 && dim.height === 960;
              }),
            ),
          );

          const conn = yield* host.ensureStarted;
          const page = conn.browser.contexts()[0]!.pages()[0]!;
          const readTicks = () =>
            Effect.tryPromise(() => page.evaluate('window.testTicks') as Promise<number>);

          // Confirm timers are running while active
          const t0 = yield* readTicks();
          yield* Effect.sleep(Duration.millis(250));
          const t1 = yield* readTicks();
          assert.ok(t1 > t0, `expected ticks to advance while active (${t0} -> ${t1})`);

          // Detach viewer and switch active worktree away -> target freezes and timers STOP
          yield* v1.detach;
          yield* events.publish({
            type: 'worktree_activation_change',
            previousWorktreeId: wt.id,
            nextWorktreeId: wt.id + 999,
            cause: 'active_context_changed',
          });
          yield* Effect.tryPromise(() =>
            waitFor(async () => {
              const facts = await Effect.runPromise(browser.factsForSessions([row]));
              return facts[0]?.status === 'frozen';
            }),
          );

          // Wait briefly for in-flight tick, then verify ticks stay frozen
          yield* Effect.sleep(Duration.millis(100));
          const frozenA = yield* readTicks();
          yield* Effect.sleep(Duration.millis(350));
          const frozenB = yield* readTicks();
          assert.equal(frozenB, frozenA, `frozen page timers must stop (${frozenA} vs ${frozenB})`);

          // Attach a PAUSED viewer -> must stay frozen and timers must remain stopped
          const vPaused = yield* browser.attachViewer(tid, { id: 'v-paused', paused: true });
          const [factsWhilePaused] = yield* browser.factsForSessions([row]);
          assert.equal(factsWhilePaused?.status, 'frozen', 'paused viewer must not thaw');
          yield* Effect.sleep(Duration.millis(250));
          const frozenC = yield* readTicks();
          assert.equal(frozenC, frozenA, 'paused viewer must keep timers halted');

          // Resume viewer -> thaws and timers restart
          yield* vPaused.setPaused(false);
          const [factsAfterThaw] = yield* browser.factsForSessions([row]);
          assert.equal(factsAfterThaw?.status, 'ready');
          yield* Effect.sleep(Duration.millis(300));
          const thawedTicks = yield* readTicks();
          assert.ok(
            thawedTicks > frozenC,
            `expected ticks to resume after thaw (${frozenC} -> ${thawedTicks})`,
          );
          yield* vPaused.detach;
        }).pipe(Effect.scoped, Effect.provide(makeLiveBrowserLayer(dataRoot, installed))),
      );
    } finally {
      await server.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  },
);

test(
  '17. Phase 3: editing commands, all clipboard paths, background refusal, 1 MiB limit, and zero permission grants',
  { skip: SKIP_REASON },
  async () => {
    const installed = await ensureProvisionedChromium();
    const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-live-clipboard-'));
    const server = await startHttpServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html>
<head><title>Clipboard & Editing</title></head>
<body style="margin:0;padding:0">
  <input id="inp" type="text" value="alpha beta" style="position:absolute;left:10px;top:10px;width:240px;height:30px" />
  <div id="stop-wrap" style="position:absolute;left:10px;top:50px">
    <input id="stop-inp" type="text" value="stopped-copy-value" style="width:200px;height:26px" />
  </div>
  <button id="btn-stop-exec" style="position:absolute;left:10px;top:90px;width:200px;height:30px">exec copy</button>
  <button id="btn-write-text" style="position:absolute;left:10px;top:130px;width:200px;height:30px">writeText</button>
  <button id="btn-oversize" style="position:absolute;left:10px;top:170px;width:200px;height:30px">oversize</button>
  <script>
    window.testResults = {};
    // Attempt a background write on load with no user gesture: must reject with NotAllowedError.
    setTimeout(async () => {
      try {
        await navigator.clipboard.writeText('bg-attempt');
        window.testResults.bg = { ok: true, name: null };
      } catch (err) {
        window.testResults.bg = { ok: false, name: err?.name ?? null };
      }
    }, 10);
    document.getElementById('stop-wrap').addEventListener('copy', (e) => {
      e.stopPropagation();
    });
    document.getElementById('btn-stop-exec').addEventListener('click', () => {
      const el = document.getElementById('stop-inp');
      el.focus();
      el.select();
      window.testResults.execOk = document.execCommand('copy');
    });
    document.getElementById('btn-write-text').addEventListener('click', async () => {
      await navigator.clipboard.writeText('writeText-button-payload');
      window.testResults.writeOk = true;
    });
    document.getElementById('btn-oversize').addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText('x'.repeat(1048577));
        window.testResults.oversize = { ok: true };
      } catch (err) {
        window.testResults.oversize = { ok: false, name: err?.name };
      }
    });
  </script>
</body>
</html>`);
    });

    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* RuntimeDatabase;
          const projects = yield* ProjectRepository;
          const host = yield* ChromiumHost;
          const browser = yield* BrowserService;

          const { id: projectId } = yield* projects.createProject({
            name: 'p',
            rootPath: dataRoot,
            kind: 'folder',
          });
          yield* projects.reconcileProjectWorktrees({
            projectId,
            discovered: [{ path: dataRoot, branch: null, head: null }],
          });
          const wt = (yield* projects.listWorktrees).find(
            (candidate) => candidate.projectId === projectId,
          )!;
          const row = yield* db.transaction('seed-cb', (c) =>
            browser.insertInTransaction(c, { worktreeId: wt.id, lastUrl: `${server.origin}/` }),
          );
          const tid = durableTargetId(row.id);

          const clipboardPushes: string[] = [];
          const viewer = yield* browser.attachViewer(tid, {
            id: 'v-cb',
            onClipboard: (text) => clipboardPushes.push(text),
          });

          yield* Effect.tryPromise(() =>
            waitFor(async () => {
              const facts = await Effect.runPromise(browser.factsForSessions([row]));
              return facts[0]?.title === 'Clipboard & Editing';
            }),
          );

          const conn = yield* host.ensureStarted;
          const page = conn.browser.contexts()[0]!.pages()[0]!;

          // 1. Background write without user activation must reject with NotAllowedError
          yield* Effect.tryPromise(() =>
            waitFor(async () => {
              const res = (await page.evaluate('window.testResults.bg')) as
                | { ok: boolean; name: string | null }
                | undefined;
              return res !== undefined;
            }),
          );
          const bgResult = yield* Effect.tryPromise(
            () =>
              page.evaluate('window.testResults.bg') as Promise<{
                ok: boolean;
                name: string | null;
              }>,
          );
          assert.equal(bgResult.ok, false);
          assert.equal(bgResult.name, 'NotAllowedError');
          assert.equal(clipboardPushes.length, 0);

          // 2. Click input, Cmd+A (selectAll), Cmd+C (copy), insertText, Cmd+Z (undo)
          const clickAt = (x: number, y: number) =>
            Effect.gen(function* () {
              yield* viewer.handleInput({
                type: 'mouse',
                action: 'down',
                x,
                y,
                button: 'left',
                buttons: 1,
                clickCount: 1,
                modifiers: 0,
              });
              yield* viewer.handleInput({
                type: 'mouse',
                action: 'up',
                x,
                y,
                button: 'left',
                buttons: 0,
                clickCount: 1,
                modifiers: 0,
              });
            });

          const cmdKey = (key: string, code: string, vk: number) =>
            Effect.gen(function* () {
              yield* viewer.handleInput({
                type: 'key',
                action: 'down',
                key,
                code,
                windowsVirtualKeyCode: vk,
                modifiers: 4, // Meta
                autoRepeat: false,
              });
              yield* viewer.handleInput({
                type: 'key',
                action: 'up',
                key,
                code,
                windowsVirtualKeyCode: vk,
                modifiers: 4,
                autoRepeat: false,
              });
            });

          yield* clickAt(60, 25);
          yield* cmdKey('a', 'KeyA', 65);
          yield* cmdKey('c', 'KeyC', 67);
          yield* Effect.tryPromise(() =>
            waitFor(async () => clipboardPushes.includes('alpha beta')),
          );

          // Cut clears the selected input value and pushes to clipboard
          yield* cmdKey('x', 'KeyX', 88);
          yield* Effect.sleep(Duration.millis(80));
          const afterCut = yield* Effect.tryPromise(
            () => page.evaluate("document.getElementById('inp').value") as Promise<string>,
          );
          assert.equal(afterCut, '');

          // insertText + undo
          yield* viewer.handleInput({ type: 'insertText', text: 'typed-via-insert' });
          const afterInsert = yield* Effect.tryPromise(
            () => page.evaluate("document.getElementById('inp').value") as Promise<string>,
          );
          assert.equal(afterInsert, 'typed-via-insert');

          yield* cmdKey('z', 'KeyZ', 90);
          yield* Effect.sleep(Duration.millis(50));
          const afterUndo = yield* Effect.tryPromise(
            () => page.evaluate("document.getElementById('inp').value") as Promise<string>,
          );
          assert.equal(afterUndo, '');

          // 3. In-page execCommand('copy') with stopPropagation() -> delivered via MessageChannel fallback
          clipboardPushes.length = 0;
          yield* clickAt(60, 105);
          yield* Effect.tryPromise(() =>
            waitFor(async () => clipboardPushes.includes('stopped-copy-value')),
          );
          assert.deepEqual(clipboardPushes, ['stopped-copy-value']);

          // 4. In-page navigator.clipboard.writeText button -> delivered via InputEvent relay
          clipboardPushes.length = 0;
          yield* clickAt(60, 145);
          yield* Effect.tryPromise(() =>
            waitFor(async () => clipboardPushes.includes('writeText-button-payload')),
          );
          assert.deepEqual(clipboardPushes, ['writeText-button-payload']);

          // 5. > 1 MiB writeText rejects with QuotaExceededError and delivers nothing
          clipboardPushes.length = 0;
          yield* clickAt(60, 185);
          yield* Effect.tryPromise(() =>
            waitFor(async () => {
              const res = (await page.evaluate('window.testResults.oversize')) as
                | { ok: boolean; name: string }
                | undefined;
              return res?.ok === false && res?.name === 'QuotaExceededError';
            }),
          );
          assert.equal(clipboardPushes.length, 0);

          yield* viewer.detach;
        }).pipe(Effect.scoped, Effect.provide(makeLiveBrowserLayer(dataRoot, installed))),
      );
    } finally {
      await server.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  },
);

test(
  '18. Phase 3: hung page deletes promptly; navigation errors persist for attach, navigate, and link click while HTTP 204 keeps the page intact',
  { skip: SKIP_REASON },
  async () => {
    const installed = await ensureProvisionedChromium();
    const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-live-hung-naverr-'));
    // Reserve and immediately close a loopback port so connections to it fail with ERR_CONNECTION_REFUSED.
    const refusedServer = await startHttpServer((_req, res) => res.end(''));
    const refusedOrigin = refusedServer.origin;
    await refusedServer.close();

    const server = await startHttpServer((req, res) => {
      if (req.url === '/no-content') {
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.url === '/link-page') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          `<!doctype html><title>Link Page</title><a id="dead" href="${refusedOrigin}/from-link" style="display:block;width:240px;height:80px;background:#333;color:#fff">Dead Link</a>`,
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>Loop Page</title><h1>ready</h1>');
    });

    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* RuntimeDatabase;
          const projects = yield* ProjectRepository;
          const host = yield* ChromiumHost;
          const browser = yield* BrowserService;

          const { id: projectId } = yield* projects.createProject({
            name: 'p',
            rootPath: dataRoot,
            kind: 'folder',
          });
          yield* projects.reconcileProjectWorktrees({
            projectId,
            discovered: [{ path: dataRoot, branch: null, head: null }],
          });
          const wt = (yield* projects.listWorktrees).find(
            (candidate) => candidate.projectId === projectId,
          )!;

          // 1a. Initial attach to a refused port surfaces ERR_CONNECTION_REFUSED and persists >= 1.2 s
          const rowRefused = yield* db.transaction('seed-refused', (c) =>
            browser.insertInTransaction(c, {
              worktreeId: wt.id,
              lastUrl: `${refusedOrigin}/down`,
            }),
          );
          const tidRefused = durableTargetId(rowRefused.id);
          const latestNavError: { current: { url: string; errorText: string } | null } = {
            current: null,
          };
          const getLatestNavError = () => latestNavError.current;
          const vRefused = yield* browser.attachViewer(tidRefused, {
            id: 'v-refused',
            onState: (s) => {
              latestNavError.current = s.navigationError;
            },
          });
          yield* Effect.tryPromise(() =>
            waitFor(
              async () =>
                getLatestNavError()?.errorText.includes('ERR_CONNECTION_REFUSED') === true,
            ),
          );
          yield* Effect.sleep(Duration.millis(1_200));
          assert.ok(
            getLatestNavError()?.errorText.includes('ERR_CONNECTION_REFUSED') === true,
            `attach navigationError was cleared after 1.2 s: ${JSON.stringify(getLatestNavError())}`,
          );

          // 1b. Navigating to a working page clears the error; HTTP 204 (ERR_ABORTED) leaves it null
          yield* browser.navigate(tidRefused, `${server.origin}/link-page`);
          yield* Effect.tryPromise(() =>
            waitFor(async () => {
              const facts = await Effect.runPromise(browser.factsForSessions([rowRefused]));
              return facts[0]?.title === 'Link Page' && facts[0]?.navigationError === null;
            }),
          );
          yield* browser.navigate(tidRefused, `${server.origin}/no-content`);
          yield* Effect.sleep(Duration.millis(400));
          assert.equal(getLatestNavError(), null, 'HTTP 204 must not set navigationError');

          // 1c. Address-bar navigate to a refused port sets ERR_CONNECTION_REFUSED and persists >= 1.2 s
          yield* browser.navigate(tidRefused, `${refusedOrigin}/via-bar`);
          yield* Effect.tryPromise(() =>
            waitFor(async () => {
              const err = getLatestNavError();
              return (
                err !== null &&
                err.errorText.includes('ERR_CONNECTION_REFUSED') &&
                err.url.includes('/via-bar')
              );
            }),
          );
          yield* Effect.sleep(Duration.millis(1_200));
          assert.ok(
            getLatestNavError()?.errorText.includes('ERR_CONNECTION_REFUSED') === true,
            `address-bar navigationError was cleared after 1.2 s: ${JSON.stringify(getLatestNavError())}`,
          );

          // 1d. Clicking a link to a refused port sets ERR_CONNECTION_REFUSED and persists >= 1.2 s
          yield* browser.navigate(tidRefused, `${server.origin}/link-page`);
          yield* Effect.tryPromise(() =>
            waitFor(async () => {
              const facts = await Effect.runPromise(browser.factsForSessions([rowRefused]));
              return facts[0]?.title === 'Link Page' && getLatestNavError() === null;
            }),
          );
          yield* vRefused.handleInput({
            type: 'mouse',
            action: 'down',
            x: 40,
            y: 40,
            button: 'left',
            buttons: 1,
            clickCount: 1,
            modifiers: 0,
          });
          yield* vRefused.handleInput({
            type: 'mouse',
            action: 'up',
            x: 40,
            y: 40,
            button: 'left',
            buttons: 0,
            clickCount: 1,
            modifiers: 0,
          });
          yield* Effect.tryPromise(() =>
            waitFor(async () => {
              const err = getLatestNavError();
              return (
                err !== null &&
                err.errorText.includes('ERR_CONNECTION_REFUSED') &&
                err.url.includes('/from-link')
              );
            }),
          );
          yield* Effect.sleep(Duration.millis(1_200));
          assert.ok(
            getLatestNavError()?.errorText.includes('ERR_CONNECTION_REFUSED') === true,
            `link-click navigationError was cleared after 1.2 s: ${JSON.stringify(getLatestNavError())}`,
          );

          yield* vRefused.detach;
          yield* browser.closeTargetsForSessions([rowRefused.id]);

          // 2. Hung page (`for(;;){}`) with resize sent still deletes promptly
          const rowHung = yield* db.transaction('seed-hung', (c) =>
            browser.insertInTransaction(c, {
              worktreeId: wt.id,
              lastUrl: `${server.origin}/loop`,
            }),
          );
          const tidHung = durableTargetId(rowHung.id);
          const vHung = yield* browser.attachViewer(tidHung, { id: 'v-hung' });
          yield* Effect.tryPromise(() =>
            waitFor(async () => {
              const facts = await Effect.runPromise(browser.factsForSessions([rowHung]));
              return facts[0]?.title === 'Loop Page';
            }),
          );
          const conn = yield* host.ensureStarted;
          const page = conn.browser.contexts()[0]!.pages()[0]!;
          // Trigger an infinite loop in the page's main thread
          void page.evaluate('setTimeout(() => { for (;;) {} }, 0)').catch(() => {});
          yield* Effect.sleep(Duration.millis(80));
          // Send a resize (100 ms debounce) and wait for `setViewport` to be in flight on the hung page
          yield* vHung.handleInput({ type: 'resize', width: 700, height: 500 });
          yield* Effect.sleep(Duration.millis(180));

          const startDelete = performance.now();
          yield* browser.closeTargetsForSessions([rowHung.id]);
          const deleteElapsedMs = performance.now() - startDelete;
          assert.ok(
            deleteElapsedMs < 2_500,
            `deleting hung browser target took too long: ${deleteElapsedMs.toFixed(1)} ms`,
          );
        }).pipe(Effect.scoped, Effect.provide(makeLiveBrowserLayer(dataRoot, installed))),
      );
    } finally {
      await server.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  },
);

test(
  '19. Phase 3: idle static page goes quiet (no screenshot loop) and joining/resuming viewers still receive an initial frame',
  { skip: SKIP_REASON },
  async () => {
    const installed = await ensureProvisionedChromium();
    const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-live-idle-quiet-'));
    const server = await startHttpServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>Static Quiet</title><h1>Static heading only</h1>');
    });

    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* RuntimeDatabase;
          const projects = yield* ProjectRepository;
          const browser = yield* BrowserService;

          const { id: projectId } = yield* projects.createProject({
            name: 'p',
            rootPath: dataRoot,
            kind: 'folder',
          });
          yield* projects.reconcileProjectWorktrees({
            projectId,
            discovered: [{ path: dataRoot, branch: null, head: null }],
          });
          const wt = (yield* projects.listWorktrees).find(
            (candidate) => candidate.projectId === projectId,
          )!;
          const row = yield* db.transaction('seed-static', (c) =>
            browser.insertInTransaction(c, {
              worktreeId: wt.id,
              lastUrl: `${server.origin}/`,
            }),
          );
          const tid = durableTargetId(row.id);

          const v1Frames: number[] = [];
          const v1 = yield* browser.attachViewer(tid, {
            id: 'v-static-1',
            onFrame: (f) => {
              v1Frames.push(f.data.byteLength);
              void Effect.runPromise(f.ack);
            },
          });

          yield* Effect.tryPromise(() =>
            waitFor(async () => {
              const facts = await Effect.runPromise(browser.factsForSessions([row]));
              return facts[0]?.title === 'Static Quiet' && v1Frames.length > 0;
            }),
          );

          // Let the 200 ms settle still finish, then verify the quiet window sends 0 frames.
          yield* Effect.sleep(Duration.millis(700));
          const countBeforeQuiet = v1Frames.length;
          yield* Effect.sleep(Duration.millis(1_500));
          const framesDuringQuiet = v1Frames.length - countBeforeQuiet;
          assert.equal(
            framesDuringQuiet,
            0,
            `expected idle static page to send 0 frames during 1.5 s quiet window, got ${framesDuringQuiet}`,
          );

          // A second viewer of the same size joining over the quiet static page immediately gets a frame.
          const v2Frames: number[] = [];
          const v2 = yield* browser.attachViewer(tid, {
            id: 'v-static-2',
            onFrame: (f) => {
              v2Frames.push(f.data.byteLength);
              void Effect.runPromise(f.ack);
            },
          });
          yield* Effect.tryPromise(() => waitFor(async () => v2Frames.length > 0));

          // Pausing and resuming v1 over the quiet static page also delivers a frame immediately.
          yield* v1.setPaused(true);
          const countBeforeResume = v1Frames.length;
          yield* v1.setPaused(false);
          yield* Effect.tryPromise(() => waitFor(async () => v1Frames.length > countBeforeResume));

          yield* v2.detach;
          yield* v1.detach;
        }).pipe(Effect.scoped, Effect.provide(makeLiveBrowserLayer(dataRoot, installed))),
      );
    } finally {
      await server.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  },
);

/** A live page in a fresh worktree, with one viewer collecting frame sizes and states. */
const openLivePage = Effect.fn(function* (dataRoot: string, url: string) {
  const db = yield* RuntimeDatabase;
  const projects = yield* ProjectRepository;
  const browser = yield* BrowserService;
  const host = yield* ChromiumHost;
  const { id: projectId } = yield* projects.createProject({
    name: 'p',
    rootPath: dataRoot,
    kind: 'folder',
  });
  yield* projects.reconcileProjectWorktrees({
    projectId,
    discovered: [{ path: dataRoot, branch: null, head: null }],
  });
  const worktree = (yield* projects.listWorktrees).find(
    (candidate) => candidate.projectId === projectId,
  )!;
  const row = yield* db.transaction('seed-live-page', (tx) =>
    browser.insertInTransaction(tx, { worktreeId: worktree.id, lastUrl: url }),
  );
  const targetId = durableTargetId(row.id);
  const sizes: string[] = [];
  const states: BrowserLiveState[] = [];
  const viewer = yield* browser.attachViewer(targetId, {
    id: 'viewer',
    onFrame: (frame) => {
      const size = parseJpegDimensions(frame.data);
      sizes.push(size ? `${size.width}x${size.height}` : 'unreadable');
      void Effect.runPromise(frame.ack);
    },
    onState: (state) => states.push(state),
  });
  yield* Effect.tryPromise(() =>
    waitFor(() => sizes.length > 0 && states.at(-1)?.title === 'Page'),
  );
  const page = (yield* host.ensureStarted).browser
    .contexts()[0]!
    .pages()
    .find((candidate) => candidate.url().startsWith(url))!;
  assert.ok(page, 'the live page');
  const evaluate = <T>(expression: string) =>
    Effect.tryPromise(() => page.evaluate(expression) as Promise<T>);
  return { browser, targetId, viewer, sizes, states, evaluate };
});

test(
  '20. Phase 4: device presets render exact 2x frames, rotate, resize, emulate touch and reset',
  { skip: SKIP_REASON },
  async () => {
    const installed = await ensureProvisionedChromium();
    const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-live-presets-'));
    const server = await startHttpServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        '<!doctype html><meta name="viewport" content="width=device-width"><title>Page</title><button style="width:100px;height:100px" onclick="window.clicked=event.pointerType">x</button>',
      );
    });
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const live = yield* openLivePage(dataRoot, `${server.origin}/`);
          const facts = () =>
            live.evaluate<unknown>(
              '[innerWidth, innerHeight, devicePixelRatio, navigator.maxTouchPoints > 0, screen.orientation.type]',
            );
          // A resize during a still capture is undone and then applied again, so wait for it to settle.
          const settlesAt = (expected: readonly unknown[]) =>
            Effect.tryPromise(() =>
              waitFor(async () => isDeepStrictEqual(await Effect.runPromise(facts()), expected)),
            );
          const framed = (size: string) =>
            Effect.tryPromise(() => waitFor(() => live.sizes.at(-1) === size));
          yield* live.viewer.handleInput({ type: 'resize', width: 700, height: 500 });
          yield* framed('1400x1000');

          const set = (
            presetId: 'responsive' | 'mobile_standard' | 'tablet_large',
            orientation: 'portrait' | 'landscape',
            width: number | null = null,
            height: number | null = null,
          ) =>
            live.browser.setDevicePreset(live.targetId, { presetId, orientation, width, height });

          yield* set('mobile_standard', 'portrait');
          yield* framed('780x1688');
          yield* settlesAt([390, 844, 2, true, 'portrait-primary']);

          // Clicks stay mouse events, so they arrive promptly.
          for (const action of ['down', 'up'] as const)
            yield* live.viewer.handleInput({
              type: 'mouse',
              action,
              x: 50,
              y: 50,
              button: 'left',
              buttons: action === 'down' ? 1 : 0,
              clickCount: 1,
              modifiers: 0,
            });
          yield* Effect.tryPromise(() =>
            waitFor(
              async () => (await Effect.runPromise(live.evaluate('window.clicked'))) === 'mouse',
            ),
          );

          yield* set('mobile_standard', 'landscape');
          yield* framed('1688x780');
          yield* settlesAt([844, 390, 2, true, 'landscape-primary']);

          yield* set('tablet_large', 'portrait', 601, 777);
          yield* framed('1202x1554');
          yield* settlesAt([601, 777, 2, true, 'portrait-primary']);

          // A cap from a small viewer leaves the device at full resolution.
          yield* live.viewer.setFrameCap(300, 300);
          live.sizes.length = 0;
          yield* live.evaluate("document.body.style.background = 'red'");
          yield* Effect.tryPromise(() => waitFor(() => live.sizes.length > 0));
          assert.deepEqual([...new Set(live.sizes)], ['1202x1554']);
          yield* live.viewer.setFrameCap(4_000, 4_000);

          // A sharp still is captured 200 ms after motion. A size chosen while one is being taken has to stick.
          for (let round = 0; round < 12; round += 1) {
            yield* set('mobile_standard', round % 2 === 0 ? 'landscape' : 'portrait');
            yield* Effect.sleep(Duration.millis(200 + round * 5));
            yield* set('tablet_large', 'portrait', 601, 777);
            yield* framed('1202x1554');
            yield* Effect.sleep(Duration.millis(400));
            assert.deepEqual(yield* facts(), [601, 777, 2, true, 'portrait-primary']);
            assert.equal(live.sizes.at(-1), '1202x1554');
          }

          yield* set('responsive', 'portrait');
          yield* framed('1400x1000');
          yield* Effect.tryPromise(() =>
            waitFor(async () => {
              const after = (await Effect.runPromise(facts())) as unknown[];
              return isDeepStrictEqual(after.slice(0, 4), [700, 500, 2, false]);
            }),
          );
          yield* live.viewer.detach;
        }).pipe(Effect.scoped, Effect.provide(makeLiveBrowserLayer(dataRoot, installed))),
      );
    } finally {
      await server.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  },
);

test(
  '20b. choosing a device reloads the page with its identity, popups inherit it, and forms and navigations in flight survive',
  { skip: SKIP_REASON },
  async () => {
    const installed = await ensureProvisionedChromium();
    const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-live-device-'));
    const requests: { readonly line: string; readonly device: string }[] = [];
    let releaseSlow: (() => void) | null = null;
    const server = await startHttpServer((req, res) => {
      if (req.url === '/favicon.ico') return void res.writeHead(404).end();
      const userAgent = req.headers['user-agent'] ?? '';
      const device = !userAgent.includes('Android')
        ? 'desktop'
        : userAgent.includes('Mobile')
          ? 'phone'
          : 'tablet';
      assert.equal(req.headers['sec-ch-ua-mobile'], device === 'phone' ? '?1' : '?0');
      assert.equal(req.headers['sec-ch-ua-platform'] === '"Android"', device !== 'desktop');
      requests.push({ line: `${req.method} ${req.url}`, device });
      if (req.url === '/empty') return void res.writeHead(204).end();
      const respond = () => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          `<!doctype html><meta name="viewport" content="width=device-width"><title>Page</title><script>window.served=${JSON.stringify(`${device} ${req.url}`)}</script><form method="post" action="/result"></form><button style="position:fixed;left:0;top:0;width:100px;height:100px" onclick="window.open('/popup')">x</button>`,
        );
      };
      if (req.url === '/slow') releaseSlow = respond;
      else respond();
    });
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const live = yield* openLivePage(dataRoot, `${server.origin}/`);
          const host = yield* ChromiumHost;
          const until = (check: () => boolean | Promise<boolean>) =>
            Effect.tryPromise(() => waitFor(async () => check()));
          const served = (expected: string) =>
            until(() =>
              Effect.runPromise(live.evaluate<string>('window.served')).then(
                (value) => value === expected,
                () => false,
              ),
            );
          const set = (
            presetId: BrowserLiveState['viewport']['presetId'],
            targetId = live.targetId,
          ) =>
            live.browser.setDevicePreset(targetId, {
              presetId,
              orientation: 'portrait',
              width: null,
              height: null,
            });
          const quiet = Effect.sleep(Duration.millis(500));
          const lines = () => requests.splice(0).map(({ line, device }) => `${device} ${line}`);
          lines();

          yield* set('mobile_standard');
          yield* served('phone /');
          assert.deepEqual(
            yield* live.evaluate(
              "[navigator.userAgentData.mobile, navigator.userAgentData.platform, navigator.platform, 'ontouchstart' in window]",
            ),
            [true, 'Android', 'Linux armv81', true],
          );
          yield* set('mobile_compact');
          yield* quiet;
          assert.deepEqual(lines(), ['phone GET /'], 'another phone does not reload');
          yield* set('tablet_standard');
          yield* served('tablet /');
          yield* set('responsive');
          yield* served('desktop /');
          assert.equal(yield* live.evaluate("navigator.platform.startsWith('Linux arm')"), false);
          lines();

          // The latest choice wins however soon it follows another, even over a reload already sent.
          for (const gap of [0, 0, 1, 3, 10, 20]) {
            yield* set('mobile_standard');
            if (gap > 0) yield* Effect.sleep(Duration.millis(gap));
            yield* set('responsive');
            yield* quiet;
            assert.equal(yield* live.evaluate('window.served'), 'desktop /', `gap ${gap}`);
          }

          // Back takes the desktop page from the cache, so it is fetched again as a phone, once.
          yield* live.browser.navigate(live.targetId, `${server.origin}/next`);
          yield* served('desktop /next');
          yield* set('mobile_standard');
          yield* served('phone /next');
          lines();
          yield* live.browser.goBack(live.targetId);
          yield* served('phone /');
          yield* quiet;
          assert.deepEqual(lines(), ['phone GET /']);
          yield* live.browser.goForward(live.targetId);
          yield* served('phone /next');
          yield* quiet;
          assert.deepEqual(lines(), [], 'the phone page comes from the cache');
          yield* set('responsive');
          yield* served('desktop /next');
          yield* live.browser.navigate(live.targetId, `${server.origin}/`);
          yield* served('desktop /');
          lines();

          // The page a form answered with is kept, going back to it included.
          yield* live.evaluate('document.forms[0].submit()');
          yield* served('desktop /result');
          yield* set('mobile_standard');
          yield* quiet;
          assert.deepEqual(lines(), ['desktop POST /result']);
          yield* live.browser.navigate(live.targetId, `${server.origin}/next`);
          yield* served('phone /next');
          yield* live.browser.goBack(live.targetId);
          yield* served('desktop /result');
          lines();
          yield* set('responsive');
          yield* quiet;
          assert.deepEqual(lines(), []);

          // A link on its way arrives, then reloads as the new device.
          yield* live.browser.navigate(live.targetId, `${server.origin}/`);
          yield* served('desktop /');
          yield* live.evaluate("void (location.href = '/slow')");
          yield* until(() => releaseSlow !== null);
          yield* set('mobile_standard');
          yield* quiet;
          releaseSlow!();
          releaseSlow = null;
          yield* until(() => releaseSlow !== null);
          releaseSlow!();
          yield* served('phone /slow');
          assert.deepEqual(lines().slice(-2), ['desktop GET /slow', 'phone GET /slow']);

          // A navigation that leaves the page in place does not hold back later changes.
          yield* live.evaluate("void (location.href = '/empty')");
          yield* until(() => requests.some(({ line }) => line === 'GET /empty'));
          yield* quiet;
          yield* live.browser.navigate(live.targetId, `${server.origin}/`);
          yield* served('phone /');
          yield* live.evaluate("void (location.href = '/empty')");
          yield* quiet;
          yield* set('responsive');
          yield* served('desktop /');
          yield* set('mobile_standard');
          yield* served('phone /');
          lines();

          // A popup is the same device, and can change like any other page.
          const popups: PopupEvent[] = [];
          yield* live.browser.popupEvents.pipe(
            Stream.runForEach((event) => Effect.sync(() => popups.push(event))),
            Effect.forkScoped,
          );
          yield* Effect.sleep(Duration.millis(50));
          for (const action of ['down', 'up'] as const)
            yield* live.viewer.handleInput({
              type: 'mouse',
              action,
              x: 50,
              y: 50,
              button: 'left',
              buttons: action === 'down' ? 1 : 0,
              clickCount: 1,
              modifiers: 0,
            });
          yield* until(() => popups.length > 0);
          const ready = popups[0]!;
          assert.ok(ready.kind === 'popup_ready');
          assert.deepEqual(lines(), ['phone GET /popup']);
          const popupPage = (yield* host.ensureStarted).browser
            .contexts()[0]!
            .pages()
            .find((page) => page.url().endsWith('/popup'))!;
          assert.deepEqual(
            yield* Effect.tryPromise(() =>
              popupPage.evaluate('[innerWidth, navigator.maxTouchPoints > 0]'),
            ),
            [390, true],
          );
          const db = yield* RuntimeDatabase;
          const projects = yield* ProjectRepository;
          const worktree = (yield* projects.listWorktrees)[0]!;
          const row = yield* db.transaction('seed-popup', (tx) =>
            live.browser.insertInTransaction(tx, {
              worktreeId: worktree.id,
              lastUrl: `${server.origin}/popup`,
            }),
          );
          yield* live.browser.rebindEphemeralToDurable(ready.ephemeralTargetId, row);
          yield* set('responsive', durableTargetId(row.id));
          yield* until(() => requests.length > 0);
          yield* quiet;
          assert.deepEqual(lines(), ['desktop GET /popup']);
          assert.deepEqual(
            yield* Effect.tryPromise(() =>
              popupPage.evaluate('[window.served, navigator.maxTouchPoints > 0]'),
            ),
            ['desktop /popup', false],
          );
          yield* live.viewer.detach;
        }).pipe(Effect.scoped, Effect.provide(makeLiveBrowserLayer(dataRoot, installed))),
      );
    } finally {
      await server.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  },
);

/** A DevTools client on a page socket, speaking raw CDP as the docked frontend does. */
async function connectDevTools(url: string) {
  const socket = new WebSocket(url);
  await new Promise<void>((resolve, reject) => {
    socket.onopen = () => resolve();
    socket.onerror = () => reject(new Error('The DevTools socket was refused'));
  });
  let lastId = 0;
  const pending = new Map<number, (value: Record<string, unknown>) => void>();
  const events: string[] = [];
  socket.onmessage = (message) => {
    const data = JSON.parse(String(message.data)) as {
      id?: number;
      method?: string;
      result?: Record<string, unknown>;
    };
    if (data.id !== undefined) pending.get(data.id)?.(data.result ?? {});
    else if (data.method) events.push(data.method);
  };
  return {
    events,
    send: (method: string, params: object = {}) =>
      new Promise<Record<string, unknown>>((resolve) => {
        const id = ++lastId;
        pending.set(id, resolve);
        socket.send(JSON.stringify({ id, method, params }));
      }),
    close: () => socket.close(),
  };
}

test(
  '21. Phase 4: DevTools reaches only the live page through the runtime, edits what the pane shows, and pauses are reported and released',
  { skip: SKIP_REASON },
  async () => {
    const installed = await ensureProvisionedChromium();
    const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-live-devtools-'));
    const server = await startHttpServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        '<!doctype html><title>Page</title><h1>before</h1><script>window.ticks=0;setInterval(()=>{window.ticks+=1},20);window.stop=()=>{debugger;window.ran=(window.ran||0)+1}</script>',
      );
    });
    const fastify = Fastify({ logger: false });
    installAllowedOrigins(fastify, []);
    await fastify.register(websocket, { options: { perMessageDeflate: false } });
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const services = yield* Effect.context<BrowserService | ChromiumHost>();
          registerDevToolsProxy(fastify, {
            runPromise: (effect) => Effect.runPromise(Effect.provide(effect, services)),
            runFork: (effect) => {
              void Effect.runPromise(Effect.provide(effect, services)).catch(() => {});
            },
          });
          yield* Effect.tryPromise(() => fastify.listen({ host: '127.0.0.1', port: 0 }));
          const address = fastify.server.address();
          const authority = `127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
          const live = yield* openLivePage(dataRoot, `${server.origin}/`);
          const cdpTargetId = live.states.at(-1)!.devToolsTargetId!;
          const pageSocket = `ws://${authority}/devtools/page/${cdpTargetId}`;
          const paused = (value: boolean) =>
            Effect.tryPromise(() => waitFor(() => live.states.at(-1)?.debuggerPaused === value));

          // The pinned build serves the frontend through the proxy, and nothing that controls it.
          const app = yield* Effect.tryPromise(() =>
            fetch(`http://${authority}/devtools/devtools_app.html`),
          );
          assert.equal(app.status, 200);
          assert.equal(app.headers.get('content-security-policy'), "frame-ancestors 'self'");
          assert.match(yield* Effect.tryPromise(() => app.text()), /<html/u);
          for (const path of ['json/version', 'inspector.html', '%2e%2e/json/version']) {
            const refused = yield* Effect.tryPromise(() =>
              fetch(`http://${authority}/devtools/${path}`),
            );
            assert.ok(refused.status >= 400, path);
          }
          yield* Effect.tryPromise(() =>
            assert.rejects(connectDevTools(`ws://${authority}/devtools/page/${'0'.repeat(32)}`)),
          );

          // An edit made in DevTools is an edit to the page the pane shows.
          let tools = yield* Effect.tryPromise(() => connectDevTools(pageSocket));
          live.sizes.length = 0;
          yield* Effect.tryPromise(async () => {
            const { root } = (await tools.send('DOM.getDocument')) as { root: { nodeId: number } };
            const { nodeId } = (await tools.send('DOM.querySelector', {
              nodeId: root.nodeId,
              selector: 'h1',
            })) as { nodeId: number };
            await tools.send('DOM.setOuterHTML', { nodeId, outerHTML: '<h1>after</h1>' });
          });
          assert.equal(yield* live.evaluate("document.querySelector('h1').textContent"), 'after');
          yield* Effect.tryPromise(() => waitFor(() => live.sizes.length > 0));

          // Pause and resume, as DevTools does it.
          const stop = () =>
            Effect.tryPromise(() =>
              tools.send('Runtime.evaluate', { expression: 'setTimeout(stop, 0)' }),
            );
          yield* Effect.tryPromise(() => tools.send('Debugger.enable'));
          yield* stop();
          yield* paused(true);
          // DevTools hears of it on its own socket, which may be a moment behind the pane's.
          yield* Effect.tryPromise(() => waitFor(() => tools.events.includes('Debugger.paused')));

          // Neither clicks nor Reload may hang a request while the page is stopped.
          const startedAt = Date.now();
          yield* live.viewer.handleInput({
            type: 'mouse',
            action: 'down',
            x: 5,
            y: 5,
            button: 'left',
            buttons: 1,
            clickCount: 1,
            modifiers: 0,
          });
          assert.ok(Date.now() - startedAt < 3_500, 'input gives up on a stopped page');
          yield* Effect.tryPromise(() => tools.send('Debugger.resume'));
          yield* paused(false);
          assert.equal(yield* live.evaluate('window.ran'), 1);

          // Closing DevTools while stopped lets the page run again.
          yield* stop();
          yield* paused(true);
          tools.close();
          yield* paused(false);
          yield* Effect.tryPromise(() =>
            waitFor(async () => (await Effect.runPromise(live.evaluate('window.ran'))) === 2),
          );

          // A second DevTools joins a stopped page before the first one leaves, as a reload of the docked frame can.
          // Whatever Chromium decides then, the pane, the page and the DevTools that is left must agree.
          tools = yield* Effect.tryPromise(() => connectDevTools(pageSocket));
          yield* Effect.tryPromise(() => tools.send('Debugger.enable'));
          yield* stop();
          yield* paused(true);
          const second = yield* Effect.tryPromise(() => connectDevTools(pageSocket));
          yield* Effect.tryPromise(() => second.send('Debugger.enable'));
          yield* Effect.tryPromise(() => waitFor(() => second.events.includes('Debugger.paused')));
          tools.close();
          yield* Effect.sleep('500 millis');
          const stillPaused = live.states.at(-1)!.debuggerPaused;
          assert.equal(!second.events.includes('Debugger.resumed'), stillPaused);
          if (stillPaused) yield* Effect.tryPromise(() => second.send('Debugger.resume'));
          yield* paused(false);
          yield* Effect.tryPromise(() =>
            waitFor(async () => (await Effect.runPromise(live.evaluate('window.ran'))) === 3),
          );
          second.close();

          // "Deactivate breakpoints" in DevTools holds: the runtime's own watch adds none.
          tools = yield* Effect.tryPromise(() => connectDevTools(pageSocket));
          yield* Effect.tryPromise(() => tools.send('Debugger.enable'));
          yield* Effect.tryPromise(() =>
            tools.send('Debugger.setBreakpointsActive', { active: false }),
          );
          yield* stop();
          yield* Effect.tryPromise(() =>
            waitFor(async () => (await Effect.runPromise(live.evaluate('window.ran'))) === 4),
          );
          assert.equal(live.states.at(-1)!.debuggerPaused, false);

          // Reload while stopped finishes with the page usable.
          yield* Effect.tryPromise(() =>
            tools.send('Debugger.setBreakpointsActive', { active: true }),
          );
          yield* stop();
          yield* paused(true);
          const reloadStartedAt = Date.now();
          yield* live.browser.reload(live.targetId, false);
          assert.ok(
            Date.now() - reloadStartedAt < 5_000,
            'Reload answers while the page is stopped',
          );
          yield* paused(false);
          yield* Effect.tryPromise(() =>
            waitFor(async () => await Effect.runPromise(live.evaluate('window.ran === undefined'))),
          );

          // Restarting the page ends the old window's socket.
          yield* live.browser.restartTarget(live.targetId);
          yield* Effect.tryPromise(() => assert.rejects(connectDevTools(pageSocket)));
          tools.close();
          yield* live.viewer.detach;
          yield* Effect.tryPromise(() => fastify.close());
        }).pipe(Effect.scoped, Effect.provide(makeLiveBrowserLayer(dataRoot, installed))),
      );
    } finally {
      await fastify.close();
      await server.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  },
);

function makeLiveBrowserWithSurfacesLayer(
  dataRoot: string,
  installed: ResolvedTool,
  options?: { readonly agentLeaseMs?: number },
) {
  const dataDir = makeTestDataDirectory(dataRoot);
  mkdirSync(dataDir.paths.browsersPath, { recursive: true });
  const dirLayer = Layer.succeed(DataDirectory, dataDir);
  const database = RuntimeDatabase.layer.pipe(Layer.provide(dirLayer));
  const projects = ProjectRepository.layer.pipe(Layer.provide(database));
  const events = InternalEvents.layer;
  const runtimeEvents = RuntimeEvents.layer;
  const host = ChromiumHost.layer.pipe(
    Layer.provide(dirLayer),
    Layer.provide(readyToolProvisioningLayer({ chromium: installed })),
  );
  const driver = BrowserTargetDriver.layerNoDeps.pipe(Layer.provide(host));
  const downloadsStore = BrowserDownloadsStore.layer.pipe(Layer.provide(dirLayer));
  const browserRepo = BrowserRepository.layer.pipe(Layer.provide(database));
  const browserService = (
    options?.agentLeaseMs !== undefined
      ? BrowserService.layerNoDepsWith({ agentLeaseMs: options.agentLeaseMs })
      : BrowserService.layerNoDeps
  ).pipe(
    Layer.provide(browserRepo),
    Layer.provide(driver),
    Layer.provide(downloadsStore),
    Layer.provide(events),
  );
  const envDeletion = CompositeEnvironmentDeletion.pipe(
    Layer.provide(database),
    Layer.provide(browserService),
    Layer.provide(events),
    Layer.provide(runtimeEvents),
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
    Layer.provide(envDeletion),
    Layer.provide(surfaceRepo),
    Layer.provide(browserService),
    Layer.provide(events),
    Layer.provide(EntityLock.layer),
    Layer.provide(
      Layer.succeed(AgentSessionService, {
        holdControllers: () => Effect.void,
        releaseControllers: () => Effect.void,
      } as never),
    ),
    Layer.provide(Layer.succeed(TerminalSessionService, {} as never)),
    Layer.provide(
      Layer.succeed(EditorContextService, {
        readinessFor: () => Effect.succeed(new Map()),
      } as never),
    ),
    Layer.provide(
      Layer.succeed(ControllerRegistry, {
        terminateAll: () => Effect.void,
      } as never),
    ),
    Layer.provide(Layer.succeed(FluidcastSessions, {} as never)),
    Layer.provide(
      Layer.succeed(PtyService, {
        terminate: () => Effect.void,
        terminateMany: () => Effect.void,
      } as never),
    ),
    Layer.provide(
      Layer.succeed(SessionLifecycle, {
        terminateProcesses: () => Effect.void,
      } as never),
    ),
    Layer.provide(Layer.succeed(CliAccess, {} as never)),
    Layer.provide(RuntimeConfig.layer.pipe(Layer.provide(dirLayer))),
  );
  const base = Layer.mergeAll(
    database,
    projects,
    events,
    runtimeEvents,
    host,
    downloadsStore,
    browserRepo,
    browserService,
    surfaceRepo,
    surfaceService,
  ).pipe(
    Layer.provideMerge(dirLayer),
    Layer.provideMerge(Layer.succeed(CliEntry, { path: '/tmp/isagi-test-cli.js' })),
  );
  return Layer.provideMerge(PopupSurfacesLayer, base);
}

async function countOpenChromiumPages(host: ChromiumHost['Service']): Promise<number> {
  const conn = await Effect.runPromise(host.currentConnection);
  if (!conn) return 0;
  const result = (await conn.raw.send('Target.getTargets')) as {
    readonly targetInfos?: readonly { readonly type?: string; readonly url?: string }[];
  };
  return (result.targetInfos ?? []).filter(
    (info) => info.type === 'page' && info.url !== 'about:blank',
  ).length;
}

test(
  '22. Phase 5: <select> bridge, all four dialog types, non-deadlocking alert click, late viewer replay, and concurrent pane isolation',
  { skip: SKIP_REASON },
  async () => {
    const installed = await ensureProvisionedChromium();
    const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-chromium-bridges-'));
    const server = await startHttpServer((req, res) => {
      if (req.url === '/other') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<title>Other</title><div id="ok">other-page</div>');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><html><head><title>BridgesReady</title></head><body style="margin:0;padding:0">
        <select id="sel" style="position:fixed;left:20px;top:20px;width:160px;height:32px">
          <option value="a">Alpha</option>
          <option value="b">Beta</option>
          <option value="c" disabled>Gamma</option>
        </select>
        <div id="sel-log">none</div>
        <button id="btn-alert" style="position:fixed;left:20px;top:80px;width:120px;height:32px" onclick="alert('hello-alert');window.afterAlert=1">Alert</button>
        <button id="btn-confirm" style="position:fixed;left:20px;top:130px;width:120px;height:32px" onclick="window.confirmResult=confirm('are-you-sure')">Confirm</button>
        <button id="btn-prompt" style="position:fixed;left:20px;top:180px;width:120px;height:32px" onclick="window.promptResult=prompt('enter-name','Ada')">Prompt</button>
        <script>
          const sel = document.getElementById('sel');
          sel.addEventListener('change', () => {
            document.getElementById('sel-log').textContent = sel.value;
          });
          window.enableBeforeUnload = () => {
            window.addEventListener('beforeunload', (e) => {
              e.preventDefault();
              e.returnValue = '';
            });
          };
        </script>
      </body></html>`);
    });

    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const projects = yield* ProjectRepository;
          const surfaces = yield* SurfaceService;
          const browsers = yield* BrowserService;
          const host = yield* ChromiumHost;

          const { id: projectId } = yield* projects.createProject({
            name: 'bridges',
            rootPath: join(dataRoot, 'repo'),
            kind: 'folder',
          });
          yield* projects.reconcileProjectWorktrees({
            projectId,
            discovered: [{ path: join(dataRoot, 'repo'), branch: null, head: null }],
          });
          const wt = (yield* projects.listWorktrees).find((w) => w.projectId === projectId)!;

          const pane1 = yield* surfaces.openBrowser({
            worktreeId: wt.id,
            placement: { kind: 'new_surface' },
            initialUrl: `${server.origin}/`,
          });
          const pane2 = yield* surfaces.openBrowser({
            worktreeId: wt.id,
            placement: { kind: 'new_surface' },
            initialUrl: `${server.origin}/other`,
          });

          const menus: OpenSelectMenuState[] = [];
          const closedMenus: string[] = [];
          const dialogs: OpenDialogState[] = [];
          const closedDialogs: string[] = [];
          const states: BrowserLiveState[] = [];

          const v1 = yield* browsers.attachViewer(pane1.targetId, {
            id: 'v1',
            onState: (s) => states.push(s),
            onSelectMenu: (m) => menus.push(m),
            onSelectMenuClosed: (id) => closedMenus.push(id),
            onDialog: (d) => dialogs.push(d),
            onDialogClosed: (id) => closedDialogs.push(id),
          });
          let pane2Frames = 0;
          const v2 = yield* browsers.attachViewer(pane2.targetId, {
            id: 'v2',
            onFrame: (f) => {
              pane2Frames += 1;
              void Effect.runPromise(f.ack);
            },
          });

          yield* Effect.tryPromise(() =>
            waitFor(() => states.some((s) => s.title === 'BridgesReady')),
          );
          const conn = (yield* host.currentConnection)!;
          const page1 = conn.context.pages().find((p) => p.url() === `${server.origin}/`)!;
          assert.ok(page1);

          // 1. <select> menu open, dismiss, reopen, and select option 1 ("Beta").
          yield* v1.handleInput({
            type: 'mouse',
            action: 'down',
            x: 60,
            y: 36,
            button: 'left',
            buttons: 1,
            clickCount: 1,
            modifiers: 0,
          });
          yield* Effect.tryPromise(() =>
            waitFor(() => menus.length === 1).catch(() => {
              throw new Error('Timed out waiting for menus.length === 1');
            }),
          );
          assert.equal(menus[0]!.options.length, 3);
          assert.equal(menus[0]!.options[1]!.label, 'Beta');
          assert.equal(menus[0]!.options[2]!.disabled, true);
          yield* v1.handleInput({ type: 'selectReply', selectId: menus[0]!.selectId, index: null });
          yield* Effect.tryPromise(() => waitFor(() => closedMenus.length === 1));
          assert.equal(
            yield* Effect.tryPromise(() => page1.evaluate("document.getElementById('sel').value")),
            'a',
          );

          yield* v1.handleInput({
            type: 'mouse',
            action: 'down',
            x: 60,
            y: 36,
            button: 'left',
            buttons: 1,
            clickCount: 1,
            modifiers: 0,
          });
          yield* Effect.tryPromise(() => waitFor(() => menus.length === 2));
          yield* v1.handleInput({ type: 'selectReply', selectId: menus[1]!.selectId, index: 1 });
          yield* Effect.tryPromise(() => waitFor(() => closedMenus.length === 2));
          assert.equal(
            yield* Effect.tryPromise(() =>
              page1.evaluate("document.getElementById('sel-log')?.textContent"),
            ),
            'b',
          );

          // 2. Click opening alert() must NOT deadlock input; pane2 keeps streaming while alert is open.
          const clickStart = Date.now();
          yield* v1.handleInput({
            type: 'mouse',
            action: 'down',
            x: 60,
            y: 96,
            button: 'left',
            buttons: 1,
            clickCount: 1,
            modifiers: 0,
          });
          yield* v1.handleInput({
            type: 'mouse',
            action: 'up',
            x: 60,
            y: 96,
            button: 'left',
            buttons: 0,
            clickCount: 1,
            modifiers: 0,
          });
          assert.ok(Date.now() - clickStart < 2_500, 'alert click did not deadlock input');
          yield* Effect.tryPromise(() => waitFor(() => dialogs.length === 1));
          assert.equal(dialogs[0]!.dialogType, 'alert');
          assert.equal(dialogs[0]!.message, 'hello-alert');

          // Reconnect during an open dialog replays it to the new viewer.
          yield* v1.detach;
          const reconnectedDialogs: OpenDialogState[] = [];
          const v1b = yield* browsers.attachViewer(pane1.targetId, {
            id: 'v1b',
            onDialog: (d) => reconnectedDialogs.push(d),
            onDialogClosed: (id) => closedDialogs.push(id),
          });
          assert.equal(reconnectedDialogs.length, 1);
          assert.equal(reconnectedDialogs[0]!.dialogId, dialogs[0]!.dialogId);

          // Other pane keeps streaming while pane1's alert is open.
          yield* Effect.tryPromise(() => waitFor(() => pane2Frames >= 1));

          yield* v1b.handleInput({
            type: 'dialogReply',
            dialogId: dialogs[0]!.dialogId,
            accept: true,
            promptText: null,
          });
          yield* Effect.tryPromise(() =>
            waitFor(() => closedDialogs.includes(dialogs[0]!.dialogId)),
          );
          assert.equal(yield* Effect.tryPromise(() => page1.evaluate('window.afterAlert')), 1);

          // 3. confirm() dismissed -> false.
          yield* v1b.handleInput({
            type: 'mouse',
            action: 'down',
            x: 60,
            y: 146,
            button: 'left',
            buttons: 1,
            clickCount: 1,
            modifiers: 0,
          });
          yield* v1b.handleInput({
            type: 'mouse',
            action: 'up',
            x: 60,
            y: 146,
            button: 'left',
            buttons: 0,
            clickCount: 1,
            modifiers: 0,
          });
          yield* Effect.tryPromise(() => waitFor(() => reconnectedDialogs.length === 2));
          assert.equal(reconnectedDialogs[1]!.dialogType, 'confirm');
          yield* v1b.handleInput({
            type: 'dialogReply',
            dialogId: reconnectedDialogs[1]!.dialogId,
            accept: false,
            promptText: null,
          });
          yield* Effect.tryPromise(() =>
            waitFor(async () => (await page1.evaluate('window.confirmResult')) === false),
          );

          // 4. prompt() accepted with custom text.
          yield* v1b.handleInput({
            type: 'mouse',
            action: 'down',
            x: 60,
            y: 196,
            button: 'left',
            buttons: 1,
            clickCount: 1,
            modifiers: 0,
          });
          yield* v1b.handleInput({
            type: 'mouse',
            action: 'up',
            x: 60,
            y: 196,
            button: 'left',
            buttons: 0,
            clickCount: 1,
            modifiers: 0,
          });
          yield* Effect.tryPromise(() => waitFor(() => reconnectedDialogs.length === 3));
          assert.equal(reconnectedDialogs[2]!.dialogType, 'prompt');
          assert.equal(reconnectedDialogs[2]!.defaultPrompt, 'Ada');
          yield* v1b.handleInput({
            type: 'dialogReply',
            dialogId: reconnectedDialogs[2]!.dialogId,
            accept: true,
            promptText: 'Grace',
          });
          yield* Effect.tryPromise(() =>
            waitFor(async () => (await page1.evaluate('window.promptResult')) === 'Grace'),
          );

          // 5. beforeunload dialog on reload, then delete surface promptly while dialog is open!
          yield* Effect.tryPromise(() => page1.evaluate('window.enableBeforeUnload()'));
          yield* browsers.reload(pane1.targetId, false);
          yield* Effect.tryPromise(() =>
            waitFor(() => reconnectedDialogs.length === 4).catch(() => {
              throw new Error(
                `Timed out waiting for beforeunload; dialogs=${JSON.stringify(reconnectedDialogs.map((d) => d.dialogType))}`,
              );
            }),
          );
          assert.equal(reconnectedDialogs[3]!.dialogType, 'beforeunload');

          const deleteStart = Date.now();
          yield* surfaces.deleteSurface(pane1.surfaceId);
          assert.ok(
            Date.now() - deleteStart < 3_000,
            'surface deletion finished promptly with open dialog',
          );

          yield* v2.detach;
          yield* surfaces.deleteSurface(pane2.surfaceId);
          yield* Effect.tryPromise(() =>
            waitFor(async () => (await countOpenChromiumPages(host)) === 0),
          );
        }).pipe(
          Effect.scoped,
          Effect.provide(makeLiveBrowserWithSurfacesLayer(dataRoot, installed)),
        ),
      );
    } finally {
      await server.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  },
);

test(
  '23. Phase 5: file upload at and over limits (48 MiB / 20 files) and download served with attachment and nosniff headers',
  { skip: SKIP_REASON },
  async () => {
    const installed = await ensureProvisionedChromium();
    const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-chromium-transfer-'));
    const downloadPayload = Buffer.from('hello-download-bytes-12345', 'utf8');
    const server = await startHttpServer((req, res) => {
      if (req.url === '/download') {
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-disposition': 'attachment; filename="quarterly-report.txt"',
        });
        res.end(downloadPayload);
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><html><head><title>TransferReady</title></head><body style="margin:0;padding:0">
        <input id="file" type="file" multiple style="position:fixed;left:20px;top:20px;width:200px;height:36px" />
        <a id="dl" href="/download" style="position:fixed;left:20px;top:80px;width:160px;height:32px;display:block">Download</a>
      </body></html>`);
    });

    const fastify = Fastify({ logger: false });
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const projects = yield* ProjectRepository;
          const surfaces = yield* SurfaceService;
          const browsers = yield* BrowserService;
          const host = yield* ChromiumHost;

          installAllowedOrigins(fastify, ['http://127.0.0.1']);
          yield* Effect.tryPromise(() =>
            fastify.register(websocket, { options: { perMessageDeflate: false } }),
          );
          const services = yield* Effect.context<BrowserService>();
          registerBrowserRoutes(fastify, {
            runPromise: (eff) => Effect.runPromise(Effect.provide(eff, services)),
            runFork: (eff) => {
              void Effect.runPromise(Effect.provide(eff, services)).catch(() => {});
            },
          });
          yield* Effect.tryPromise(() => fastify.listen({ host: '127.0.0.1', port: 0 }));
          const addr = fastify.server.address();
          const apiPort = typeof addr === 'object' && addr ? addr.port : 0;
          const apiOrigin = `http://127.0.0.1:${apiPort}`;

          const { id: projectId } = yield* projects.createProject({
            name: 'transfer',
            rootPath: join(dataRoot, 'repo'),
            kind: 'folder',
          });
          yield* projects.reconcileProjectWorktrees({
            projectId,
            discovered: [{ path: join(dataRoot, 'repo'), branch: null, head: null }],
          });
          const wt = (yield* projects.listWorktrees).find((w) => w.projectId === projectId)!;
          const pane = yield* surfaces.openBrowser({
            worktreeId: wt.id,
            placement: { kind: 'new_surface' },
            initialUrl: `${server.origin}/`,
          });

          const choosers: OpenFileChooserState[] = [];
          const downloads: TrackedDownloadState[] = [];
          const states: BrowserLiveState[] = [];
          const viewer = yield* browsers.attachViewer(pane.targetId, {
            id: 'v1',
            onState: (s) => states.push(s),
            onFileChooser: (c) => choosers.push(c),
            onDownload: (d) => downloads.push(d),
          });
          yield* Effect.tryPromise(() =>
            waitFor(() => states.some((s) => s.title === 'TransferReady')),
          );
          const conn = (yield* host.currentConnection)!;
          const page = conn.context.pages().find((p) => p.url() === `${server.origin}/`)!;

          // Open file chooser via click.
          yield* viewer.handleInput({
            type: 'mouse',
            action: 'down',
            x: 60,
            y: 36,
            button: 'left',
            buttons: 1,
            clickCount: 1,
            modifiers: 0,
          });
          yield* viewer.handleInput({
            type: 'mouse',
            action: 'up',
            x: 60,
            y: 36,
            button: 'left',
            buttons: 0,
            clickCount: 1,
            modifiers: 0,
          });
          yield* Effect.tryPromise(() => waitFor(() => choosers.length === 1));
          const chooserId = choosers[0]!.chooserId;

          // Over 20 files -> 413 browser_upload_too_large (chooser stays open for retry!).
          const tooMany = new FormData();
          for (let i = 0; i < 21; i++) {
            tooMany.append('files', new Blob([`f${i}`], { type: 'text/plain' }), `f${i}.txt`);
          }
          const res21 = yield* Effect.tryPromise(() =>
            fetch(
              `${apiOrigin}/api/v1/browser/targets/${encodeURIComponent(pane.targetId)}/upload?chooserId=${encodeURIComponent(chooserId)}`,
              { method: 'POST', body: tooMany },
            ),
          );
          assert.equal(res21.status, 413);
          const body21 = (yield* Effect.tryPromise(() => res21.json())) as {
            error: { code: string };
          };
          assert.equal(body21.error.code, 'browser_upload_too_large');

          // Over 48 MiB -> 413 browser_upload_too_large.
          const tooBig = new FormData();
          tooBig.append(
            'files',
            new Blob([new Uint8Array(48 * 1024 * 1024 + 1024)], {
              type: 'application/octet-stream',
            }),
            'huge.bin',
          );
          const resBig = yield* Effect.tryPromise(() =>
            fetch(
              `${apiOrigin}/api/v1/browser/targets/${encodeURIComponent(pane.targetId)}/upload?chooserId=${encodeURIComponent(chooserId)}`,
              { method: 'POST', body: tooBig },
            ),
          );
          assert.equal(resBig.status, 413);
          const bodyBig = (yield* Effect.tryPromise(() => resBig.json())) as {
            error: { code: string };
          };
          assert.equal(bodyBig.error.code, 'browser_upload_too_large');

          // Exactly 20 files -> 200 acceptedCount: 20.
          const exact20 = new FormData();
          for (let i = 0; i < 20; i++) {
            exact20.append('files', new Blob([`ok-${i}`], { type: 'text/plain' }), `ok-${i}.txt`);
          }
          const res20 = yield* Effect.tryPromise(() =>
            fetch(
              `${apiOrigin}/api/v1/browser/targets/${encodeURIComponent(pane.targetId)}/upload?chooserId=${encodeURIComponent(chooserId)}`,
              { method: 'POST', body: exact20 },
            ),
          );
          assert.equal(res20.status, 200);
          const body20 = (yield* Effect.tryPromise(() => res20.json())) as {
            data: { acceptedCount: number };
          };
          assert.equal(body20.data.acceptedCount, 20);
          assert.equal(
            yield* Effect.tryPromise(() =>
              page.evaluate("document.getElementById('file').files?.length"),
            ),
            20,
          );

          // Click download link and fetch via GET /api/v1/browser/downloads/:downloadId.
          yield* viewer.handleInput({
            type: 'mouse',
            action: 'down',
            x: 60,
            y: 96,
            button: 'left',
            buttons: 1,
            clickCount: 1,
            modifiers: 0,
          });
          yield* viewer.handleInput({
            type: 'mouse',
            action: 'up',
            x: 60,
            y: 96,
            button: 'left',
            buttons: 0,
            clickCount: 1,
            modifiers: 0,
          });
          yield* Effect.tryPromise(() =>
            waitFor(() => downloads.some((d) => d.state === 'completed')),
          );
          const completed = downloads.find((d) => d.state === 'completed')!;
          assert.equal(completed.fileName, 'quarterly-report.txt');

          const dlRes = yield* Effect.tryPromise(() =>
            fetch(
              `${apiOrigin}/api/v1/browser/downloads/${encodeURIComponent(completed.downloadId)}`,
            ),
          );
          assert.equal(dlRes.status, 200);
          assert.match(dlRes.headers.get('content-disposition') ?? '', /attachment/i);
          assert.match(dlRes.headers.get('content-disposition') ?? '', /quarterly-report\.txt/);
          assert.equal(dlRes.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(dlRes.headers.get('cache-control'), 'private, no-store');
          const dlBytes = Buffer.from(yield* Effect.tryPromise(() => dlRes.arrayBuffer()));
          assert.deepEqual(dlBytes, downloadPayload);

          yield* viewer.detach;
          yield* surfaces.deleteSurface(pane.surfaceId);
          yield* Effect.tryPromise(() =>
            waitFor(async () => (await countOpenChromiumPages(host)) === 0),
          );
        }).pipe(
          Effect.scoped,
          Effect.provide(makeLiveBrowserWithSurfacesLayer(dataRoot, installed)),
        ),
      );
    } finally {
      await fastify.close();
      await server.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  },
);

test(
  '24. Phase 5: popups: adoption (window.opener, POST, 1 request), modified click, cross-origin sign-in self-close, alert-on-load, no-gesture/bad-scheme discard (0 requests), attachment popup, closed opener, sidebar file: block, and DevTools on pending vs promoted popup',
  { skip: SKIP_REASON },
  async () => {
    const installed = await ensureProvisionedChromium();
    const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-chromium-popups-'));
    const secretFile = join(dataRoot, 'secret.txt');
    writeFileSync(secretFile, 'TOP-SECRET-FILE', 'utf8');
    const secretFileUrl = pathToFileURL(secretFile).href;

    const hits: Array<{ method: string; url: string; body: string }> = [];
    const server = await startHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const reqUrl = req.url ?? '/';
        hits.push({ method: req.method ?? 'GET', url: reqUrl, body });

        if (reqUrl === '/post-popup') {
          res.writeHead(200, { 'content-type': 'text/html' });
          res.end(
            `<title>PostPopup</title><div id="method">${req.method}</div><div id="body">${body}</div><script>window.hasOpener = Boolean(window.opener);</script>`,
          );
          return;
        }
        if (reqUrl === '/mod-page') {
          res.writeHead(200, { 'content-type': 'text/html' });
          res.end('<title>ModPage</title><div>modified</div>');
          return;
        }
        if (reqUrl === '/signin') {
          res.writeHead(200, { 'content-type': 'text/html' });
          res.end(
            `<title>SignIn</title><script>if (window.opener) { window.opener.postMessage('oauth-ok', '*'); } setTimeout(() => window.close(), 120);</script>`,
          );
          return;
        }
        if (reqUrl === '/alert-on-load') {
          res.writeHead(200, { 'content-type': 'text/html' });
          res.end(`<title>AlertLoad</title><script>alert('load-alert');window.__done=1;</script>`);
          return;
        }
        if (reqUrl === '/blocked-ad') {
          res.writeHead(200, { 'content-type': 'text/html' });
          res.end('<title>Ad</title>');
          return;
        }
        if (reqUrl === '/attachment') {
          res.writeHead(200, {
            'content-type': 'application/octet-stream',
            'content-disposition': 'attachment; filename="popup-dl.bin"',
          });
          res.end(Buffer.from('popup-attachment-data', 'utf8'));
          return;
        }
        if (reqUrl === '/redirect-to-file') {
          res.writeHead(302, { location: secretFileUrl });
          res.end();
          return;
        }
        if (reqUrl === '/alive-after-opener') {
          res.writeHead(200, { 'content-type': 'text/html' });
          res.end('<title>Survivor</title><div>alive</div>');
          return;
        }
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(`<!doctype html><html><head><title>PopupsReady</title></head><body style="margin:0;padding:0">
          <form method="POST" action="/post-popup" target="_blank" rel="opener">
            <input type="hidden" name="token" value="once-123" />
            <button id="btn-post" style="position:fixed;left:10px;top:10px;width:120px;height:28px">Post</button>
          </form>
          <a id="link-mod" href="/mod-page" style="position:fixed;left:10px;top:45px;width:120px;height:28px;display:block">Mod</a>
          <button id="btn-signin" style="position:fixed;left:10px;top:80px;width:120px;height:28px" onclick="window.open('http://other.localhost:${server.port}/signin')">SignIn</button>
          <button id="btn-alert" style="position:fixed;left:10px;top:115px;width:120px;height:28px" onclick="window.open('/alert-on-load')">AlertPop</button>
          <a id="link-attach" href="/attachment" target="_blank" style="position:fixed;left:10px;top:150px;width:120px;height:28px;display:block">Attach</a>
          <button id="btn-bad" style="position:fixed;left:10px;top:185px;width:120px;height:28px" onclick="window.open('javascript:void 0')">Bad</button>
          <button id="btn-survive" style="position:fixed;left:10px;top:220px;width:120px;height:28px" onclick="window.open('/alive-after-opener')">Survive</button>
          <button id="btn-file-direct" style="position:fixed;left:10px;top:255px;width:120px;height:28px" onclick="window.open(${JSON.stringify(secretFileUrl)})">FileDirect</button>
          <button id="btn-file-redir" style="position:fixed;left:10px;top:290px;width:120px;height:28px" onclick="window.open('/redirect-to-file')">FileRedir</button>
          <script>
            window.receivedMessages = [];
            window.addEventListener('message', (e) => window.receivedMessages.push(e.data));
            setTimeout(() => { window.open('/blocked-ad'); }, 20);
          </script>
        </body></html>`);
      });
    });

    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const projects = yield* ProjectRepository;
          const surfaces = yield* SurfaceService;
          const surfaceRepo = yield* SurfaceRepository;
          const browsers = yield* BrowserService;
          const host = yield* ChromiumHost;

          const { id: projectId } = yield* projects.createProject({
            name: 'popups',
            rootPath: join(dataRoot, 'repo'),
            kind: 'folder',
          });
          yield* projects.reconcileProjectWorktrees({
            projectId,
            discovered: [{ path: join(dataRoot, 'repo'), branch: null, head: null }],
          });
          const wt = (yield* projects.listWorktrees).find((w) => w.projectId === projectId)!;

          const openerPane = yield* surfaces.openBrowser({
            worktreeId: wt.id,
            placement: { kind: 'new_surface' },
            initialUrl: `http://app.localhost:${server.port}/`,
          });

          const openerStates: BrowserLiveState[] = [];
          const openerPopups: Array<{ worktreeId: number; surfaceId: number; paneId: number }> = [];
          const openerDownloads: TrackedDownloadState[] = [];
          const openerViewer = yield* browsers.attachViewer(openerPane.targetId, {
            id: 'opener-v1',
            onState: (s) => openerStates.push(s),
            onPopupOpened: (p) => openerPopups.push(p),
            onDownload: (d) => openerDownloads.push(d),
          });
          yield* Effect.tryPromise(() =>
            waitFor(() => openerStates.some((s) => s.title === 'PopupsReady')),
          );

          const clickAt = (
            x: number,
            y: number,
            extra?: { button?: 'left' | 'middle'; modifiers?: number },
          ) =>
            Effect.gen(function* () {
              const button = extra?.button ?? 'left';
              const modifiers = extra?.modifiers ?? 0;
              yield* openerViewer.handleInput({
                type: 'mouse',
                action: 'down',
                x,
                y,
                button,
                buttons: button === 'middle' ? 4 : 1,
                clickCount: 1,
                modifiers,
              });
              yield* openerViewer.handleInput({
                type: 'mouse',
                action: 'up',
                x,
                y,
                button,
                buttons: 0,
                clickCount: 1,
                modifiers,
              });
            });

          // 0. Page-initiated no-gesture popup on load makes 0 requests and leaves no target/surface.
          yield* Effect.sleep(Duration.millis(250));
          assert.equal(hits.filter((h) => h.url === '/blocked-ad').length, 0);
          assert.equal((yield* surfaceRepo.listWorkspaceSurfaceMetadata).length, 1);

          // 1. POST form popup: exactly 1 POST request with intact body, working window.opener, and DevTools works once promoted!
          yield* clickAt(50, 24);
          yield* Effect.tryPromise(() => waitFor(() => openerPopups.length === 1, 8_000));
          const postHits = hits.filter((h) => h.url === '/post-popup');
          assert.equal(postHits.length, 1);
          assert.equal(postHits[0]!.method, 'POST');
          assert.equal(postHits[0]!.body, 'token=once-123');

          const postDetail = yield* surfaces.getSurfaceDetail(openerPopups[0]!.surfaceId);
          assert.match(postDetail.title, /^Browser/);
          // DevTools resolves cleanly once the promoted popup's live target finishes binding.
          yield* Effect.tryPromise(() =>
            waitFor(async () => {
              const detail = await Effect.runPromise(
                surfaces.getSurfaceDetail(openerPopups[0]!.surfaceId),
              );
              const sess = detail.panes[0]?.session;
              if (sess?.kind !== 'browser_session' || !sess.browserSession.devToolsTargetId) {
                return false;
              }
              return await Effect.runPromise(
                browsers.resolveDevToolsTarget(sess.browserSession.devToolsTargetId),
              );
            }, 5_000),
          );
          const conn = (yield* host.currentConnection)!;
          const postPage = conn.context.pages().find((p) => p.url().endsWith('/post-popup'))!;
          assert.equal(yield* Effect.tryPromise(() => postPage.evaluate('window.hasOpener')), true);
          yield* surfaces.deleteSurface(openerPopups[0]!.surfaceId);

          // 2. Modified click (middle-click) opens a popup surface.
          yield* clickAt(50, 58, { button: 'middle' });
          yield* Effect.tryPromise(() => waitFor(() => openerPopups.length === 2, 8_000));
          assert.equal(hits.filter((h) => h.url === '/mod-page').length, 1);
          yield* surfaces.deleteSurface(openerPopups[1]!.surfaceId);

          // 3. Cross-origin sign-in posts message back to opener and closes itself (removing its surface!).
          yield* clickAt(50, 94);
          yield* Effect.tryPromise(() => waitFor(() => openerPopups.length === 3, 8_000));
          const signInSurfaceId = openerPopups[2]!.surfaceId;
          const openerPage = conn.context
            .pages()
            .find((p) => p.url() === `http://app.localhost:${server.port}/`)!;
          yield* Effect.tryPromise(() =>
            waitFor(async () => {
              const msgs = (await openerPage.evaluate('window.receivedMessages')) as string[];
              return msgs.includes('oauth-ok');
            }, 8_000),
          );
          // Self-close removes the single-pane surface automatically.
          yield* Effect.tryPromise(() =>
            waitFor(async () => {
              const all = await Effect.runPromise(surfaceRepo.listWorkspaceSurfaceMetadata);
              return !all.some((s) => s.id === signInSurfaceId);
            }, 8_000),
          );

          // 4. Popup that calls alert() while loading -> surface opens, viewer receives alert, answering unblocks it.
          yield* clickAt(50, 128);
          yield* Effect.tryPromise(() => waitFor(() => openerPopups.length === 4, 8_000));
          const alertDetail = yield* surfaces.getSurfaceDetail(openerPopups[3]!.surfaceId);
          const alertSession = alertDetail.panes[0]!.session;
          if (alertSession?.kind !== 'browser_session') {
            throw new Error('Expected browser_session on alert popup pane');
          }
          const alertDialogs: OpenDialogState[] = [];
          const alertViewer = yield* browsers.attachViewer(alertSession.browserSession.targetId, {
            id: 'alert-v1',
            onDialog: (d) => alertDialogs.push(d),
          });
          yield* Effect.tryPromise(() => waitFor(() => alertDialogs.length === 1, 8_000));
          assert.equal(alertDialogs[0]!.message, 'load-alert');
          yield* alertViewer.handleInput({
            type: 'dialogReply',
            dialogId: alertDialogs[0]!.dialogId,
            accept: true,
            promptText: null,
          });
          yield* alertViewer.detach;
          yield* surfaces.deleteSurface(openerPopups[3]!.surfaceId);

          // 5. Attachment popup leaves 1 download on opener and NO surface.
          const surfacesBeforeAttach = (yield* surfaceRepo.listWorkspaceSurfaceMetadata).length;
          yield* clickAt(50, 164);
          yield* Effect.tryPromise(() =>
            waitFor(() => openerDownloads.some((d) => d.state === 'completed'), 8_000),
          );
          assert.equal(openerDownloads.filter((d) => d.state === 'completed').length, 1);
          assert.equal(
            openerDownloads.find((d) => d.state === 'completed')!.fileName,
            'popup-dl.bin',
          );
          assert.equal(
            (yield* surfaceRepo.listWorkspaceSurfaceMetadata).length,
            surfacesBeforeAttach,
          );

          // 6. Unsupported scheme (`javascript:`) makes 0 requests and leaves no target/surface.
          yield* clickAt(50, 198); // javascript:void 0
          yield* Effect.sleep(Duration.millis(400));
          assert.equal(hits.filter((h) => h.url === '/blocked-ad').length, 0);
          assert.equal(
            (yield* surfaceRepo.listWorkspaceSurfaceMetadata).length,
            surfacesBeforeAttach,
          );

          // 7. Sidebar preview refuses DevTools and blocks direct + redirected file: popups from web pages.
          const sidebar = yield* browsers.createEphemeral({
            worktreeId: wt.id,
            url: `http://app.localhost:${server.port}/`,
            origin: 'sidebar_preview',
          });
          const sidebarStates: BrowserLiveState[] = [];
          const sidebarViewer = yield* browsers.attachViewer(sidebar.targetId, {
            id: 'sidebar-v1',
            onState: (s) => sidebarStates.push(s),
          });
          yield* Effect.tryPromise(() =>
            waitFor(() => sidebarStates.some((s) => s.title === 'PopupsReady')),
          );
          // Ephemeral sidebar target is refused by DevTools.
          const sidebarCdpId = sidebarStates.at(-1)!.devToolsTargetId!;
          assert.equal(yield* browsers.resolveDevToolsTarget(sidebarCdpId), false);

          // Direct file: popup from web sidebar -> blocked.
          yield* sidebarViewer.handleInput({
            type: 'mouse',
            action: 'down',
            x: 50,
            y: 268,
            button: 'left',
            buttons: 1,
            clickCount: 1,
            modifiers: 0,
          });
          yield* sidebarViewer.handleInput({
            type: 'mouse',
            action: 'up',
            x: 50,
            y: 268,
            button: 'left',
            buttons: 0,
            clickCount: 1,
            modifiers: 0,
          });
          // Redirected file: popup from web sidebar -> blocked by Chromium unsafe redirect.
          yield* sidebarViewer.handleInput({
            type: 'mouse',
            action: 'down',
            x: 50,
            y: 304,
            button: 'left',
            buttons: 1,
            clickCount: 1,
            modifiers: 0,
          });
          yield* sidebarViewer.handleInput({
            type: 'mouse',
            action: 'up',
            x: 50,
            y: 304,
            button: 'left',
            buttons: 0,
            clickCount: 1,
            modifiers: 0,
          });
          yield* Effect.sleep(Duration.millis(400));
          assert.equal(
            sidebarStates.some((s) => s.url?.startsWith('file:')),
            false,
          );
          yield* sidebarViewer.detach;
          yield* browsers.closeEphemeral(sidebar.targetId);

          // 8. Closed opener leaves its popup alive; splitting popup surface and self-closing removes only its pane.
          yield* clickAt(50, 234);
          yield* Effect.tryPromise(() => waitFor(() => openerPopups.length === 5, 8_000));
          const survivorSurfaceId = openerPopups[4]!.surfaceId;
          const survivorPaneId = openerPopups[4]!.paneId;

          // Close the opener surface -> survivor popup stays alive!
          yield* openerViewer.detach;
          yield* surfaces.deleteSurface(openerPane.surfaceId);
          yield* Effect.sleep(Duration.millis(200));
          const survivorDetail = yield* surfaces.getSurfaceDetail(survivorSurfaceId);
          assert.equal(survivorDetail.panes.length, 1);

          // Split the survivor surface so it has 2 panes, then let the popup close itself -> only its pane is removed!
          yield* surfaces.openBrowser({
            worktreeId: wt.id,
            placement: { kind: 'split', paneId: survivorPaneId, direction: 'right' },
            initialUrl: null,
          });
          const survivorPage = conn.context
            .pages()
            .find((p) => p.url().endsWith('/alive-after-opener'))!;
          yield* Effect.tryPromise(() => survivorPage.evaluate('window.close()'));
          yield* Effect.tryPromise(() =>
            waitFor(async () => {
              const d = await Effect.runPromise(surfaces.getSurfaceDetail(survivorSurfaceId));
              return d.panes.length === 1 && d.panes[0]!.id !== survivorPaneId;
            }, 8_000),
          );

          yield* surfaces.deleteSurface(survivorSurfaceId);
          yield* Effect.tryPromise(() =>
            waitFor(async () => (await countOpenChromiumPages(host)) === 0),
          );
        }).pipe(
          Effect.scoped,
          Effect.provide(makeLiveBrowserWithSurfacesLayer(dataRoot, installed)),
        ),
      );
    } finally {
      await server.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  },
);

test(
  '25. Phase 5 review regressions: scripted modified click (0 req), slow popup (>2s fallback), iframe downloads (same-origin + cross-origin), and adopted popup clipboard writeText + execCommand',
  { skip: SKIP_REASON, timeout: 60_000 },
  async () => {
    const installed = await ensureProvisionedChromium();
    const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-chromium-p5-regressions-'));
    let scriptedModRequests = 0;
    let slowPopupRequests = 0;
    let typedPageRequests = 0;
    let slowAttachmentRequests = 0;
    let iframeSameOriginDownloadRequests = 0;
    let iframeCrossOriginDownloadRequests = 0;

    // Reserve and immediately close a local port to test refused popup loads.
    const refusedServer = await startHttpServer((_req, res) => {
      res.end();
    });
    const refusedUrl = `http://127.0.0.1:${refusedServer.port}/down`;
    await refusedServer.close();

    // Second HTTP server on a different port to test cross-origin OOPIF iframe downloads.
    const crossOriginServer = await startHttpServer((req, res) => {
      if (req.url === '/cross-dl.txt') {
        iframeCrossOriginDownloadRequests += 1;
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-disposition': 'attachment; filename="cross-iframe.txt"',
        });
        res.end('cross-origin-iframe-payload');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><a id="x" href="/cross-dl.txt">x</a>');
    });

    const crossUrl = `http://127.0.0.1:${crossOriginServer.port}`;
    const server = await startHttpServer((req, res) => {
      if (req.url === '/scripted-mod-target') {
        scriptedModRequests += 1;
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<!doctype html><title>Should Not Load</title>');
        return;
      }
      if (req.url === '/slow-popup') {
        slowPopupRequests += 1;
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'text/html' });
          res.end('<!doctype html><title>Slow Popup Loaded</title><p>finally ready</p>');
        }, 3_000);
        return;
      }
      if (req.url === '/slow-nav-popup') {
        setTimeout(() => {
          if (res.writableEnded) return;
          res.writeHead(200, { 'content-type': 'text/html' });
          res.end('<!doctype html><title>Slow Unwanted</title>');
        }, 6_000);
        return;
      }
      if (req.url === '/typed') {
        typedPageRequests += 1;
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<!doctype html><title>Typed Page</title><p>typed ok</p>');
        return;
      }
      if (req.url === '/slow-attachment') {
        slowAttachmentRequests += 1;
        setTimeout(() => {
          res.writeHead(200, {
            'content-type': 'application/octet-stream',
            'content-disposition': 'attachment; filename="slow-report.txt"',
          });
          res.end('slow-attachment-payload');
        }, 2_600);
        return;
      }
      if (req.url === '/same-iframe-dl.txt') {
        iframeSameOriginDownloadRequests += 1;
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-disposition': 'attachment; filename="same-iframe.txt"',
        });
        res.end('same-origin-iframe-payload');
        return;
      }
      if (req.url === '/same-iframe-page') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(
          '<!doctype html><a id="dl" href="/same-iframe-dl.txt" style="position:fixed;inset:0;display:block">Download</a>',
        );
        return;
      }
      if (req.url === '/clip-popup-1') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(`<!doctype html><title>Clip Popup 1</title>
          <button id="wt" style="position:fixed;left:10px;top:10px;width:120px;height:30px">WriteText</button>
          <button id="ec" style="position:fixed;left:10px;top:50px;width:120px;height:30px">ExecCopy</button>
          <a id="nav2" href="/clip-popup-2" style="position:fixed;left:10px;top:90px;width:120px;height:30px">Next</a>
          <textarea id="src" style="position:fixed;left:10px;top:130px;width:120px;height:30px">FIRST-EXEC</textarea>
          <script>
            window.wtOk = 0;
            document.getElementById('wt').addEventListener('click', async () => {
              await navigator.clipboard.writeText('FIRST-WT');
              window.wtOk += 1;
            });
            document.getElementById('ec').addEventListener('click', () => {
              const t = document.getElementById('src');
              t.focus(); t.select();
              document.execCommand('copy');
            });
          </script>`);
        return;
      }
      if (req.url === '/clip-popup-2') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(`<!doctype html><title>Clip Popup 2</title>
          <button id="wt2" style="position:fixed;left:10px;top:10px;width:120px;height:30px">WriteText2</button>
          <button id="ec2" style="position:fixed;left:10px;top:50px;width:120px;height:30px">ExecCopy2</button>
          <textarea id="src2" style="position:fixed;left:10px;top:130px;width:120px;height:30px">SECOND-EXEC</textarea>
          <script>
            document.getElementById('wt2').addEventListener('click', () => navigator.clipboard.writeText('SECOND-WT'));
            document.getElementById('ec2').addEventListener('click', () => {
              const t = document.getElementById('src2');
              t.focus(); t.select();
              document.execCommand('copy');
            });
          </script>`);
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><title>Regressions Opener</title>
        <a id="scripted-mod" href="/scripted-mod-target" style="position:fixed;left:10px;top:10px;width:120px;height:30px">ScriptedMod</a>
        <button id="open-slow" style="position:fixed;left:10px;top:50px;width:120px;height:30px" onclick="window.open('/slow-popup','_blank')">Slow</button>
        <button id="open-clip" style="position:fixed;left:10px;top:90px;width:120px;height:30px" onclick="window.open('/clip-popup-1','_blank')">Clip</button>
        <iframe id="same-frame" src="/same-iframe-page" style="position:fixed;left:10px;top:140px;width:120px;height:40px;border:0"></iframe>
        <button id="open-slow-nav" style="position:fixed;left:10px;top:190px;width:120px;height:30px" onclick="window.open('/slow-nav-popup','_blank')">SlowNav</button>
        <button id="open-slow-dl" style="position:fixed;left:10px;top:230px;width:120px;height:30px" onclick="window.open('/slow-attachment','_blank')">SlowDl</button>
        <button id="open-slow-close" style="position:fixed;left:10px;top:270px;width:120px;height:30px" onclick="window.pendingWin = window.open('/slow-nav-popup','_blank')">SlowClose</button>
        <button id="open-refused" style="position:fixed;left:10px;top:310px;width:120px;height:30px" onclick="window.open('${refusedUrl}','_blank')">Refused</button>
        <script>
          window.fireScriptedMod = () => {
            document.getElementById('scripted-mod').dispatchEvent(
              new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true, ctrlKey: true }),
            );
          };
          window.triggerHiddenCrossOriginDownload = () => {
            const f = document.createElement('iframe');
            f.style.display = 'none';
            f.src = '${crossUrl}/cross-dl.txt';
            document.body.appendChild(f);
          };
        </script>`);
    });

    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const projects = yield* ProjectRepository;
          const surfaces = yield* SurfaceService;
          const browsers = yield* BrowserService;
          const host = yield* ChromiumHost;

          const { id: projectId } = yield* projects.createProject({
            name: 'p5-regressions',
            rootPath: join(dataRoot, 'repo'),
            kind: 'folder',
          });
          yield* projects.reconcileProjectWorktrees({
            projectId,
            discovered: [{ path: join(dataRoot, 'repo'), branch: null, head: null }],
          });
          const wt = (yield* projects.listWorktrees).find((w) => w.projectId === projectId)!;

          const baseUrl = `http://127.0.0.1:${server.port}`;
          const openerPane = yield* surfaces.openBrowser({
            worktreeId: wt.id,
            placement: { kind: 'new_surface' },
            initialUrl: baseUrl,
          });
          const openerPopups: { worktreeId: number; surfaceId: number; paneId: number }[] = [];
          const openerDownloads: TrackedDownloadState[] = [];
          const openerViewer = yield* browsers.attachViewer(openerPane.targetId, {
            id: 'v-reg-opener',
            onPopupOpened: (p) => openerPopups.push(p),
            onDownload: (dl) => openerDownloads.push(dl),
          });
          const conn = (yield* host.currentConnection)!;
          yield* Effect.tryPromise(() =>
            waitFor(() => conn.context.pages().some((p) => p.url().startsWith(baseUrl))),
          );
          const openerPage = conn.context.pages().find((p) => p.url().startsWith(baseUrl))!;
          yield* Effect.tryPromise(() =>
            waitFor(async () => (await openerPage.title()) === 'Regressions Opener'),
          );

          const clickViewer = (viewer: typeof openerViewer, x: number, y: number) =>
            Effect.gen(function* () {
              yield* viewer.handleInput({
                type: 'mouse',
                action: 'down',
                x,
                y,
                button: 'left',
                buttons: 1,
                clickCount: 1,
                modifiers: 0,
              });
              yield* viewer.handleInput({
                type: 'mouse',
                action: 'up',
                x,
                y,
                button: 'left',
                buttons: 0,
                clickCount: 1,
                modifiers: 0,
              });
            });

          // 1. Scripted modified click with NO viewer input -> discarded, 0 requests, 0 surfaces.
          yield* Effect.tryPromise(() =>
            openerPage.evaluate('setTimeout(() => window.fireScriptedMod(), 0)'),
          );
          yield* Effect.sleep(Duration.millis(400));
          assert.equal(scriptedModRequests, 0, 'scripted modified click must make 0 requests');
          assert.equal(openerPopups.length, 0, 'scripted modified click must open 0 surfaces');

          // 2. Downloads from visible same-origin iframe AND hidden cross-origin iframe both reach opener!
          yield* clickViewer(openerViewer, 50, 160);
          yield* Effect.tryPromise(() =>
            waitFor(
              () =>
                openerDownloads.some(
                  (d) => d.fileName === 'same-iframe.txt' && d.state === 'completed',
                ),
              8_000,
            ),
          );
          assert.equal(iframeSameOriginDownloadRequests, 1);

          yield* Effect.tryPromise(() =>
            openerPage.evaluate('window.triggerHiddenCrossOriginDownload()'),
          );
          yield* Effect.tryPromise(() =>
            waitFor(
              () =>
                openerDownloads.some(
                  (d) => d.fileName === 'cross-iframe.txt' && d.state === 'completed',
                ),
              8_000,
            ),
          );
          assert.equal(iframeCrossOriginDownloadRequests, 1);

          // 3. Adopted popup clipboard: writeText AND execCommand('copy') each emit EXACTLY ONCE
          //    on the first document AND after navigating to a second document.
          yield* clickViewer(openerViewer, 50, 105);
          yield* Effect.tryPromise(() => waitFor(() => openerPopups.length === 1, 8_000));
          const clipSurfaceId = openerPopups[0]!.surfaceId;
          const clipDetail = yield* surfaces.getSurfaceDetail(clipSurfaceId);
          const clipSession = clipDetail.panes[0]?.session;
          if (clipSession?.kind !== 'browser_session') {
            throw new Error('Expected browser_session on clip popup pane');
          }
          const clipEvents: string[] = [];
          const clipStates: BrowserLiveState[] = [];
          const clipViewer = yield* browsers.attachViewer(clipSession.browserSession.targetId, {
            id: 'v-clip-popup',
            onClipboard: (text) => clipEvents.push(text),
            onState: (s) => clipStates.push(s),
          });
          yield* Effect.tryPromise(() =>
            waitFor(() => conn.context.pages().some((p) => p.url().endsWith('/clip-popup-1'))),
          );
          const clipPage = conn.context.pages().find((p) => p.url().endsWith('/clip-popup-1'))!;
          yield* Effect.tryPromise(() =>
            waitFor(async () => (await clipPage.title()) === 'Clip Popup 1'),
          );
          // Fast adopted popup must settle to status: 'ready' and isLoading: false.
          yield* Effect.tryPromise(() =>
            waitFor(() => {
              const latest = clipStates[clipStates.length - 1];
              return latest?.status === 'ready' && latest.isLoading === false;
            }, 5_000),
          );

          // First document: writeText -> ['FIRST-WT'] (exactly 1)
          yield* clickViewer(clipViewer, 50, 25);
          yield* Effect.tryPromise(() =>
            waitFor(async () => (await clipPage.evaluate('window.wtOk')) === 1, 5_000),
          );
          yield* Effect.tryPromise(() => waitFor(() => clipEvents.length >= 1, 5_000));
          yield* Effect.sleep(Duration.millis(150));
          assert.deepEqual(clipEvents, ['FIRST-WT']);

          // First document: execCommand('copy') -> ['FIRST-WT', 'FIRST-EXEC'] (no duplicate!)
          yield* clickViewer(clipViewer, 50, 65);
          yield* Effect.tryPromise(() => waitFor(() => clipEvents.length >= 2, 5_000));
          yield* Effect.sleep(Duration.millis(150));
          assert.deepEqual(clipEvents, ['FIRST-WT', 'FIRST-EXEC']);

          // Navigate popup to /clip-popup-2, then test writeText + execCommand('copy') again!
          yield* clickViewer(clipViewer, 50, 105);
          yield* Effect.tryPromise(() =>
            waitFor(() => conn.context.pages().some((p) => p.url().endsWith('/clip-popup-2'))),
          );
          yield* clickViewer(clipViewer, 50, 25);
          yield* Effect.tryPromise(() => waitFor(() => clipEvents.length >= 3, 5_000));
          yield* Effect.sleep(Duration.millis(150));
          assert.deepEqual(clipEvents, ['FIRST-WT', 'FIRST-EXEC', 'SECOND-WT']);

          yield* clickViewer(clipViewer, 50, 65);
          yield* Effect.tryPromise(() => waitFor(() => clipEvents.length >= 4, 5_000));
          yield* Effect.sleep(Duration.millis(150));
          assert.deepEqual(clipEvents, ['FIRST-WT', 'FIRST-EXEC', 'SECOND-WT', 'SECOND-EXEC']);

          yield* clipViewer.detach;
          yield* surfaces.deleteSurface(clipSurfaceId);

          // 4. Slow popup (3 s server response): surface appears at ~2 s while still loading,
          //    honors a 700x500 resize sent while pending, and settles to status: 'ready', isLoading: false.
          const slowStart = Date.now();
          yield* clickViewer(openerViewer, 50, 65);
          yield* Effect.tryPromise(() => waitFor(() => openerPopups.length === 2, 5_000));
          const appearedAfterMs = Date.now() - slowStart;
          assert.ok(
            appearedAfterMs < 2_850,
            `slow popup surface should appear around 2 s fallback (appeared at ${appearedAfterMs} ms)`,
          );
          const slowSurfaceId = openerPopups[1]!.surfaceId;
          const slowDetail = yield* surfaces.getSurfaceDetail(slowSurfaceId);
          const slowSession = slowDetail.panes[0]?.session;
          if (slowSession?.kind !== 'browser_session') {
            throw new Error('Expected browser_session on slow popup pane');
          }
          const slowStates: BrowserLiveState[] = [];
          const slowViewer = yield* browsers.attachViewer(slowSession.browserSession.targetId, {
            id: 'v-slow-popup',
            onState: (s) => slowStates.push(s),
          });
          // Send resize while popup is still pending!
          yield* slowViewer.handleInput({ type: 'resize', width: 700, height: 500 });
          yield* Effect.tryPromise(() =>
            waitFor(() => {
              const latest = slowStates[slowStates.length - 1];
              return (
                latest?.title === 'Slow Popup Loaded' &&
                latest.status === 'ready' &&
                latest.isLoading === false &&
                latest.viewport.width === 700 &&
                latest.viewport.height === 500
              );
            }, 6_000),
          );
          const slowPage = conn.context.pages().find((p) => p.url().endsWith('/slow-popup'))!;
          yield* Effect.tryPromise(() =>
            waitFor(
              async () =>
                (await slowPage.evaluate(
                  'window.innerWidth === 700 && window.innerHeight === 500',
                )) === true,
              4_000,
            ),
          );
          assert.equal(slowPopupRequests, 1);

          yield* slowViewer.detach;
          yield* surfaces.deleteSurface(slowSurfaceId);

          // 5. Navigating a pending slow popup to /typed aborts the slow response and loads /typed once.
          yield* clickViewer(openerViewer, 50, 205);
          yield* Effect.tryPromise(() => waitFor(() => openerPopups.length === 3, 5_000));
          const navSurfaceId = openerPopups[2]!.surfaceId;
          const navDetail = yield* surfaces.getSurfaceDetail(navSurfaceId);
          const navSession = navDetail.panes[0]?.session;
          if (navSession?.kind !== 'browser_session') {
            throw new Error('Expected browser_session on slow-nav popup pane');
          }
          const navStates: BrowserLiveState[] = [];
          const navViewer = yield* browsers.attachViewer(navSession.browserSession.targetId, {
            id: 'v-slow-nav',
            onState: (s) => navStates.push(s),
          });
          yield* browsers.navigate(navSession.browserSession.targetId, `${baseUrl}/typed`);
          yield* Effect.tryPromise(() =>
            waitFor(() => {
              const latest = navStates[navStates.length - 1];
              return (
                latest?.title === 'Typed Page' &&
                latest.status === 'ready' &&
                latest.isLoading === false
              );
            }, 6_000),
          );
          assert.equal(typedPageRequests, 1);
          yield* navViewer.detach;
          yield* surfaces.deleteSurface(navSurfaceId);

          // 6. Slow attachment popup (2.6 s -> surface at 2 s, download at 2.6 s) settles isLoading: false and status: 'ready'.
          yield* clickViewer(openerViewer, 50, 245);
          yield* Effect.tryPromise(() => waitFor(() => openerPopups.length === 4, 5_000));
          const slowDlSurfaceId = openerPopups[3]!.surfaceId;
          const slowDlDetail = yield* surfaces.getSurfaceDetail(slowDlSurfaceId);
          const slowDlSession = slowDlDetail.panes[0]?.session;
          if (slowDlSession?.kind !== 'browser_session') {
            throw new Error('Expected browser_session on slow-attachment popup pane');
          }
          const slowDlStates: BrowserLiveState[] = [];
          const slowDlItems: TrackedDownloadState[] = [];
          const slowDlViewer = yield* browsers.attachViewer(slowDlSession.browserSession.targetId, {
            id: 'v-slow-dl',
            onState: (s) => slowDlStates.push(s),
            onDownload: (d) => slowDlItems.push(d),
          });
          yield* Effect.tryPromise(() =>
            waitFor(
              () =>
                slowDlItems.some(
                  (d) => d.fileName === 'slow-report.txt' && d.state === 'completed',
                ),
              6_000,
            ),
          );
          yield* Effect.tryPromise(() =>
            waitFor(() => {
              const latest = slowDlStates[slowDlStates.length - 1];
              return latest?.status === 'ready' && latest.isLoading === false;
            }, 5_000),
          );
          assert.equal(slowAttachmentRequests, 1);
          yield* slowDlViewer.detach;
          yield* surfaces.deleteSurface(slowDlSurfaceId);

          // 7. Pending slow popup closed by opener (`w.close()`) removes its surface cleanly.
          yield* clickViewer(openerViewer, 50, 285);
          yield* Effect.tryPromise(() => waitFor(() => openerPopups.length === 5, 5_000));
          const closedPendingSurfaceId = openerPopups[4]!.surfaceId;
          yield* Effect.tryPromise(() => openerPage.evaluate('window.pendingWin?.close()'));
          yield* Effect.tryPromise(() =>
            waitFor(async () => {
              const res = await Effect.runPromise(
                surfaces.getSurfaceDetail(closedPendingSurfaceId).pipe(Effect.result),
              );
              return res._tag === 'Failure';
            }, 5_000),
          );

          // 8. Popup whose first load hits a refused port reports `navigationError` instead of ready.
          yield* clickViewer(openerViewer, 50, 325);
          yield* Effect.tryPromise(() => waitFor(() => openerPopups.length === 6, 5_000));
          const refusedSurfaceId = openerPopups[5]!.surfaceId;
          const refusedDetail = yield* surfaces.getSurfaceDetail(refusedSurfaceId);
          const refusedSession = refusedDetail.panes[0]?.session;
          if (refusedSession?.kind !== 'browser_session') {
            throw new Error('Expected browser_session on refused popup pane');
          }
          const refusedStates: BrowserLiveState[] = [];
          const refusedViewer = yield* browsers.attachViewer(
            refusedSession.browserSession.targetId,
            {
              id: 'v-refused-first',
              onState: (s) => refusedStates.push(s),
            },
          );
          yield* Effect.tryPromise(() =>
            waitFor(() => {
              const latest = refusedStates[refusedStates.length - 1];
              return (
                latest?.navigationError !== null &&
                latest?.navigationError !== undefined &&
                /ERR_CONNECTION_REFUSED|ERR_FAILED/.test(latest.navigationError.errorText) &&
                latest.isLoading === false
              );
            }, 6_000),
          );
          yield* refusedViewer.detach;
          yield* surfaces.deleteSurface(refusedSurfaceId);

          // 9. Refused address typed into a pending slow popup reports `navigationError`.
          yield* clickViewer(openerViewer, 50, 205);
          yield* Effect.tryPromise(() => waitFor(() => openerPopups.length === 7, 5_000));
          const refusedTypedSurfaceId = openerPopups[6]!.surfaceId;
          const refusedTypedDetail = yield* surfaces.getSurfaceDetail(refusedTypedSurfaceId);
          const refusedTypedSession = refusedTypedDetail.panes[0]?.session;
          if (refusedTypedSession?.kind !== 'browser_session') {
            throw new Error('Expected browser_session on refused-typed popup pane');
          }
          const refusedTypedStates: BrowserLiveState[] = [];
          const refusedTypedViewer = yield* browsers.attachViewer(
            refusedTypedSession.browserSession.targetId,
            {
              id: 'v-refused-typed',
              onState: (s) => refusedTypedStates.push(s),
            },
          );
          yield* browsers.navigate(refusedTypedSession.browserSession.targetId, refusedUrl);
          yield* Effect.tryPromise(() =>
            waitFor(() => {
              const latest = refusedTypedStates[refusedTypedStates.length - 1];
              return (
                latest?.navigationError !== null &&
                latest?.navigationError !== undefined &&
                latest.navigationError.url === refusedUrl &&
                /ERR_CONNECTION_REFUSED|ERR_FAILED/.test(latest.navigationError.errorText) &&
                latest.isLoading === false
              );
            }, 6_000),
          );
          yield* refusedTypedViewer.detach;
          yield* surfaces.deleteSurface(refusedTypedSurfaceId);

          yield* openerViewer.detach;
          yield* surfaces.deleteSurface(openerPane.surfaceId);
          yield* Effect.tryPromise(() =>
            waitFor(async () => (await countOpenChromiumPages(host)) === 0),
          );
        }).pipe(
          Effect.scoped,
          Effect.provide(makeLiveBrowserWithSurfacesLayer(dataRoot, installed)),
        ),
      );
    } finally {
      await server.close();
      await crossOriginServer.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  },
);

async function createLiveWorktree(dataRoot: string) {
  const rootPath = join(dataRoot, 'repo');
  mkdirSync(rootPath, { recursive: true });
  return Effect.gen(function* () {
    const projects = yield* ProjectRepository;
    const { id: projectId } = yield* projects.createProject({
      name: 'repo',
      rootPath,
      kind: 'folder',
    });
    yield* projects.reconcileProjectWorktrees({
      projectId,
      discovered: [{ path: rootPath, branch: null, head: null }],
    });
    return (yield* projects.listWorktrees).find((w) => w.projectId === projectId)!;
  });
}

const urlArtifact = (url: string) =>
  ({
    key: url,
    source: 'url',
    format: 'html',
    name: url,
    displayPath: url,
    location: url,
  }) as const;

const fileArtifact = (path: string) =>
  ({
    key: path,
    source: 'file',
    format: 'html',
    name: 'report.html',
    displayPath: 'out/report.html',
    location: path,
  }) as const;

test(
  '26. Phase 6: promoting a sidebar page keeps typed text, scroll and script state, and requests nothing again',
  { skip: SKIP_REASON, timeout: 60_000 },
  async () => {
    const installed = await ensureProvisionedChromium();
    const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-chromium-promote-'));
    const requests: string[] = [];
    const server = await startHttpServer((req, res) => {
      requests.push(req.url ?? '');
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><title>Report</title><body style="height:4000px">
        <input id="note" style="position:fixed;left:20px;top:20px;width:160px;height:30px">
        <script>window.loads = (window.loads ?? 0) + 1;</script>`);
    });
    try {
      const seed = await createLiveWorktree(dataRoot);
      let worktreeId = 0;
      await Effect.runPromise(
        Effect.gen(function* () {
          const surfaces = yield* SurfaceService;
          const browsers = yield* BrowserService;
          const host = yield* ChromiumHost;
          const wt = yield* seed;
          worktreeId = wt.id;
          const artifact = urlArtifact(`${server.origin}/report`);
          const sidebar = yield* browsers.createArtifactPreview({
            worktreeId: wt.id,
            artifact,
            fragment: 'results',
          });
          assert.equal(sidebar.url, `${server.origin}/report#results`);
          const states: BrowserLiveState[] = [];
          const viewer = yield* browsers.attachViewer(sidebar.targetId, {
            id: 'sidebar',
            onState: (state) => states.push(state),
          });
          yield* Effect.tryPromise(() => waitFor(() => states.at(-1)?.title === 'Report'));
          const conn = (yield* host.currentConnection)!;
          const page = conn.context.pages().find((p) => p.url().startsWith(server.origin))!;

          // Typed through the viewer, as a person would.
          for (const [action, buttons] of [
            ['down', 1],
            ['up', 0],
          ] as const) {
            yield* viewer.handleInput({
              type: 'mouse',
              action,
              x: 60,
              y: 35,
              button: 'left',
              buttons,
              clickCount: 1,
              modifiers: 0,
            });
          }
          yield* viewer.handleInput({ type: 'insertText', text: 'half-written' });
          yield* Effect.tryPromise(() =>
            page.evaluate("window.counter = 41; location.hash = 'live'; scrollTo(0, 1200)"),
          );
          const read = () =>
            page.evaluate(
              '({ text: document.getElementById("note").value, scroll: scrollY, counter: window.counter, loads: window.loads })',
            );
          const before = { text: 'half-written', scroll: 1200, counter: 41, loads: 1 };
          assert.deepEqual(yield* Effect.tryPromise(read), before);
          const requestsBefore = [...requests];

          const promoted = yield* surfaces.promoteBrowserArtifact({
            worktreeId: wt.id,
            ephemeralTargetId: sidebar.targetId,
            artifact,
            fragment: 'ignored',
          });
          const durableStates: BrowserLiveState[] = [];
          yield* browsers.attachViewer(promoted.targetId, {
            id: 'surface',
            onState: (state) => durableStates.push(state),
          });
          yield* Effect.tryPromise(() => waitFor(() => durableStates.at(-1)?.status === 'ready'));

          assert.deepEqual(yield* Effect.tryPromise(read), before);
          assert.deepEqual(requests, requestsBefore);
          assert.equal(page.isClosed(), false);
          assert.equal(yield* Effect.promise(() => countOpenChromiumPages(host)), 1);
          const detail = yield* surfaces.getSurfaceDetail(promoted.surfaceId);
          const session = detail.panes[0]?.session;
          assert.equal(session?.kind, 'browser_session');
          assert.equal(
            session?.kind === 'browser_session' ? session.browserSession.lastUrl : null,
            `${server.origin}/report#live`,
          );
          // Past the idle expiry of a sidebar page, which this no longer is.
          yield* Effect.sleep(Duration.seconds(11));
          assert.deepEqual(yield* Effect.tryPromise(read), before);
        }).pipe(
          Effect.scoped,
          Effect.provide(makeLiveBrowserWithSurfacesLayer(dataRoot, installed)),
        ),
      );

      // After a restart, the pane still says which artifact it came from, which is how the chip finds it.
      await Effect.runPromise(
        Effect.gen(function* () {
          const repository = yield* SurfaceRepository;
          const [placed, ...others] = yield* repository.listPlacedBrowserSessions(worktreeId);
          assert.deepEqual(others, []);
          assert.equal(placed?.session.originArtifactKey, `${server.origin}/report`);
        }).pipe(
          Effect.scoped,
          Effect.provide(makeLiveBrowserWithSurfacesLayer(dataRoot, installed)),
        ),
      );
    } finally {
      await server.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  },
);

test(
  '27. Phase 6: an HTML file loads its own styles and scripts, Reload shows an edit, and a deleted file says so until it is back',
  { skip: SKIP_REASON, timeout: 60_000 },
  async () => {
    const installed = await ensureProvisionedChromium();
    const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-chromium-report-'));
    try {
      const seed = await createLiveWorktree(dataRoot);
      const file = join(dataRoot, 'repo', 'report one.html');
      const write = (title: string) =>
        writeFileSync(
          file,
          `<!doctype html><title>${title}</title><link rel="stylesheet" href="style.css"><h1>x</h1><script src="app.js"></script>`,
        );
      writeFileSync(join(dataRoot, 'repo', 'style.css'), 'h1 { color: rgb(1, 2, 3) }');
      writeFileSync(join(dataRoot, 'repo', 'app.js'), "document.body.dataset.ran = 'yes';");
      write('First');
      await Effect.runPromise(
        Effect.gen(function* () {
          const browsers = yield* BrowserService;
          const surfaces = yield* SurfaceService;
          const host = yield* ChromiumHost;
          const wt = yield* seed;
          const sidebar = yield* browsers.createArtifactPreview({
            worktreeId: wt.id,
            artifact: fileArtifact(file),
          });
          const states: BrowserLiveState[] = [];
          yield* browsers.attachViewer(sidebar.targetId, {
            id: 'sidebar',
            onState: (state) => states.push(state),
          });
          const titled = (title: string) =>
            Effect.tryPromise(() =>
              waitFor(() => states.at(-1)?.title === title && !states.at(-1)?.isLoading),
            );
          yield* titled('First');
          const conn = (yield* host.currentConnection)!;
          const page = conn.context.pages().find((p) => p.url().startsWith('file:'))!;
          assert.deepEqual(
            yield* Effect.tryPromise(() =>
              page.evaluate(
                '[getComputedStyle(document.querySelector("h1")).color, document.body.dataset.ran]',
              ),
            ),
            ['rgb(1, 2, 3)', 'yes'],
          );

          write('Second');
          yield* browsers.reload(sidebar.targetId, false);
          yield* titled('Second');

          rmSync(file);
          yield* browsers.reload(sidebar.targetId, false);
          yield* Effect.tryPromise(() => waitFor(() => states.at(-1)?.navigationError !== null));
          assert.match(states.at(-1)!.navigationError!.errorText, /ERR_FILE_NOT_FOUND/);
          assert.equal(states.at(-1)!.navigationError!.url, sidebar.url);

          write('Third');
          yield* browsers.reload(sidebar.targetId, false);
          yield* titled('Third');
          assert.equal(states.at(-1)!.navigationError, null);

          // The page is still on screen, so it can move even though its file has gone.
          rmSync(file);
          const promoted = yield* surfaces.promoteBrowserArtifact({
            worktreeId: wt.id,
            ephemeralTargetId: sidebar.targetId,
            artifact: fileArtifact(file),
          });
          assert.equal(yield* Effect.tryPromise(() => page.title()), 'Third');
          assert.equal(promoted.worktreeId, wt.id);
        }).pipe(
          Effect.scoped,
          Effect.provide(makeLiveBrowserWithSurfacesLayer(dataRoot, installed)),
        ),
      );
    } finally {
      rmSync(dataRoot, { recursive: true, force: true });
    }
  },
);

test(
  '28. Phase 6: rapid open, close, switch and promote leave only the pages a person can see',
  { skip: SKIP_REASON, timeout: 90_000 },
  async () => {
    const installed = await ensureProvisionedChromium();
    const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-chromium-sequences-'));
    const server = await startHttpServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><title>${req.url}</title>`);
    });
    try {
      const seed = await createLiveWorktree(dataRoot);
      await Effect.runPromise(
        Effect.gen(function* () {
          const surfaces = yield* SurfaceService;
          const repository = yield* SurfaceRepository;
          const browsers = yield* BrowserService;
          const host = yield* ChromiumHost;
          const wt = yield* seed;
          const open = (path: string) =>
            browsers.createArtifactPreview({
              worktreeId: wt.id,
              artifact: urlArtifact(`${server.origin}/${path}`),
            });
          const promote = (path: string, targetId: Effect.Success<ReturnType<typeof open>>) =>
            surfaces.promoteBrowserArtifact({
              worktreeId: wt.id,
              ephemeralTargetId: targetId.targetId,
              artifact: urlArtifact(`${server.origin}/${path}`),
            });

          // Closed the moment they opened, several at once, and a request abandoned while it was being answered.
          yield* Effect.forEach(
            Array.from({ length: 6 }, (_, index) => index),
            (index) =>
              open(`closed-${index}`).pipe(
                Effect.flatMap((page) => browsers.closeEphemeral(page.targetId)),
              ),
            { concurrency: 6 },
          );
          const abandoned = yield* open('abandoned').pipe(Effect.forkChild);
          yield* Effect.yieldNow;
          yield* Fiber.interrupt(abandoned);

          // A promotion raced by a close of the same page.
          const raced = yield* open('raced');
          const [racedSurface] = yield* Effect.all(
            [promote('raced', raced), browsers.closeEphemeral(raced.targetId)],
            { concurrency: 2 },
          );
          // Switching: the next page opens while the last one closes, and the last of them is promoted.
          let shown = yield* open('switch-0');
          for (const index of [1, 2, 3]) {
            const [next] = yield* Effect.all(
              [open(`switch-${index}`), browsers.closeEphemeral(shown.targetId)],
              { concurrency: 2 },
            );
            shown = next;
          }
          const kept = yield* promote('switch-3', shown);
          // Its owner's late close must not reach the promoted page.
          yield* browsers.closeEphemeral(shown.targetId);

          const visible = yield* open('visible');
          yield* browsers.attachViewer(visible.targetId, { id: 'sidebar' });
          for (const surface of [racedSurface, kept]) {
            yield* browsers.attachViewer(surface.targetId, { id: `pane-${surface.paneId}` });
          }

          // Whatever nobody watches expires after 10 seconds.
          yield* Effect.tryPromise(() =>
            waitFor(async () => (await countOpenChromiumPages(host)) === 3, 20_000),
          );
          yield* Effect.sleep(Duration.seconds(2));
          assert.equal(yield* Effect.promise(() => countOpenChromiumPages(host)), 3);
          const conn = (yield* host.currentConnection)!;
          assert.deepEqual(
            conn.context
              .pages()
              .map((page) => page.url())
              .filter((url) => url.startsWith(server.origin))
              .sort(),
            ['raced', 'switch-3', 'visible'].map((path) => `${server.origin}/${path}`),
          );
          assert.equal((yield* repository.listPlacedBrowserSessions(wt.id)).length, 2);
        }).pipe(
          Effect.scoped,
          Effect.provide(makeLiveBrowserWithSurfacesLayer(dataRoot, installed)),
        ),
      );
    } finally {
      await server.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  },
);

test(
  '29. DevTools element highlights are painted into delivered frames, by node and by inspect mode',
  { skip: SKIP_REASON, timeout: 60_000 },
  async () => {
    const installed = await ensureProvisionedChromium();
    const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-chromium-highlight-'));
    const server = await startHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><title>Highlight</title>
        <body style="margin:0;padding:150px 0 0 200px;background:#fff">
        <div id="box" style="width:200px;height:150px;background:#ccc"></div>`);
    });
    try {
      const seed = await createLiveWorktree(dataRoot);
      await Effect.runPromise(
        Effect.gen(function* () {
          const surfaces = yield* SurfaceService;
          const browsers = yield* BrowserService;
          const host = yield* ChromiumHost;
          const wt = yield* seed;
          const pane = yield* surfaces.openBrowser({
            worktreeId: wt.id,
            placement: { kind: 'new_surface' },
            initialUrl: `${server.origin}/`,
          });
          let latest: Uint8Array | null = null;
          const viewer = yield* browsers.attachViewer(pane.targetId, {
            id: 'viewer',
            onFrame: (frame) => {
              latest = frame.data;
              void Effect.runPromise(frame.ack);
            },
          });
          yield* viewer.handleInput({ type: 'resize', width: 640, height: 480 });

          const conn = yield* host.ensureStarted;
          const page = (yield* Effect.tryPromise(() =>
            waitFor(() => conn.context.pages().find((p) => p.url() === `${server.origin}/`)),
          ))!;
          /** How much bluer than grey the box's centre is in the newest frame: 0 plain, about 70 highlighted. */
          const boxBlueness = async () => {
            if (!latest) return null;
            const base64 = Buffer.from(latest).toString('base64');
            return (await page.evaluate(`(async () => {
              const blob = await (await fetch('data:image/jpeg;base64,${base64}')).blob();
              const bitmap = await createImageBitmap(blob);
              if (bitmap.width !== 1280) return null;
              const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d');
              context.drawImage(bitmap, 0, 0);
              const [r, , b] = context.getImageData(600, 450, 1, 1).data;
              return b - r;
            })()`)) as number | null;
          };
          const waitForBox = (highlighted: boolean) =>
            Effect.tryPromise(() =>
              waitFor(async () => {
                const blueness = await boxBlueness();
                return blueness !== null && (highlighted ? blueness > 30 : Math.abs(blueness) < 10);
              }),
            );
          yield* waitForBox(false);

          const highlightConfig = { contentColor: { r: 111, g: 168, b: 220, a: 0.66 } };
          yield* Effect.tryPromise(async () => {
            const cdp = await conn.context.newCDPSession(page);
            await cdp.send('DOM.enable');
            await cdp.send('Overlay.enable');
            const { root } = await cdp.send('DOM.getDocument');
            const { nodeId } = await cdp.send('DOM.querySelector', {
              nodeId: root.nodeId,
              selector: '#box',
            });
            await cdp.send('Overlay.highlightNode', { nodeId, highlightConfig });
            await Effect.runPromise(waitForBox(true));
            await cdp.send('Overlay.hideHighlight');
            await Effect.runPromise(waitForBox(false));
            await cdp.send('Overlay.setInspectMode', { mode: 'searchForNode', highlightConfig });
          });
          for (const x of [280, 290, 300]) {
            yield* viewer.handleInput({
              type: 'mouse',
              action: 'move',
              x,
              y: 225,
              button: 'none',
              buttons: 0,
              clickCount: 0,
              modifiers: 0,
            });
          }
          yield* waitForBox(true);
        }).pipe(
          Effect.scoped,
          Effect.provide(makeLiveBrowserWithSurfacesLayer(dataRoot, installed)),
        ),
      );
    } finally {
      await server.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  },
);

async function withLiveCdpServer<A>(
  dataRoot: string,
  installed: ResolvedTool,
  options: { readonly agentLeaseMs?: number },
  body: (ctx: {
    readonly origin: string;
    readonly wsOrigin: string;
    readonly run: <R, E>(
      effect: Effect.Effect<
        R,
        E,
        BrowserService | SurfaceService | ChromiumHost | ProjectRepository
      >,
    ) => Promise<R>;
  }) => Promise<A>,
): Promise<A> {
  const layer = makeLiveBrowserWithSurfacesLayer(dataRoot, installed, options);
  let capturedRuntime!: RouteRuntime<
    BrowserService | SurfaceService | ChromiumHost | ProjectRepository
  >;
  return await withListeningServer(
    layer.pipe(Layer.orDie),
    (fastify, runtime) => {
      capturedRuntime = runtime as RouteRuntime<
        BrowserService | SurfaceService | ChromiumHost | ProjectRepository
      >;
      void fastify.register(websocket);
      void fastify.register((app, _opts, done) => {
        registerBrowserRoutes(app, runtime);
        registerCdpProxy(app, runtime);
        done();
      });
    },
    async (server) =>
      await body({
        origin: server.origin,
        wsOrigin: server.origin.replace(/^http/u, 'ws'),
        run: (effect) => capturedRuntime.runPromise(effect.pipe(Effect.orDie)),
      }),
  );
}

function resolveAgentBrowserBinary(): { readonly bin: string; readonly version: string } | null {
  const candidates = [process.env.ISAGI_AGENT_BROWSER_BIN, 'agent-browser'].filter(
    (v): v is string => typeof v === 'string' && v.length > 0,
  );
  for (const candidate of candidates) {
    try {
      const out = execFileSync(candidate, ['--version'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 5_000,
      }).trim();
      const match = /(\d+)\.(\d+)\.(\d+)/u.exec(out);
      if (!match) continue;
      const major = Number(match[1]);
      const minor = Number(match[2]);
      if (major > 0 || minor >= 37) {
        return { bin: candidate, version: `${match[1]}.${match[2]}.${match[3]}` };
      }
    } catch {
      // Binary not available on this candidate path.
    }
  }
  return null;
}

function runAgentBrowser(
  bin: string,
  args: readonly string[],
  timeoutMs = 20_000,
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`agent-browser timed out: ${args.join(' ')}\nstderr: ${stderr}`));
    }, timeoutMs);
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

test(
  '30. Playwright connectOverCDP end-to-end: isolation, OOPIF/worker, concurrent viewer, metrics mirror, 423/4001/4408, lease renewal, and mobile restore',
  { skip: SKIP_REASON, timeout: 120_000 },
  async () => {
    const installed = await ensureProvisionedChromium();
    const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-chromium-cdp-pw-'));
    const iframeServer = await startHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><title>ChildFrame</title><div id="frame-text">cross-origin-ok</div>');
    });
    const appServer = await startHttpServer((req, res) => {
      if (req.url === '/shared-worker.js') {
        res.writeHead(200, { 'content-type': 'application/javascript' });
        res.end(`
          let count = 0;
          onconnect = (e) => {
            const port = e.ports[0];
            port.onmessage = () => { count += 1; port.postMessage(count); };
          };
        `);
        return;
      }
      if (req.url === '/worker.js') {
        res.writeHead(200, { 'content-type': 'application/javascript' });
        res.end(`self.onmessage = (e) => self.postMessage('pong:' + e.data);`);
        return;
      }
      if (req.url === '/pane-b') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(`<!doctype html><title>PaneB</title><div id="b">sibling</div>
          <script>
            const sw = new SharedWorker('/shared-worker.js');
            window.__pingShared = () => new Promise((r) => {
              sw.port.onmessage = (e) => r(e.data);
              sw.port.postMessage('inc');
            });
          </script>`);
        return;
      }
      if (req.url === '/popup') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<!doctype html><title>PopupPage</title><div id="pop">popup-ok</div>');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>PaneA</title>
        <body style="margin:0;background:#fff">
          <div id="status">initial</div>
          <button id="btn" onclick="document.getElementById('status').textContent='clicked';document.body.style.background='#1188ff'">Go</button>
          <button id="open-popup" onclick="window.open('/popup', '_blank')">OpenPopup</button>
          <iframe id="child" src="${iframeServer.origin}/"></iframe>
        </body>`);
    });

    try {
      const seed = await createLiveWorktree(dataRoot);
      await withLiveCdpServer(
        dataRoot,
        installed,
        { agentLeaseMs: 2_500 },
        async ({ wsOrigin, run }) => {
          const wt = await run(seed);
          const paneA = await run(
            SurfaceService.use((s) =>
              s.openBrowser({
                worktreeId: wt.id,
                placement: { kind: 'new_surface' },
                initialUrl: `${appServer.origin}/`,
                initialControl: 'agent',
              }),
            ),
          );
          const paneB = await run(
            SurfaceService.use((s) =>
              s.openBrowser({
                worktreeId: wt.id,
                placement: { kind: 'new_surface' },
                initialUrl: `${appServer.origin}/pane-b`,
                initialControl: 'human',
              }),
            ),
          );

          // Boot paneB and start its SharedWorker so we can verify non-interference across panes.
          await run(BrowserService.use((s) => s.ensureLiveTarget(paneB.browserSessionId)));
          const conn = await run(ChromiumHost.use((h) => h.ensureStarted));
          const hostPageB = (await waitFor(() =>
            conn.context.pages().find((p) => p.url() === `${appServer.origin}/pane-b`),
          ))!;
          const swBefore = await hostPageB.evaluate('window.__pingShared()');
          assert.equal(swBefore, 1);

          // Attach Isagi live viewer to paneA
          let viewerFrames = 0;
          let latestFrame: Uint8Array | null = null;
          const viewerStates: BrowserLiveState[] = [];
          const viewer = await run(
            BrowserService.use((s) =>
              s.attachViewer(paneA.targetId, {
                id: 'live-viewer',
                onFrame: (frame) => {
                  viewerFrames += 1;
                  latestFrame = frame.data;
                  void Effect.runPromise(frame.ack);
                },
                onState: (st) => viewerStates.push(st),
              }),
            ),
          );
          const hostPageA = (await waitFor(() =>
            conn.context.pages().find((p) => p.url() === `${appServer.origin}/`),
          ))!;

          // Subscribe to PopupGate events to verify popups opened while Playwright is attached are handled cleanly
          const popupEvents: PopupEvent[] = [];
          const popupFiber = await run(
            BrowserService.use((s) =>
              Stream.runForEach(s.popupEvents, (ev) =>
                Effect.sync(() => {
                  popupEvents.push(ev);
                }),
              ).pipe(Effect.forkDetach),
            ),
          );

          const infoA = await run(
            SurfaceService.use((s) => s.getBrowserInfo(paneA.browserSessionId)),
          );
          const wsUrlA = `${wsOrigin}${infoA.cdp.path}?token=${infoA.cdp.token}`;

          // 1. Connect Playwright over scoped CDP: strict target isolation, OOPIF, post-connect Worker, blocked methods
          const pwBrowser = await playwrightChromium.connectOverCDP(wsUrlA);
          try {
            const pages = pwBrowser.contexts().flatMap((c) => c.pages());
            assert.equal(pages.length, 1, 'Playwright must see ONLY paneA, never sibling paneB');
            const page = pages[0]!;
            await waitFor(async () => (await page.title()) === 'PaneA');

            // OOPIF cross-origin iframe readable
            const frameText = await page
              .frameLocator('#child')
              .locator('#frame-text')
              .textContent();
            assert.equal(frameText, 'cross-origin-ok');

            // Post-connect dedicated Worker works
            const workerReply = await page.evaluate(`new Promise((resolve) => {
              const w = new Worker('/worker.js');
              w.onmessage = (e) => {
                w.terminate();
                resolve(String(e.data));
              };
              w.postMessage('hello');
            })`);
            assert.equal(workerReply, 'pong:hello');

            // Blocked CDP commands fail with -32000
            const cdp = await page.context().newCDPSession(page);
            for (const method of ['Target.createTarget', 'Page.close', 'Browser.close']) {
              await assert.rejects(
                () =>
                  cdp.send(
                    method as never,
                    method === 'Target.createTarget'
                      ? ({ url: 'about:blank' } as never)
                      : undefined,
                  ),
                /-32000|blocked/u,
              );
            }

            // Concurrent Page.captureScreenshot + Page.startScreencast alongside Isagi viewer
            const framesBefore = viewerFrames;
            await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 50 });
            const shot = await page.screenshot();
            assert.ok(shot.byteLength > 100);
            await cdp.send('Page.stopScreencast');

            // Consecutive agent resizes + DOM burst -> viewer receives mirrored viewport & settled crisp still
            await page.setViewportSize({ width: 900, height: 640 });
            await page.setViewportSize({ width: 760, height: 520 });
            await page.click('#btn');
            assert.equal(await page.textContent('#status'), 'clicked');
            await waitFor(async () => {
              const latest = viewerStates.at(-1);
              if (
                !latest ||
                latest.viewport.width !== 760 ||
                latest.viewport.height !== 520 ||
                viewerFrames <= framesBefore ||
                !latestFrame
              ) {
                return false;
              }
              const base64 = Buffer.from(latestFrame).toString('base64');
              const metrics = (await hostPageA.evaluate(`(async () => {
                const blob = await (await fetch('data:image/jpeg;base64,${base64}')).blob();
                const bitmap = await createImageBitmap(blob);
                const ctx = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d');
                ctx.drawImage(bitmap, 0, 0);
                const [r, g, b] = ctx.getImageData(Math.floor(bitmap.width / 2), Math.floor(bitmap.height / 2), 1, 1).data;
                return { w: bitmap.width, h: bitmap.height, r, g, b };
              })()`)) as { w: number; h: number; r: number; g: number; b: number };
              const aspectMatches = Math.abs(metrics.w / metrics.h - 760 / 520) < 0.03;
              const isBlue = metrics.b - metrics.r > 150;
              return aspectMatches && isBlue;
            }, 8_000);

            // PopupGate non-interference: triggering window.open while Playwright is attached
            // delivers popup_ready without leaking the popup page into paneA's Playwright context.
            await page.click('#open-popup');
            await waitFor(() => popupEvents.some((ev) => ev.kind === 'popup_ready'), 5_000);
            assert.equal(
              pwBrowser.contexts().flatMap((c) => c.pages()).length,
              1,
              'Popup must not leak into paneA Playwright session',
            );

            // Lone screenshot renews the 2.5 s lease (wait 1.6 s, screenshot, wait 1.6 s -> still alive!)
            await new Promise((r) => setTimeout(r, 1_600));
            await page.screenshot();
            await new Promise((r) => setTimeout(r, 1_600));
            assert.equal(await page.title(), 'PaneA', 'lone screenshot should renew lease');

            // Sibling paneB SharedWorker remained alive & unharmed
            assert.equal(await hostPageB.evaluate('window.__pingShared()'), 2);
          } finally {
            await pwBrowser.close();
          }

          // 2. Take control -> 423 refusal while human holds control -> release -> reconnect -> 4001 takeover eviction
          await run(BrowserService.use((s) => s.takeControl(paneA.browserSessionId)));
          await assert.rejects(() => playwrightChromium.connectOverCDP(wsUrlA), /423/u);

          // Set mobile device preset before agent connects so we verify post-departure mobile restore
          await run(
            BrowserService.use((s) =>
              s.setDevicePreset(paneA.targetId, {
                presetId: 'mobile_standard',
                orientation: 'portrait',
                width: null,
                height: null,
              }),
            ),
          );
          await run(BrowserService.use((s) => s.releaseControl(paneA.browserSessionId, 'human')));

          const pw2 = await playwrightChromium.connectOverCDP(wsUrlA);
          const disconnected2 = new Promise<void>((resolve) =>
            pw2.once('disconnected', () => resolve()),
          );
          const p2 = pw2.contexts()[0]!.pages()[0]!;
          await p2.setViewportSize({ width: 800, height: 600 });
          // Wait until the 800x600 override is actually mirrored before taking control
          await waitFor(() => viewerStates.at(-1)?.viewport.width === 800, 5_000);
          // Trigger an overlapping screenshot capture right as takeover/departure runs
          const overlappingShot = p2.screenshot().catch(() => null);
          await run(BrowserService.use((s) => s.takeControl(paneA.browserSessionId)));
          await disconnected2;
          await overlappingShot;

          // Verify real page mobile device state (viewport width 390, touch points, mobile platform) restored after departure
          await waitFor(async () => {
            const state = (await hostPageA.evaluate(`({
              width: window.innerWidth,
              maxTouchPoints: navigator.maxTouchPoints,
              platform: navigator.platform,
            })`)) as { width: number; maxTouchPoints: number; platform: string };
            return (
              viewerStates.at(-1)?.viewport.width === 390 &&
              state.width === 390 &&
              state.maxTouchPoints > 0 &&
              state.platform === 'Linux armv81'
            );
          }, 8_000);

          // 3. Idle connection without renewing commands expires with 4408 and can reconnect cleanly
          await run(BrowserService.use((s) => s.releaseControl(paneA.browserSessionId, 'human')));
          const idleWs = new WebSocket(wsUrlA);
          const idleClosed = new Promise<{ code: number; reason: string }>((resolve) => {
            idleWs.addEventListener('close', (e) => resolve({ code: e.code, reason: e.reason }), {
              once: true,
            });
          });
          await new Promise<void>((resolve, reject) => {
            idleWs.addEventListener('open', () => resolve(), { once: true });
            idleWs.addEventListener('error', () => reject(new Error('idle ws failed')), {
              once: true,
            });
          });
          const expired = await idleClosed;
          assert.equal(expired.code, 4408);
          assert.equal(expired.reason, 'BROWSER_CONTROL_LEASE_EXPIRED');

          // Reconnect after 4408 succeeds cleanly
          const pw3 = await playwrightChromium.connectOverCDP(wsUrlA);
          try {
            assert.equal(pw3.contexts()[0]!.pages().length, 1);
          } finally {
            await pw3.close();
          }

          await run(Fiber.interrupt(popupFiber));
          await run(viewer.detach);
        },
      );
    } finally {
      await appServer.close();
      await iframeServer.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  },
);

const AGENT_BROWSER = resolveAgentBrowserBinary();

test(
  `31. agent-browser >= 0.37.0 (--cdp) end-to-end (${AGENT_BROWSER ? `v${AGENT_BROWSER.version}` : 'unavailable'})`,
  {
    skip:
      SKIP_REASON ||
      (!AGENT_BROWSER
        ? 'agent-browser >= 0.37.0 not found on PATH or ISAGI_AGENT_BROWSER_BIN'
        : false),
    timeout: 120_000,
  },
  async () => {
    const bin = AGENT_BROWSER!.bin;
    const installed = await ensureProvisionedChromium();
    const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-chromium-cdp-ab-'));
    const shotPath = join(dataRoot, 'shot.png');
    const videoPath = join(dataRoot, 'rec.webm');
    const sessionName = `isagi-ab-${Date.now()}`;

    const appServer = await startHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><title>AgentBrowserPage</title>
        <body style="margin:0;background:#fff">
          <div id="out">ready</div>
          <button id="go" onclick="document.getElementById('out').textContent='clicked-by-ab'">ClickMe</button>
        </body>`);
    });

    try {
      const seed = await createLiveWorktree(dataRoot);
      await withLiveCdpServer(
        dataRoot,
        installed,
        { agentLeaseMs: 4_000 },
        async ({ wsOrigin, run }) => {
          const wt = await run(seed);
          const pane = await run(
            SurfaceService.use((s) =>
              s.openBrowser({
                worktreeId: wt.id,
                placement: { kind: 'new_surface' },
                initialUrl: `${appServer.origin}/`,
                initialControl: 'agent',
              }),
            ),
          );

          let viewerFrames = 0;
          const viewer = await run(
            BrowserService.use((s) =>
              s.attachViewer(pane.targetId, {
                id: 'ab-viewer',
                onFrame: (frame) => {
                  viewerFrames += 1;
                  void Effect.runPromise(frame.ack);
                },
              }),
            ),
          );

          const info = await run(
            SurfaceService.use((s) => s.getBrowserInfo(pane.browserSessionId)),
          );
          const wsUrl = `${wsOrigin}${info.cdp.path}?token=${info.cdp.token}`;
          const ab = (...args: string[]) =>
            runAgentBrowser(bin, ['--session', sessionName, '--cdp', wsUrl, ...args]);

          try {
            // 1. Navigate, click, screenshot (verifying renewal across commands)
            const openRes = await ab('open', `${appServer.origin}/`);
            assert.equal(openRes.code, 0, `open failed: ${openRes.stderr}`);

            const clickRes = await ab('click', '#go');
            assert.equal(clickRes.code, 0, `click failed: ${clickRes.stderr}`);

            const textRes = await ab('get', 'text', '#out');
            assert.equal(textRes.code, 0, `get text failed: ${textRes.stderr}`);
            assert.match(textRes.stdout, /clicked-by-ab/u);

            // Wait 2.5 s (< 4 s lease), take screenshot -> renews lease via Browser.getVersion
            await new Promise((r) => setTimeout(r, 2_500));
            const shotRes = await ab('screenshot', shotPath);
            assert.equal(shotRes.code, 0, `screenshot failed: ${shotRes.stderr}`);
            await new Promise((r) => setTimeout(r, 2_200));
            // Still alive because screenshot renewed the 4 s lease!
            const stillAlive = await ab('get', 'title');
            assert.equal(
              stillAlive.code,
              0,
              `expected lease renewed after screenshot: ${stillAlive.stderr}`,
            );
            assert.match(stillAlive.stdout, /AgentBrowserPage/u);

            // 2. record start/stop alongside Isagi live viewer (requiring new viewer frames & non-empty video)
            const framesBeforeRec = viewerFrames;
            const recStart = await ab('record', 'start', videoPath);
            assert.equal(recStart.code, 0, `record start failed: ${recStart.stderr}`);
            await ab('eval', `document.body.style.background = '#22cc66'`);
            await waitFor(() => viewerFrames > framesBeforeRec, 5_000);
            const recStop = await ab('record', 'stop');
            assert.equal(recStop.code, 0, `record stop failed: ${recStop.stderr}`);
            assert.ok(
              existsSync(videoPath) && statSync(videoPath).size > 0,
              'record stop must produce a non-empty recording file',
            );

            // Start a second recording and stay idle past the 4 s shortened lease:
            // recording alone must NOT renew the lease.
            const videoPath2 = join(dataRoot, 'rec2.webm');
            const recStart2 = await ab('record', 'start', videoPath2);
            assert.equal(recStart2.code, 0, `second record start failed: ${recStart2.stderr}`);
            await waitFor(async () => {
              const ctrl = await run(
                BrowserService.use((s) => s.controlStateForSession(pane.browserSessionId)),
              );
              return ctrl.mode === 'unclaimed';
            }, 8_000);
            await ab('close').catch(() => {});

            // 3. 423 refusal while human holds control
            await run(BrowserService.use((s) => s.takeControl(pane.browserSessionId)));
            const blockedRes = await ab('get', 'title');
            assert.notEqual(blockedRes.code, 0, 'agent-browser must fail when human holds control');

            // 4. Release human -> reconnect -> 4001 takeover eviction verified -> reconnect -> real agent release-control
            await run(BrowserService.use((s) => s.releaseControl(pane.browserSessionId, 'human')));
            const reconnRes = await ab('get', 'title');
            assert.equal(reconnRes.code, 0, `reconnect failed: ${reconnRes.stderr}`);

            // Take control evicts agent-browser (4001): control flips to human and next command is refused
            await run(BrowserService.use((s) => s.takeControl(pane.browserSessionId)));
            const afterTakeover = await ab('get', 'title');
            assert.notEqual(
              afterTakeover.code,
              0,
              'agent-browser must be evicted after 4001 takeover',
            );

            // Reconnect cleanly, then test real release-control while agent actually holds the pane
            await run(BrowserService.use((s) => s.releaseControl(pane.browserSessionId, 'human')));
            const reconn2 = await ab('get', 'title');
            assert.equal(reconn2.code, 0, `second reconnect failed: ${reconn2.stderr}`);
            const released = await run(
              BrowserService.use((s) => s.releaseControl(pane.browserSessionId, 'agent')),
            );
            assert.equal(released.released, true);
            assert.equal(released.control.mode, 'unclaimed');
          } finally {
            await ab('close').catch(() => {});
          }

          await run(viewer.detach);
        },
      );
    } finally {
      await appServer.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  },
);

test(
  '32. The focused field is reported across field kinds, shadow roots, frames, movement and navigation, and never with its contents',
  { skip: SKIP_REASON, timeout: 90_000 },
  async () => {
    const installed = await ensureProvisionedChromium();
    const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-chromium-focus-'));
    const SECRET = 'made-up-value';
    const server = await startHttpServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      if (req.url === '/frame') {
        res.end('<body style="margin:0"><input id="inner" style="margin:7px;width:90px"></body>');
        return;
      }
      if (req.url === '/autofocus') {
        res.end('<title>Page</title><input autofocus>');
        return;
      }
      res.end(`<!doctype html><title>Page</title><body style="margin:0;height:3000px">
        <input id="text" value="${SECRET}" aria-label="${SECRET}" style="position:absolute;left:20px;top:30px;width:200px;height:24px;box-sizing:border-box">
        <input id="password" type="password" value="${SECRET}"><textarea id="area"></textarea>
        <div id="rich" contenteditable>x</div><div id="host"></div>
        <input id="readonly" readonly><input id="box" type="checkbox"><button id="button">b</button>
        <iframe id="same" src="/frame" style="position:absolute;left:100px;top:200px;border:3px solid"></iframe>
        <iframe id="cross" src="http://localhost:${new URL(`http://${req.headers.host}`).port}/frame" style="position:absolute;left:100px;top:400px;width:300px;height:100px;border:0"></iframe>
        <script>
          document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<input id="deep">';
        </script>`);
    });
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const host = yield* ChromiumHost;
          const live = yield* openLivePage(dataRoot, `${server.origin}/`);
          const seen: (BrowserPageFocus | null)[] = [];
          const watcher = yield* live.browser.attachViewer(live.targetId, {
            id: 'watcher',
            onPageFocus: (focus) => seen.push(focus),
          });
          const reports = (matches: (focus: BrowserPageFocus | null) => boolean) =>
            Effect.tryPromise(() =>
              waitFor(() => seen.length > 0 && matches(seen.at(-1) ?? null)),
            ).pipe(Effect.mapError(() => new Error(`last report: ${JSON.stringify(seen.at(-1))}`)));
          const isField = (password: boolean) => (focus: BrowserPageFocus | null) =>
            focus?.kind === 'field' && focus.password === password && focus.width > 0;
          const focus = (expression: string) => live.evaluate(`${expression}.focus()`);
          const byId = (id: string) => `document.getElementById('${id}')`;
          const clickAt = (x: number, y: number) =>
            Effect.forEach(['down', 'up'] as const, (action) =>
              live.viewer.handleInput({
                type: 'mouse',
                action,
                x,
                y,
                button: 'left',
                buttons: action === 'down' ? 1 : 0,
                clickCount: 1,
                modifiers: 0,
              }),
            );

          yield* focus(byId('text'));
          yield* reports((f) => isField(false)(f) && f?.x === 20 && f.y === 30);
          assert.deepEqual(seen.at(-1), {
            kind: 'field',
            password: false,
            x: 20,
            y: 30,
            width: 200,
            height: 24,
          });
          yield* focus(byId('password'));
          yield* reports(isField(true));
          // Showing the password turns it into ordinary text without moving focus.
          yield* live.evaluate(`void (${byId('password')}.type = 'text')`);
          yield* reports(isField(false));
          for (const element of ['area', 'rich']) {
            yield* live.evaluate('document.activeElement.blur()');
            yield* reports((f) => f === null);
            yield* focus(byId(element));
            yield* reports(isField(false));
          }
          for (const element of ['readonly', 'box', 'button']) {
            yield* focus(byId('text'));
            yield* reports(isField(false));
            yield* focus(byId(element));
            yield* reports((f) => f === null);
          }
          yield* focus(`${byId('host')}.shadowRoot.getElementById('deep')`);
          yield* reports(isField(false));

          // A same-site frame: the box is where the page draws it.
          yield* focus(`${byId('same')}.contentDocument.getElementById('inner')`);
          yield* reports((f) => isField(false)(f) && f?.x === 110 && f.y === 210);

          // The page scrolling under the field is one new report, once it settles.
          yield* focus(byId('text'));
          yield* reports((f) => f?.y === 30);
          yield* live.evaluate('scrollTo(0, 25)');
          yield* reports((f) => f?.y === 5);
          yield* live.evaluate('scrollTo(0, 0)');
          yield* reports((f) => f?.y === 30);

          // Another viewer joining now learns it at once.
          const late: (BrowserPageFocus | null)[] = [];
          const lateViewer = yield* live.browser.attachViewer(live.targetId, {
            id: 'late',
            onPageFocus: (f) => late.push(f),
          });
          assert.equal(late.length, 1);
          assert.equal(late[0]?.y, 30);
          yield* lateViewer.detach;

          // Another site's frame is reported as a whole, and text sent to the page reaches its field.
          yield* clickAt(150, 417);
          yield* reports((f) => f?.kind === 'frame' && f.x === 100 && f.y === 400);
          yield* live.viewer.handleInput({ type: 'insertText', text: 'hello' });
          const page = (yield* host.ensureStarted).browser
            .contexts()[0]!
            .pages()
            .find((candidate) => candidate.url().startsWith(server.origin))!;
          const crossFrame = page.frames().find((f) => f.url().startsWith('http://localhost'))!;
          yield* Effect.tryPromise(() =>
            waitFor(
              async () =>
                (await crossFrame.evaluate("document.getElementById('inner').value")) === 'hello',
            ),
          );

          // Removing what has focus fires no event, and navigating forgets it.
          yield* live.evaluate(`${byId('cross')}.remove()`);
          yield* reports((f) => f === null);
          yield* focus(byId('text'));
          yield* reports(isField(false));
          yield* live.browser.navigate(live.targetId, `${server.origin}/autofocus`);
          yield* reports((f) => isField(false)(f) && f?.y !== 30);
          assert.equal(seen.at(-2), null);

          assert.doesNotMatch(JSON.stringify(seen), new RegExp(`${SECRET}|hello`, 'u'));
          yield* watcher.detach;
        }).pipe(Effect.scoped, Effect.provide(makeLiveBrowserLayer(dataRoot, installed))),
      );
    } finally {
      await server.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  },
);

test(
  '33. A phone asks for its own page size, and the desktop gets its size back when it is used or left alone',
  { skip: SKIP_REASON, timeout: 60_000 },
  async () => {
    const installed = await ensureProvisionedChromium();
    const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-chromium-handoff-'));
    const server = await startHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><title>Page</title>');
    });
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const live = yield* openLivePage(dataRoot, `${server.origin}/`);
          const settlesAt = (size: string) =>
            Effect.tryPromise(() =>
              waitFor(
                async () =>
                  (await Effect.runPromise(live.evaluate('`${innerWidth}x${innerHeight}`'))) ===
                  size,
              ),
            );
          yield* live.viewer.handleInput({ type: 'resize', width: 900, height: 700 });
          yield* settlesAt('900x700');

          const phone = () =>
            live.browser
              .attachViewer(live.targetId, { id: 'phone', maxWidth: 1280, maxHeight: 800 })
              .pipe(
                Effect.tap((viewer) =>
                  viewer.handleInput({ type: 'resize', width: 1280, height: 800 }),
                ),
              );
          const first = yield* phone();
          yield* settlesAt('1280x800');
          // The pointer moving over the desktop's page is enough.
          yield* live.viewer.handleInput({
            type: 'mouse',
            action: 'move',
            x: 10,
            y: 10,
            button: 'none',
            buttons: 0,
            clickCount: 0,
            modifiers: 0,
          });
          yield* settlesAt('900x700');

          yield* first.handleInput({
            type: 'wheel',
            x: 1,
            y: 1,
            deltaX: 0,
            deltaY: 1,
            modifiers: 0,
          });
          yield* settlesAt('1280x800');
          yield* first.setPaused(true);
          yield* settlesAt('900x700');
          yield* first.detach;

          const second = yield* phone();
          yield* settlesAt('1280x800');
          yield* second.detach;
          yield* settlesAt('900x700');
        }).pipe(Effect.scoped, Effect.provide(makeLiveBrowserLayer(dataRoot, installed))),
      );
    } finally {
      await server.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  },
);
