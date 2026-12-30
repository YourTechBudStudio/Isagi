import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import websocket from '@fastify/websocket';
import { Duration, Effect, Fiber, Layer } from 'effect';
import Fastify from 'fastify';

import { InternalEvents } from '../../platform/events/index.js';
import { installAllowedOrigins } from '../../platform/http/index.js';
import { DataDirectory, RuntimeDatabase } from '../../platform/persistence/index.js';
import { makeTestDataDirectory } from '../../platform/persistence/testing.js';
import { ProjectRepository } from '../../projects/index.js';
import {
  ToolProvisioning,
  ToolProvisioningSettings,
  makeToolsLayer,
  type ResolvedTool,
} from '../../tools/index.js';
import { ToolInstallIo } from '../../tools/install-io.js';
import { readyToolProvisioningLayer } from '../../tools/testing.js';
import { chromiumTool } from '../chromium-tool.js';
import { registerDevToolsProxy } from '../devtools-proxy.js';
import { CHROMIUM_OWNER_FILE, ChromiumHost, buildChromiumLaunchArgs } from '../host/process.js';
import { BrowserRepository } from '../session/repository.js';
import { BrowserService, durableTargetId } from '../session/service.js';
import { BrowserTargetDriver } from '../session/target.js';
import type { BrowserLiveState } from '../types.js';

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
  const repo = BrowserRepository.layer.pipe(Layer.provide(database));
  const service = BrowserService.layerNoDeps.pipe(
    Layer.provide(repo),
    Layer.provide(driver),
    Layer.provide(events),
  );
  return Layer.mergeAll(database, projects, events, host, repo, service);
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
  throw lastError instanceof Error ? lastError : new Error('Timed out waiting for condition');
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
          assert.deepEqual(yield* facts(), [390, 844, 2, true, 'portrait-primary']);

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
          assert.deepEqual(yield* facts(), [844, 390, 2, true, 'landscape-primary']);

          yield* set('tablet_large', 'portrait', 601, 777);
          yield* framed('1202x1554');
          assert.deepEqual(yield* facts(), [601, 777, 2, true, 'portrait-primary']);

          // A cap from a small viewer leaves the device at full resolution.
          yield* live.viewer.setFrameCap(300, 300);
          live.sizes.length = 0;
          yield* live.evaluate("document.body.style.background = 'red'");
          yield* Effect.tryPromise(() => waitFor(() => live.sizes.length > 0));
          assert.deepEqual([...new Set(live.sizes)], ['1202x1554']);
          yield* live.viewer.setFrameCap(4_000, 4_000);

          yield* set('responsive', 'portrait');
          yield* framed('1400x1000');
          const after = (yield* facts()) as unknown[];
          assert.deepEqual(after.slice(0, 4), [700, 500, 2, false]);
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
          assert.ok(tools.events.includes('Debugger.paused'));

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
