// The desktop's DevTools shortcut and the keys pressed inside docked DevTools, against the staged runtime and its real
// Chromium.
//
// Playwright types into the renderer, never into the native menu, so a menu shortcut is checked in two halves: the item
// that owns the accelerator, and what activating that item does.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test, type ElectronApplication, type Page } from '@playwright/test';

import {
  callRuntime,
  launchDesktop,
  occupyPort,
  windowUrl,
  type LaunchedDesktop,
} from './harness.js';

const ONBOARDED_CONFIG =
  'appearance:\n  theme: dark\nharnesses:\n  claude:\n    enabled: false\n    interface: terminal\n';

const DOCK = '[data-browser-devtools]';
const isMac = process.platform === 'darwin';
const mod = isMac ? 'Meta' : 'Control';

// Without the runtime's test cache, the app downloads Chromium first.
test.setTimeout(300_000);

let desktop: LaunchedDesktop | undefined;
let folder: string | undefined;
let site: Server | undefined;
let port: Awaited<ReturnType<typeof occupyPort>> | undefined;
test.afterEach(async () => {
  await desktop?.close();
  desktop = undefined;
  site?.closeAllConnections();
  site?.close();
  site = undefined;
  await port?.release();
  port = undefined;
  if (folder) rmSync(folder, { recursive: true, force: true });
  folder = undefined;
});

/** Activates the menu item that owns the DevTools shortcut, as pressing the shortcut does. */
async function pressDevToolsShortcut(app: ElectronApplication) {
  const accelerator = await app.evaluate(({ BrowserWindow, Menu }) => {
    const view = Menu.getApplicationMenu()!.items.find((item) => item.label === 'View')!;
    const item = view.submenu!.items.find((entry) => entry.label === 'Toggle Developer Tools')!;
    const window = BrowserWindow.getAllWindows()[0]!;
    item.click({}, window, window.webContents);
    return item.accelerator;
  });
  expect(accelerator).toBe(isMac ? 'Alt+Command+I' : 'Ctrl+Shift+I');
}

const hostDevToolsOpen = (app: ElectronApplication) =>
  app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]!.webContents.isDevToolsOpened(),
  );

/** A project folder with one page server and one browser pane showing it, or a blank pane. */
async function openBrowserPane(blank = false) {
  const visits = { count: 0 };
  site = createServer((request, response) => {
    if (request.url === '/') visits.count += 1;
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end('<!doctype html><title>Site</title><h1>Hello from the site</h1>');
  });
  await new Promise<void>((resolve) => site!.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`;

  folder = mkdtempSync(join(tmpdir(), 'isagi-desktop-e2e-folder-'));
  desktop = await launchDesktop({ config: ONBOARDED_CONFIG, chromium: true });
  const { app, window: page } = desktop;
  await expect.poll(() => windowUrl(app)).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//u);
  await callRuntime(page, '/projects', { path: folder });
  const workspace = await callRuntime<{ projects: { worktrees: { id: number }[] }[] }>(
    page,
    '/workspace',
  );
  await expect
    .poll(
      async () =>
        (await callRuntime<{ tools: { chromium: { status: string } } }>(page, '/control-plane'))
          .tools.chromium.status,
      { timeout: 240_000 },
    )
    .toBe('ready');
  await callRuntime(page, '/browser/open', {
    worktreeId: workspace.projects[0]!.worktrees[0]!.id,
    placement: { kind: 'new_surface' },
    initialUrl: blank ? null : url,
  });
  await page.reload();
  await page.getByRole('button', { name: /^Browser/u }).click();
  const pane = page.locator('[data-pane-kind="browser_session"]');
  await expect(pane).toBeVisible();
  if (!blank) {
    await expect(pane.getByRole('button', { name: 'DevTools', exact: true }).first()).toBeEnabled();
  }
  return { app, page, pane, visits };
}

async function devToolsFrame(page: Page) {
  const find = () => page.frames().find((frame) => frame.url().includes('/devtools/devtools_app'));
  await expect.poll(() => find() !== undefined).toBe(true);
  const frame = find()!;
  await expect(frame.getByRole('tab', { name: 'Elements' })).toBeVisible();
  return frame;
}

test('the shortcut toggles docked DevTools from the page and from inside it, and Isagi’s own elsewhere', async () => {
  const { app, page, pane } = await openBrowserPane();
  const dock = page.locator(DOCK);

  await pane.locator('[data-browser-canvas]').click();
  await expect(pane.locator('[data-browser-input]')).toBeFocused();
  await pressDevToolsShortcut(app);
  await expect(dock).toBeVisible();

  const frame = await devToolsFrame(page);
  await frame.getByText('Hello from the site').first().click();
  await expect(page.locator(`${DOCK} iframe`)).toBeFocused();
  await pressDevToolsShortcut(app);
  await expect(dock).toHaveCount(0);
  // Closing hands the keyboard back to the page, so the same shortcut opens it again.
  await expect(pane.locator('[data-browser-input]')).toBeFocused();
  expect(await hostDevToolsOpen(app)).toBe(false);

  await page.getByRole('button', { name: /Add project/u }).focus();
  await pressDevToolsShortcut(app);
  await expect.poll(() => hostDevToolsOpen(app)).toBe(true);
  await expect(dock).toHaveCount(0);
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]!.webContents.closeDevTools(),
  );
});

test('a focused blank pane takes the shortcut and does nothing', async () => {
  const { app, page } = await openBrowserPane(true);
  await page.getByRole('combobox', { name: 'Address' }).click();
  await pressDevToolsShortcut(app);
  // Both answers come back through the page, so once a later request has made the trip this one has too.
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 500)));
  expect(await hostDevToolsOpen(app)).toBe(false);
  await expect(page.locator(DOCK)).toHaveCount(0);
});

test('Reload and Close pressed inside docked DevTools stay there', async () => {
  const { app, page, pane, visits } = await openBrowserPane();
  await pane.getByRole('button', { name: 'DevTools', exact: true }).first().click();
  const frame = await devToolsFrame(page);
  await frame.getByText('Hello from the site').first().click();

  await page.evaluate(() => ((window as unknown as { kept: boolean }).kept = true));
  // Electron gives a key to the menu only when the page left it alone.
  await frame.evaluate(() => {
    const seen: [string, boolean][] = [];
    (window as unknown as { seen: typeof seen }).seen = seen;
    // Captured, because DevTools stops the keys it handles; read once every other listener has run.
    window.addEventListener(
      'keydown',
      (event) => setTimeout(() => seen.push([event.key.toLowerCase(), event.defaultPrevented])),
      true,
    );
  });
  const before = visits.count;
  await page.keyboard.press(`${mod}+r`);
  await expect.poll(() => visits.count).toBe(before + 1);
  await expect(page.locator(`${DOCK} iframe`)).toBeFocused();
  await page.keyboard.press(`${mod}+w`);

  const answers = () =>
    frame.evaluate(() =>
      (window as unknown as { seen: [string, boolean][] }).seen.filter(([key]) =>
        ['r', 'w'].includes(key),
      ),
    );
  await expect.poll(answers).toEqual([
    ['r', true],
    ['w', true],
  ]);
  expect(await page.evaluate(() => (window as unknown as { kept?: boolean }).kept)).toBe(true);
  expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1);
});

test('the shortcut opens Isagi’s DevTools before a workspace is on screen', async () => {
  desktop = await launchDesktop();
  const { app, window: page } = desktop;
  await expect.poll(() => windowUrl(app)).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//u);
  // Onboarding: the workspace, and every pane with it, is not mounted yet.
  await expect(page.getByRole('button').first()).toBeVisible();
  await pressDevToolsShortcut(app);
  await expect.poll(() => hostDevToolsOpen(app)).toBe(true);
});

test('the shortcut opens Isagi’s DevTools on the desktop’s own startup screen', async () => {
  port = await occupyPort();
  desktop = await launchDesktop({ config: `${ONBOARDED_CONFIG}server:\n  port: ${port.port}\n` });
  const { app } = desktop;
  await expect.poll(() => windowUrl(app)).toMatch(/^file:/u);
  await pressDevToolsShortcut(app);
  await expect.poll(() => hostDevToolsOpen(app)).toBe(true);
});

test('macOS keeps the Hide, Minimize and Quit shortcuts', async () => {
  test.skip(!isMac, 'Hide and Minimize are macOS menu roles');
  desktop = await launchDesktop({ config: ONBOARDED_CONFIG });
  const { app } = desktop;
  await expect.poll(() => windowUrl(app)).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//u);
  const shortcuts = await app.evaluate(({ Menu }) => {
    const roles: Record<string, string | undefined> = {};
    for (const menu of Menu.getApplicationMenu()!.items) {
      for (const item of menu.submenu?.items ?? []) {
        if (item.role) {
          roles[item.role.toLowerCase()] = (
            item as unknown as { getDefaultRoleAccelerator: () => string | undefined }
          ).getDefaultRoleAccelerator();
        }
      }
    }
    return roles;
  });
  expect(shortcuts).toMatchObject({
    hide: 'Command+H',
    minimize: 'CommandOrControl+M',
    quit: 'CommandOrControl+Q',
  });

  // What the native menu items send when their shortcut is pressed. Minimize acts only on the frontmost app's window,
  // which a test cannot rely on being, so its role above has to do.
  const send = (action: string) =>
    app.evaluate(({ Menu }, name) => Menu.sendActionToFirstResponder(name), action);
  await send('hide:');
  await expect.poll(() => app.evaluate(({ app: electron }) => electron.isHidden())).toBe(true);
  const exited = new Promise<void>((resolve) => app.process().once('exit', () => resolve()));
  await send('terminate:').catch(() => undefined);
  await exited;
});

test('clicking Save on a completed download writes the file while Isagi stays on the app', async () => {
  const payload = 'desktop-download-payload-ok';
  let downloadRequests = 0;
  site = createServer((request, response) => {
    if (request.url === '/report.txt') {
      downloadRequests += 1;
      response.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-disposition': 'attachment; filename="desktop-report.txt"',
      });
      response.end(payload);
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(
      '<!doctype html><title>Downloads</title><a id="dl" href="/report.txt" style="position:fixed;left:20px;top:20px;width:160px;height:40px;display:block">Download</a>',
    );
  });
  await new Promise<void>((resolve) => site!.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`;

  folder = mkdtempSync(join(tmpdir(), 'isagi-desktop-e2e-download-'));
  const savedFilePath = join(folder, 'desktop-report.txt');
  desktop = await launchDesktop({ config: ONBOARDED_CONFIG, chromium: true });
  const { app, window: page } = desktop;
  await expect.poll(() => windowUrl(app)).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//u);
  const initialWindowUrl = await windowUrl(app);

  await callRuntime(page, '/projects', { path: folder });
  const workspace = await callRuntime<{ projects: { worktrees: { id: number }[] }[] }>(
    page,
    '/workspace',
  );
  await expect
    .poll(
      async () =>
        (await callRuntime<{ tools: { chromium: { status: string } } }>(page, '/control-plane'))
          .tools.chromium.status,
      { timeout: 240_000 },
    )
    .toBe('ready');

  await callRuntime(page, '/browser/open', {
    worktreeId: workspace.projects[0]!.worktrees[0]!.id,
    placement: { kind: 'new_surface' },
    initialUrl: url,
  });
  await page.reload();
  await page.getByRole('button', { name: /^Browser/u }).click();
  const pane = page.locator('[data-pane-kind="browser_session"]');
  await expect(pane).toBeVisible();
  await expect(pane.getByRole('button', { name: 'DevTools', exact: true }).first()).toBeEnabled();

  // Direct Electron's download handler to write into our temp directory instead of opening a native Save dialog.
  await app.evaluate(({ session }, destPath) => {
    session.defaultSession.once('will-download', (_event, item) => {
      item.setSavePath(destPath);
    });
  }, savedFilePath);

  // Wait until the first frame has painted before clicking inside the streamed page.
  await expect(pane.locator('[data-browser-loading]')).toBeHidden({ timeout: 15_000 });
  const canvas = pane.locator('[data-browser-canvas]');
  await canvas.click({ position: { x: 60, y: 36 } });
  await expect.poll(() => downloadRequests, { timeout: 10_000 }).toBe(1);

  const saveLink = pane.locator('[data-browser-download-save]').first();
  await expect(saveLink).toBeVisible({ timeout: 15_000 });
  await saveLink.click();

  await expect
    .poll(() => {
      try {
        return readFileSync(savedFilePath, 'utf8');
      } catch {
        return null;
      }
    })
    .toBe(payload);

  // Isagi's main window must stay on the app URL without navigating away.
  expect(await windowUrl(app)).toBe(initialWindowUrl);
  await expect(pane).toBeVisible();
});
