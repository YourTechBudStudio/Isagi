// Isagi without the desktop: `isagi serve` as a process of its own, used from an ordinary browser, which is how a
// remote runtime is used. The staged runtime and its real Chromium do the work.
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { chromium, expect, test, type Browser, type Page } from '@playwright/test';

import type { OpenBrowserOutput, WorkspaceSnapshot } from '@isagi/shared/contracts';

import { readyUrl } from '../../cli/scripts/ready-line.mjs';
import { callRuntime, desktopRoot, runtimeEnvironment, seedChromium } from './harness.js';

// Without the runtime's test cache, the runtime downloads Chromium first.
test.setTimeout(300_000);

const COMMAND = `const http = require('node:http');
http.createServer((request, response) => {
  response.writeHead(200, { 'content-type': 'text/html' });
  response.end('<!doctype html><title>Site ' + request.url + '</title><h1>Hello</h1>');
}).listen(Number(process.env.WEB_PORT), '127.0.0.1');
`;

let scratch: string | undefined;
let runtime: ChildProcess | undefined;
let browser: Browser | undefined;
test.afterEach(async () => {
  await browser?.close();
  browser = undefined;
  await stopRuntime();
  if (scratch) rmSync(scratch, { recursive: true, force: true });
  scratch = undefined;
});

async function stopRuntime() {
  const child = runtime;
  runtime = undefined;
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((done) => child.once('exit', done));
  child.kill('SIGTERM');
  await exited;
}

/** A project folder beside an onboarded data directory and a home of its own. */
function prepare() {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), 'isagi-remote-client-e2e-')));
  const folder = join(scratch, 'project');
  const home = join(scratch, 'home');
  const dataDirectory = join(scratch, 'data');
  for (const path of [join(folder, '.isagi'), home, dataDirectory]) {
    mkdirSync(path, { recursive: true });
  }
  writeFileSync(
    join(dataDirectory, 'config.yaml'),
    'appearance:\n  theme: dark\nharnesses:\n  claude:\n    enabled: false\n    interface: terminal\n',
  );
  seedChromium(dataDirectory);
  return { folder, home, dataDirectory };
}

/** Adds the folder as a project and waits until the runtime's browser can open pages. */
async function addProject(page: Page, folder: string): Promise<number> {
  await callRuntime(page, '/projects', { path: folder });
  const workspace = await callRuntime<WorkspaceSnapshot>(page, '/workspace');
  await expect
    .poll(
      async () =>
        (await callRuntime<{ tools: { chromium: { status: string } } }>(page, '/control-plane'))
          .tools.chromium.status,
      { timeout: 240_000 },
    )
    .toBe('ready');
  return workspace.projects[0]!.worktrees[0]!.id;
}

/** `isagi serve` on a free port, with its own data directory and home. */
async function serve(dataDirectory: string, home: string): Promise<string> {
  const child = spawn(
    process.execPath,
    [
      resolve(desktopRoot, '../cli/dist/isagi.mjs'),
      'serve',
      ...['--data-dir', dataDirectory, '--port', '0'],
      ...['--web-root', resolve(desktopRoot, '../web/dist')],
    ],
    {
      cwd: home,
      env: { ...runtimeEnvironment(), HOME: home, SHELL: '/bin/sh' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  runtime = child;
  let stdout = '';
  let output = '';
  return new Promise((done, fail) => {
    child.stdout!.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      output += chunk.toString('utf8');
      const url = readyUrl(stdout);
      if (url !== undefined) done(url);
    });
    child.stderr!.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
    child.once('exit', () => fail(new Error(`the runtime stopped:\n${output}`)));
  });
}

test('a command’s badges open in the runtime’s browser from a client that is not the desktop', async () => {
  const { folder, home, dataDirectory } = prepare();
  writeFileSync(join(folder, 'site.cjs'), COMMAND);
  writeFileSync(
    join(folder, '.isagi', 'config.yaml'),
    `commands:
  - name: web
    command: exec "${process.execPath}" site.cjs
    ports:
      - envVar: WEB_PORT
        paths:
          - { label: app, path: /app }
          - { label: docs, path: /docs }
      - envVar: BARE_PORT
`,
  );
  const runtimeUrl = await serve(dataDirectory, home);

  browser = await chromium.launch();
  // Headless Chromium denies the clipboard that a person's browser allows.
  const page = await browser.newPage({
    viewport: { width: 1400, height: 900 },
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  // A remote client cannot reach the runtime's localhost, so nothing may ask it to.
  const direct: string[] = [];
  await page.context().route(
    (url) => url.origin !== new URL(runtimeUrl).origin,
    (route) => {
      direct.push(route.request().url());
      return route.abort();
    },
  );
  await page.goto(runtimeUrl);
  expect(await page.evaluate(() => 'isagiDesktop' in window)).toBe(false);

  const worktreeId = await addProject(page, folder);
  await callRuntime(page, `/worktrees/${worktreeId}/commands/run`, { commandName: 'web' });
  await page.reload();

  const badge = (path: string) =>
    page.getByRole('button', { name: new RegExp(`^Open http://localhost:\\d+${path}$`, 'u') });
  await expect(badge('/app')).toBeVisible();
  const appUrl = (await badge('/app').getAttribute('aria-label'))!.slice('Open '.length);
  // The port with no paths is there to read, and only that.
  await expect(page.getByRole('button', { name: /^Open http/u })).toHaveCount(2);

  const sessions = async () => {
    const workspace = await callRuntime<unknown>(page, '/workspace');
    return [...JSON.stringify(workspace).matchAll(/"kind":"browser_session"/gu)].length;
  };
  const pane = page.locator('[data-pane-kind="browser_session"]');
  const address = pane.getByRole('combobox', { name: 'Address' });

  await badge('/app').click();
  await expect(pane).toBeVisible();
  await expect(address).toHaveValue(appUrl);
  await expect(pane.locator('[data-browser-loading]')).toBeHidden();
  // The title comes from the page, so the runtime's Chromium loaded it.
  await expect(page.getByRole('region', { name: 'Site /app' })).toBeVisible();
  const opened = await sessions();
  expect(opened).toBeGreaterThan(0);

  // The same address again goes to the pane that has it.
  await badge('/app').click();
  await expect(address).toHaveValue(appUrl);
  expect(await sessions()).toBe(opened);

  // Copying opens nothing, and what it copied is the address on the badge.
  await badge('/docs').click({ button: 'right' });
  await expect(badge('/docs').getByText('copied')).toBeVisible();
  expect(await sessions()).toBe(opened);
  await address.click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('ControlOrMeta+v');
  await expect(address).toHaveValue(appUrl.replace(/\/app$/u, '/docs'));

  expect(direct).toEqual([]);
});

test('a promoted artifact is still known by its surface after the runtime restarts', async () => {
  const { folder, home, dataDirectory } = prepare();
  const file = join(folder, 'report.html');
  writeFileSync(file, '<!doctype html><title>Report</title><h1>Report</h1>');
  const artifact = {
    key: file,
    source: 'file',
    format: 'html',
    name: 'report.html',
    displayPath: 'report.html',
    location: file,
  } as const;

  browser = await chromium.launch();
  const before = await browser.newPage();
  await before.goto(await serve(dataDirectory, home));
  const worktreeId = await addProject(before, folder);
  const sidebar = await callRuntime<{ targetId: string }>(before, '/browser/ephemeral', {
    worktreeId,
    artifact,
  });
  const promoted = await callRuntime<OpenBrowserOutput>(before, '/browser/promote', {
    worktreeId,
    ephemeralTargetId: sidebar.targetId,
    artifact,
  });
  await before.close();
  await stopRuntime();

  // A new process and a new client: only what the runtime kept can answer.
  const after = await browser.newPage();
  await after.goto(await serve(dataDirectory, home));
  const workspace = await callRuntime<WorkspaceSnapshot>(after, '/workspace');
  const panes = workspace.projects.flatMap((project) =>
    project.worktrees.flatMap((worktree) =>
      worktree.surfaces.flatMap((surface) =>
        surface.panes.map((pane) => ({ worktreeId: worktree.id, surfaceId: surface.id, pane })),
      ),
    ),
  );
  expect(panes).toEqual([
    {
      worktreeId,
      surfaceId: promoted.surfaceId,
      pane: expect.objectContaining({
        id: promoted.paneId,
        kind: 'browser_session',
        browserSessionId: promoted.browserSessionId,
        originArtifactKey: file,
      }),
    },
  ]);
});
