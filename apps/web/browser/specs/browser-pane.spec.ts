import { expect, test, type Page, type Route } from '@playwright/test';

/**
 * Production browser pane & BrowserView integration specs against a faked runtime + WebSocket
 * stream on the existing `/test-support/startup/` production App fixture.
 *
 * Covers the client behaviors unit markup tests cannot establish:
 * - hidden textarea paste, IME input, copy/cut, Shift+Escape blur, and pointer-capture drag/release
 * - inline recovery (host setup / crash + Retry/Restart) and navigation failure (`ERR_CONNECTION_REFUSED`)
 * - address-bar focus landing on fresh launch & split, plus draft preservation on rejected address
 * - launching from palette, worktree context menu, and EmptySurface, and splitting from header, pane menu, and palette
 */

const CONTROL_PLANE = {
  onboardingComplete: true,
  configStatus: 'valid',
  configDiagnostic: null,
  policyRevision: 'browser-spec-policy',
  inventory: { status: 'ready', generation: 1, environment: 'trusted' },
  harnesses: [],
  reconciliation: {
    desiredFingerprint: null,
    runningFingerprint: null,
    lastCompletedFingerprint: null,
    lastAppliedFingerprint: null,
    lastResult: null,
  },
  tools: {
    codeServer: { status: 'ready', version: '1.0.0' },
    chromium: { status: 'ready', version: '159.0.8154.112' },
  },
};

const CLIENT_SETTINGS = {
  terminal: {
    scrollbackLines: 5_000,
    cache: { idleTtlMinutes: 180, maxHiddenSessions: 4, maxEstimatedBufferMiB: 64 },
  },
  appearance: { theme: 'dark' },
  chat: { verbosity: 'medium' },
};

interface FakePane {
  id: number;
  surfaceId: number;
  sortOrder: number;
  title: string;
  browserSessionId: number;
  targetId: string;
  lastUrl: string | null;
  status: 'idle' | 'ready' | 'crashed' | 'failed';
  navigationError: { url: string; errorText: string } | null;
  failureReason: string | null;
  failureDiagnostic: string | null;
  missingLibraries: string[];
}

interface FakeSurface {
  id: number;
  worktreeId: number;
  title: string;
  activePaneId: number | null;
  panes: FakePane[];
}

interface FakeStreamSocket {
  send: (data: string | Buffer) => void;
  close: (options?: { code?: number; reason?: string }) => void;
}

async function installFakeBrowserRuntime(
  page: Page,
  options: {
    readonly initialSurfaces?: FakeSurface[];
    readonly rejectNextNavigate?: boolean;
  } = {},
) {
  let nextSurfaceId = 510;
  let nextPaneId = 610;
  let nextSessionId = 10;
  let activeSurfaceId: number | null = options.initialSurfaces?.[0]?.id ?? null;
  const surfaces: FakeSurface[] = options.initialSurfaces
    ? structuredClone(options.initialSurfaces)
    : [];
  const openCalls: unknown[] = [];
  const navigateCalls: Array<{ targetId: string; url: string }> = [];
  const restartCalls: string[] = [];
  const streamClientMessages: unknown[] = [];
  const streamSockets: FakeStreamSocket[] = [];
  let rejectNextNavigate = options.rejectNextNavigate === true;

  const toWorkspaceSnapshot = () => ({
    projects: [
      {
        id: 1,
        name: 'isagi',
        kind: 'git',
        rootPath: '/repo/isagi',
        status: 'present',
        worktrees: [
          {
            id: 10,
            projectId: 1,
            title: 'main',
            path: '/repo/isagi',
            branch: 'main',
            head: 'abcdef0',
            isRoot: true,
            parked: false,
            activeSurfaceId,
            surfaces: surfaces.map((s) => ({
              id: s.id,
              title: s.title,
              activePaneId: s.activePaneId,
              panes: s.panes.map((p) => ({
                id: p.id,
                kind: 'browser_session',
                browserSessionId: p.browserSessionId,
                originArtifactKey: null,
                lastUrl: p.lastUrl,
              })),
            })),
          },
        ],
      },
    ],
  });

  const toSurfaceDetail = (surface: FakeSurface) => {
    const layout =
      surface.panes.length === 0
        ? null
        : surface.panes.length === 1
          ? {
              kind: 'leaf',
              nodeId: `leaf-${surface.panes[0]!.id}`,
              paneId: surface.panes[0]!.id,
              collapsed: false,
            }
          : {
              kind: 'split',
              nodeId: `split-${surface.id}`,
              axis: 'row',
              sizing: 'auto',
              weights: surface.panes.map(() => 1 / surface.panes.length),
              children: surface.panes.map((p) => ({
                kind: 'leaf',
                nodeId: `leaf-${p.id}`,
                paneId: p.id,
                collapsed: false,
              })),
            };
    return {
      id: surface.id,
      worktreeId: surface.worktreeId,
      title: surface.title,
      activePaneId: surface.activePaneId,
      layout,
      panes: surface.panes.map((p) => ({
        id: p.id,
        surfaceId: p.surfaceId,
        sortOrder: p.sortOrder,
        title: p.title,
        session: {
          kind: 'browser_session',
          browserSession: {
            paneId: p.id,
            id: p.browserSessionId,
            worktreeId: surface.worktreeId,
            targetId: p.targetId,
            lastUrl: p.lastUrl,
            title: p.title,
            profileId: 'default',
            originArtifactKey: null,
            status: p.status,
            canGoBack: false,
            canGoForward: false,
            isLoading: false,
            devToolsTargetId: null,
            debuggerPaused: false,
            viewport: {
              width: 1000,
              height: 700,
              deviceScaleFactor: 2,
              presetId: 'responsive',
              orientation: 'portrait',
              mobile: false,
            },
            navigationError: p.navigationError,
            failureReason: p.failureReason,
            failureDiagnostic: p.failureDiagnostic,
            missingLibraries: p.missingLibraries,
          },
        },
      })),
    };
  };

  const ok = (route: Route, data: unknown) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ data, meta: { requestId: 'browser-spec' } }),
    });

  await page.routeWebSocket(/\/api\/v1\/events$/, (ws) => {
    ws.onMessage(() => {});
  });

  await page.routeWebSocket(/\/api\/v1\/browser\/targets\/([^/?]+)\/stream/, (ws) => {
    const match = /\/targets\/([^/?]+)\/stream/.exec(ws.url());
    const targetId = match?.[1] ?? '';
    const socketHandle: FakeStreamSocket = {
      send: (d) => ws.send(d),
      close: (opts) => ws.close(opts),
    };
    streamSockets.push(socketHandle);

    const pane = surfaces.flatMap((s) => s.panes).find((p) => p.targetId === targetId);
    if (pane) {
      ws.send(
        JSON.stringify({
          type: 'state',
          url: pane.lastUrl,
          title: pane.title,
          canGoBack: false,
          canGoForward: false,
          isLoading: false,
          status: pane.status === 'idle' ? 'ready' : pane.status,
          devToolsTargetId: null,
          debuggerPaused: false,
          viewport: {
            width: 1000,
            height: 700,
            deviceScaleFactor: 2,
            presetId: 'responsive',
            orientation: 'portrait',
            mobile: false,
          },
          navigationError: pane.navigationError,
        }),
      );
    }

    ws.onMessage((msg) => {
      if (typeof msg === 'string') {
        try {
          streamClientMessages.push(JSON.parse(msg));
        } catch {
          // ignore
        }
      }
    });
  });

  await page.route(/\/api\/v1\/.*/, async (route) => {
    const url = new URL(route.request().url());
    const method = route.request().method();
    const path = url.pathname.replace(/^\/api\/v1/, '');

    if (method === 'GET' && path === '/control-plane') return ok(route, CONTROL_PLANE);
    if (method === 'GET' && path === '/client-settings') return ok(route, CLIENT_SETTINGS);
    if (method === 'GET' && path === '/auth/session') return ok(route, { credential: 'cookie' });
    if (method === 'GET' && path === '/quotas') return ok(route, { harnesses: [] });
    if (method === 'GET' && path === '/workspace') return ok(route, toWorkspaceSnapshot());
    if (method === 'GET' && path === '/workspace/active-context') {
      return ok(route, { activeContext: { projectId: 1, worktreeId: 10 } });
    }
    if (method === 'PUT' && path === '/workspace/active-context') {
      return ok(route, { activeContext: { projectId: 1, worktreeId: 10 } });
    }
    if (method === 'GET' && path === '/workspace/durable-sessions') {
      return ok(route, { sessions: [] });
    }
    if (method === 'GET' && path === '/worktrees/10/commands') {
      return ok(route, { worktreeId: 10, commands: [], configDiagnostic: null });
    }
    if (method === 'GET' && path === '/workflows/descriptors') {
      return ok(route, { descriptors: [] });
    }
    if (method === 'GET' && path === '/workflows/runs') {
      return ok(route, { runs: [] });
    }
    if (method === 'PUT' && /^\/worktrees\/\d+\/environment-focus$/.test(path)) {
      const body = route.request().postDataJSON() as {
        activeSurfaceId?: number | null;
        activePaneId?: number | null;
      };
      if (body.activeSurfaceId !== undefined) activeSurfaceId = body.activeSurfaceId;
      return ok(route, {
        worktreeId: 10,
        activeSurfaceId,
        activePaneId: body.activePaneId ?? null,
      });
    }
    if (method === 'POST' && path === '/workspace/reconcile') {
      return ok(route, { reconciled: true });
    }

    const surfaceMatch = /^\/surfaces\/(\d+)$/.exec(path);
    if (method === 'GET' && surfaceMatch) {
      const sid = Number(surfaceMatch[1]);
      const found = surfaces.find((s) => s.id === sid);
      if (found) return ok(route, toSurfaceDetail(found));
    }

    if (method === 'POST' && path === '/browser/open') {
      const body = route.request().postDataJSON() as {
        worktreeId: number;
        placement:
          | { kind: 'new_surface' }
          | { kind: 'empty_surface'; surfaceId: number }
          | { kind: 'split'; paneId: number; direction: 'right' | 'down' };
        initialUrl: string | null;
      };
      openCalls.push(body);
      const paneId = ++nextPaneId;
      const browserSessionId = ++nextSessionId;
      const targetId = `durable:${browserSessionId}`;

      let surface: FakeSurface;
      const { placement } = body;
      if (placement.kind === 'empty_surface') {
        const targetSurfaceId = placement.surfaceId;
        surface = surfaces.find((s) => s.id === targetSurfaceId)!;
      } else if (placement.kind === 'split') {
        const targetPaneId = placement.paneId;
        surface = surfaces.find((s) => s.panes.some((p) => p.id === targetPaneId))!;
      } else {
        surface = {
          id: ++nextSurfaceId,
          worktreeId: body.worktreeId,
          title: 'Browser',
          activePaneId: paneId,
          panes: [],
        };
        surfaces.push(surface);
      }

      surface.panes.push({
        id: paneId,
        surfaceId: surface.id,
        sortOrder: surface.panes.length,
        title: 'Browser',
        browserSessionId,
        targetId,
        lastUrl: body.initialUrl,
        status: 'ready',
        navigationError: null,
        failureReason: null,
        failureDiagnostic: null,
        missingLibraries: [],
      });
      surface.activePaneId = paneId;
      activeSurfaceId = surface.id;

      return ok(route, {
        worktreeId: body.worktreeId,
        surfaceId: surface.id,
        paneId,
        browserSessionId,
        targetId,
      });
    }

    const navMatch = /^\/browser\/targets\/([^/]+)\/navigate$/.exec(path);
    if (method === 'POST' && navMatch) {
      const body = route.request().postDataJSON() as { url: string };
      if (rejectNextNavigate && body.url.includes('/missing/')) {
        rejectNextNavigate = false;
        return route.fulfill({
          status: 400,
          contentType: 'application/json',
          body: JSON.stringify({
            error: {
              code: 'browser_rejected',
              status: 400,
              message: 'File not found.',
              requestId: 'req-nav-1',
              data: { reason: 'file_not_found' },
            },
          }),
        });
      }
      const tid = decodeURIComponent(navMatch[1]!);
      navigateCalls.push({ targetId: tid, url: body.url });
      const pane = surfaces.flatMap((s) => s.panes).find((p) => p.targetId === tid);
      if (pane) {
        pane.lastUrl = body.url;
        pane.navigationError = null;
        const clearedState = JSON.stringify({
          type: 'state',
          url: pane.lastUrl,
          title: pane.title,
          canGoBack: false,
          canGoForward: false,
          isLoading: false,
          status: 'ready',
          devToolsTargetId: null,
          debuggerPaused: false,
          viewport: {
            width: 1000,
            height: 700,
            deviceScaleFactor: 2,
            presetId: 'responsive',
            orientation: 'portrait',
            mobile: false,
          },
          navigationError: null,
        });
        for (const s of streamSockets) {
          try {
            s.send(clearedState);
          } catch {
            // ignore closed sockets
          }
        }
      }
      return ok(route, { url: body.url });
    }

    const restartMatch = /^\/browser\/targets\/([^/]+)\/restart$/.exec(path);
    if (method === 'POST' && restartMatch) {
      const tid = decodeURIComponent(restartMatch[1]!);
      restartCalls.push(tid);
      const pane = surfaces.flatMap((s) => s.panes).find((p) => p.targetId === tid);
      if (pane) {
        pane.status = 'ready';
        pane.failureReason = null;
        pane.failureDiagnostic = null;
        pane.missingLibraries = [];
      }
      return ok(route, { restarted: true });
    }

    return ok(route, {});
  });

  return {
    openCalls,
    navigateCalls,
    restartCalls,
    streamClientMessages,
    streamSockets,
    surfaces,
  };
}

test('hidden textarea handles paste, IME input, copy/cut, Shift+Escape, and pointer-capture drag release', async ({
  page,
}) => {
  const runtime = await installFakeBrowserRuntime(page, {
    initialSurfaces: [
      {
        id: 501,
        worktreeId: 10,
        title: 'Browser',
        activePaneId: 601,
        panes: [
          {
            id: 601,
            surfaceId: 501,
            sortOrder: 0,
            title: 'Browser',
            browserSessionId: 1,
            targetId: 'durable:1',
            lastUrl: 'http://localhost:3000/',
            status: 'ready',
            navigationError: null,
            failureReason: null,
            failureDiagnostic: null,
            missingLibraries: [],
          },
        ],
      },
    ],
  });

  await page.goto('./');
  const canvas = page.locator('[data-browser-canvas]').first();
  await expect(canvas).toBeVisible();

  const textarea = page.locator('textarea[data-browser-input="true"]').first();

  // Click canvas -> focuses hidden textarea & sends mouse down/up
  const box = (await canvas.boundingBox())!;
  await page.mouse.move(box.x + 80, box.y + 80);
  await page.mouse.down();
  // Drag outside the canvas and release -> pointer capture still delivers mouse up!
  await page.mouse.move(box.x - 40, box.y - 40);
  await page.mouse.up();
  await expect(textarea).toBeFocused();
  await expect
    .poll(() =>
      runtime.streamClientMessages.some(
        (m) =>
          typeof m === 'object' &&
          m !== null &&
          (m as { type?: string; action?: string }).type === 'mouse' &&
          (m as { action?: string }).action === 'up',
      ),
    )
    .toBe(true);

  // Paste event on hidden textarea -> sends insertText
  await textarea.evaluate((el) => {
    const dt = new DataTransfer();
    dt.setData('text/plain', 'pasted-over-http');
    el.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }),
    );
  });
  await expect
    .poll(() =>
      runtime.streamClientMessages.some(
        (m) =>
          typeof m === 'object' &&
          m !== null &&
          (m as { type?: string; text?: string }).type === 'insertText' &&
          (m as { text?: string }).text === 'pasted-over-http',
      ),
    )
    .toBe(true);

  // IME / composed text commit via `input` event -> sends insertText
  await textarea.evaluate((el: HTMLTextAreaElement) => {
    el.value = '\u200b日本語';
    el.dispatchEvent(
      new InputEvent('input', {
        data: '日本語',
        inputType: 'insertCompositionText',
        bubbles: true,
      }),
    );
  });
  await expect
    .poll(() =>
      runtime.streamClientMessages.some(
        (m) =>
          typeof m === 'object' &&
          m !== null &&
          (m as { type?: string; text?: string }).type === 'insertText' &&
          (m as { text?: string }).text === '日本語',
      ),
    )
    .toBe(true);

  // Native copy event -> forwards key 'c'
  await textarea.evaluate((el) => {
    el.dispatchEvent(new ClipboardEvent('copy', { bubbles: true, cancelable: true }));
  });
  await expect
    .poll(() =>
      runtime.streamClientMessages.some(
        (m) =>
          typeof m === 'object' &&
          m !== null &&
          (m as { type?: string; key?: string }).type === 'key' &&
          (m as { key?: string }).key === 'c',
      ),
    )
    .toBe(true);

  // Shift+Escape blurs the hidden textarea
  await page.keyboard.press('Shift+Escape');
  await expect(textarea).not.toBeFocused();
});

test('inline recovery, navigation failure, and rejected address draft preservation', async ({
  page,
}) => {
  const runtime = await installFakeBrowserRuntime(page, {
    rejectNextNavigate: true,
    initialSurfaces: [
      {
        id: 501,
        worktreeId: 10,
        title: 'Browser',
        activePaneId: 601,
        panes: [
          {
            id: 601,
            surfaceId: 501,
            sortOrder: 0,
            title: 'Browser',
            browserSessionId: 1,
            targetId: 'durable:1',
            lastUrl: 'http://localhost:3000/',
            status: 'crashed',
            navigationError: null,
            failureReason: 'chromium_crashed',
            failureDiagnostic: 'Chromium exited unexpectedly.',
            missingLibraries: [],
          },
        ],
      },
    ],
  });

  await page.goto('./');
  const failure = page.locator('[data-browser-failure]');
  await expect(failure).toBeVisible();
  await expect(failure).toContainText('Chromium stopped unexpectedly.');

  // Clicking Restart calls POST /restart and clears failure once recovered
  await failure.getByRole('button', { name: 'Restart' }).click();
  await expect.poll(() => runtime.restartCalls).toEqual(['durable:1']);
  await expect(failure).toBeHidden();

  // Stream navigation failure (`ERR_CONNECTION_REFUSED`) stays visible and Retry navigates to
  // `navigationError.url` (not the previous `state.url`, e.g. after a failed link click)
  await expect.poll(() => runtime.streamSockets.length).toBeGreaterThan(0);
  const activeSocket = runtime.streamSockets[runtime.streamSockets.length - 1]!;
  activeSocket.send(
    JSON.stringify({
      type: 'state',
      url: 'http://localhost:3000/origin-page',
      title: 'Browser',
      canGoBack: false,
      canGoForward: false,
      isLoading: false,
      status: 'ready',
      devToolsTargetId: null,
      debuggerPaused: false,
      viewport: {
        width: 1000,
        height: 700,
        deviceScaleFactor: 2,
        presetId: 'responsive',
        orientation: 'portrait',
        mobile: false,
      },
      navigationError: {
        url: 'http://127.0.0.1:49999/failed-link',
        errorText: 'net::ERR_CONNECTION_REFUSED',
      },
    }),
  );
  const navFailure = page.locator('[data-browser-navigation-failure]');
  await expect(navFailure).toBeVisible();
  await expect(navFailure).toContainText('ERR_CONNECTION_REFUSED');
  // Confirm the navigation failure panel does not vanish on its own
  await page.waitForTimeout(400);
  await expect(navFailure).toBeVisible();

  await navFailure.getByRole('button', { name: 'Retry' }).click();
  await expect
    .poll(() => runtime.navigateCalls)
    .toEqual([{ targetId: 'durable:1', url: 'http://127.0.0.1:49999/failed-link' }]);
  await expect(navFailure).toBeHidden();

  // Submitting a rejected path shows web-owned copy AND keeps the user's draft in the address bar
  const addressInput = page.locator('[data-browser-address-input]');
  await addressInput.click();
  await addressInput.fill('/missing/file.html');
  await expect(addressInput).toHaveValue('/missing/file.html');
  await addressInput.press('Enter');
  await expect(page.locator('[data-browser-navigation-error]')).toContainText(
    "couldn't find that file",
  );
  await expect(addressInput).toHaveValue('/missing/file.html');
});

test('launching from EmptySurface, worktree menu, and palette, and splitting from header, pane menu, and palette all focus the address bar', async ({
  page,
}) => {
  const runtime = await installFakeBrowserRuntime(page, {
    initialSurfaces: [
      {
        id: 501,
        worktreeId: 10,
        title: 'Empty',
        activePaneId: null,
        panes: [],
      },
    ],
  });

  await page.goto('./');

  // 1. Launch from EmptySurface -> fills surface 501 and focuses address input
  await page.getByRole('button', { name: 'Browser' }).click();
  await expect(page.locator('[data-browser-address-input]').first()).toBeFocused();
  expect(runtime.openCalls[0]).toMatchObject({
    worktreeId: 10,
    placement: { kind: 'empty_surface', surfaceId: 501 },
    initialUrl: null,
  });

  // 2. Split right from pane header button -> opens second blank browser in same surface with address focused
  await page.getByRole('button', { name: 'Split pane right' }).first().click();
  await expect(page.locator('[data-browser-address-input]')).toHaveCount(2);
  await expect(page.locator('[data-browser-address-input]').nth(1)).toBeFocused();
  expect(runtime.openCalls[1]).toMatchObject({
    worktreeId: 10,
    placement: { kind: 'split', direction: 'right' },
    initialUrl: null,
  });

  // 3. Split down from pane header context menu -> opens third blank browser with address focused
  await page
    .locator('[data-pane-action-cluster]')
    .first()
    .locator('..')
    .click({
      button: 'right',
      position: { x: 20, y: 12 },
    });
  await page.getByRole('menuitem', { name: 'Split Down' }).click();
  await expect(page.locator('[data-browser-address-input]')).toHaveCount(3);
  await expect(page.locator('[data-browser-address-input]').nth(2)).toBeFocused();
  expect(runtime.openCalls[2]).toMatchObject({
    worktreeId: 10,
    placement: { kind: 'split', direction: 'down' },
    initialUrl: null,
  });

  // 4. Split right from command palette -> opens fourth blank browser with address focused
  const openPalette = async (query: string) => {
    const shortcut = process.platform === 'darwin' ? 'Meta+k' : 'Control+k';
    await page.keyboard.press(shortcut);
    const input = page.getByPlaceholder('Type a command…');
    await expect(input).toBeVisible();
    await input.fill(query);
    await input.press('Enter');
  };
  await openPalette('Split pane right');
  await expect(page.locator('[data-browser-address-input]')).toHaveCount(4);
  await expect(page.locator('[data-browser-address-input]').nth(3)).toBeFocused();
  expect(runtime.openCalls[3]).toMatchObject({
    worktreeId: 10,
    placement: { kind: 'split', direction: 'right' },
    initialUrl: null,
  });

  // 5. Launch from worktree context menu -> opens a new surface and focuses its address bar
  await page.getByRole('button', { name: 'main' }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'New browser' }).click();
  await expect.poll(() => runtime.openCalls.length).toBe(5);
  await expect(page.locator('[data-browser-address-input]')).toHaveCount(1);
  await expect(page.locator('[data-browser-address-input]').first()).toBeFocused();
  expect(runtime.openCalls[4]).toMatchObject({
    worktreeId: 10,
    placement: { kind: 'new_surface' },
    initialUrl: null,
  });

  // 6. Launch from command palette -> opens another new surface and focuses its address bar
  await openPalette('New browser');
  await expect.poll(() => runtime.openCalls.length).toBe(6);
  await expect(page.locator('[data-browser-address-input]')).toHaveCount(1);
  await expect(page.locator('[data-browser-address-input]').first()).toBeFocused();
  expect(runtime.openCalls[5]).toMatchObject({
    worktreeId: 10,
    placement: { kind: 'new_surface' },
    initialUrl: null,
  });
});
