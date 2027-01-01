import { expect, test, type Page, type Route } from '@playwright/test';

import { dragAcross, selectedText } from './support/select-text.js';

/**
 * Production browser pane & BrowserView integration specs against a faked runtime + WebSocket
 * stream on the existing `/test-support/startup/` production App fixture.
 *
 * Covers the client behaviors unit markup tests cannot establish:
 * - hidden textarea paste, IME input, copy/cut, Shift+Escape blur, and pointer-capture drag/release
 * - inline recovery (host setup / crash + Retry/Restart) and navigation failure (`ERR_CONNECTION_REFUSED`)
 * - address-bar focus landing on fresh launch & split, plus draft preservation on rejected address
 * - launching from palette, worktree context menu, and EmptySurface, and splitting from header, pane menu, and palette
 * - the one-row toolbar at wide and narrow pane widths, path suggestions, the pane's own shortcuts and palette group
 * - who is in control: an agent's pane and cursor, requests, leaving the surface, and the keyboard through all of it
 * - device mode, shared with other viewers, and docked DevTools: side, size, focus and the paused banner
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

interface FakeControl {
  mode: 'human' | 'agent' | 'unclaimed';
  idleExpiresAt: string | null;
  leaseExpiresAt: string | null;
  pendingRequest: { requestId: string; requestedAt: string; expiresAt: string } | null;
}

const LATER = '2099-01-01T00:00:00.000Z';
const NOBODY: FakeControl = {
  mode: 'unclaimed',
  idleExpiresAt: null,
  leaseExpiresAt: null,
  pendingRequest: null,
};
const HUMAN: FakeControl = { ...NOBODY, mode: 'human', idleExpiresAt: LATER };
const STARTING: FakeControl = { ...NOBODY, mode: 'agent' };
const DRIVING: FakeControl = { ...STARTING, leaseExpiresAt: LATER };
const requested = (requestId: string): FakeControl => ({
  ...HUMAN,
  pendingRequest: { requestId, requestedAt: LATER, expiresAt: LATER },
});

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
  /** Nobody's when left out. */
  control?: FakeControl;
  /** What the page's stream says beyond the defaults. `pushState` adds to it. */
  live?: Partial<{
    canGoBack: boolean;
    canGoForward: boolean;
    isLoading: boolean;
    devToolsTargetId: string | null;
    debuggerPaused: boolean;
    viewport: typeof PANE_VIEWPORT;
  }>;
}

const PANE_VIEWPORT = {
  width: 1000,
  height: 700,
  deviceScaleFactor: 2,
  presetId: 'responsive',
  orientation: 'portrait',
  mobile: false,
};

const streamState = (pane: FakePane) => ({
  type: 'state' as const,
  url: pane.lastUrl,
  title: pane.title,
  canGoBack: false,
  canGoForward: false,
  isLoading: false,
  status: pane.status === 'idle' ? 'ready' : pane.status,
  devToolsTargetId: null as string | null,
  debuggerPaused: false,
  viewport: PANE_VIEWPORT,
  navigationError: pane.navigationError,
  control: pane.control ?? NOBODY,
  ...pane.live,
});

/** One browser surface; `lastUrl: null` is a blank pane. */
const browserSurface = (pane: Partial<FakePane> = {}): FakeSurface => ({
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
      ...pane,
    },
  ],
});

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
  /** Reload, Back and Forward, in the order they were asked for. */
  const pageCalls: string[] = [];
  const devToolsLoads = { count: 0 };
  const presetCalls: Record<string, unknown>[] = [];
  /** Take, release and answers to requests, in the order they were asked for. */
  const controlCalls: unknown[] = [];
  const eventSockets: FakeStreamSocket[] = [];
  let failNextAnswer = false;
  const streamClientMessages: unknown[] = [];
  const streamSockets: FakeStreamSocket[] = [];
  let rejectNextNavigate = options.rejectNextNavigate === true;

  const broadcast = (pane: FakePane) => {
    for (const socket of streamSockets) {
      try {
        socket.send(JSON.stringify(streamState(pane)));
      } catch {
        // ignore closed sockets
      }
    }
  };
  /** Changes what the first pane's page reports, as another viewer or Chromium would. */
  const pushState = (live: NonNullable<FakePane['live']>) => {
    const pane = surfaces[0]!.panes[0]!;
    pane.live = { ...pane.live, ...live };
    broadcast(pane);
  };

  /** Hands the first pane to someone, in the session and on its stream, the way the runtime does. */
  const setControl = (control: FakeControl, delivery: { readonly stream?: boolean } = {}) => {
    const pane = surfaces[0]!.panes[0]!;
    pane.control = control;
    if (delivery.stream !== false) broadcast(pane);
    const event = JSON.stringify({
      id: `evt_control_${Math.random()}`,
      type: 'browser_session_changed',
      occurredAt: '2026-06-12T00:00:00.000Z',
      payload: {
        browserSessionId: pane.browserSessionId,
        worktreeId: 10,
        surfaceId: pane.surfaceId,
        paneId: pane.id,
      },
    });
    for (const socket of eventSockets) socket.send(event);
  };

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
            control: p.control ?? NOBODY,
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
    eventSockets.push({ send: (d) => ws.send(d), close: (opts) => ws.close(opts) });
    ws.onMessage(() => {});
  });

  await page.routeWebSocket(/\/api\/v1\/browser\/targets\/([^/?]+)\/stream/, (ws) => {
    const match = /\/targets\/([^/?]+)\/stream/.exec(ws.url());
    const targetId = decodeURIComponent(match?.[1] ?? '');
    const socketHandle: FakeStreamSocket = {
      send: (d) => ws.send(d),
      close: (opts) => ws.close(opts),
    };
    streamSockets.push(socketHandle);

    const pane = surfaces.flatMap((s) => s.panes).find((p) => p.targetId === targetId);
    if (pane) {
      ws.send(JSON.stringify(streamState(pane)));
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

  // Stands in for DevTools: a document with state of its own that a remount would lose.
  await page.route(/\/devtools\/devtools_app\.html/, (route) => {
    devToolsLoads.count += 1;
    return route.fulfill({
      contentType: 'text/html',
      // Like the real one, it reads its theme once, as it loads.
      body: `<!doctype html><title>DevTools</title><input aria-label="Console" /><p>Elements</p>
        <output>loading</output><script>
          document.querySelector('output').textContent = 'theme ' + localStorage.getItem('ui-theme');
        </script>`,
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
        broadcast(pane);
      }
      return ok(route, { url: body.url });
    }

    const controlMatch =
      /^\/browser\/sessions\/(\d+)\/control\/(take|release|requests\/([^/]+)\/respond)$/.exec(path);
    if (method === 'POST' && controlMatch) {
      const body = route.request().postDataJSON() as { decision?: string } | null;
      const requestId = controlMatch[3];
      controlCalls.push(requestId ? { requestId, ...body } : controlMatch[2]);
      const pane = surfaces.flatMap((s) => s.panes)[0]!;
      if (requestId && failNextAnswer) {
        failNextAnswer = false;
        return route.fulfill({
          status: 400,
          contentType: 'application/json',
          body: JSON.stringify({
            error: {
              code: 'browser_rejected',
              status: 400,
              message: 'starting',
              requestId: 'browser-spec',
              data: { reason: 'browser_starting' },
            },
          }),
        });
      }
      const next =
        controlMatch[2] === 'take'
          ? HUMAN
          : requestId
            ? body?.decision === 'allow'
              ? DRIVING
              : HUMAN
            : NOBODY;
      setControl(next);
      return ok(route, {
        browserSessionId: pane.browserSessionId,
        control: next,
        ...(requestId ? { applied: true } : { released: true }),
      });
    }

    const actionMatch = /^\/browser\/targets\/[^/]+\/(reload|back|forward)$/.exec(path);
    if (method === 'POST' && actionMatch) {
      const body = route.request().postDataJSON() as { hard?: boolean } | null;
      pageCalls.push(body?.hard ? 'hard reload' : actionMatch[1]!);
      return ok(route, {});
    }

    const presetMatch = /^\/browser\/targets\/([^/]+)\/viewport-preset$/.exec(path);
    if (method === 'POST' && presetMatch) {
      const body = route.request().postDataJSON() as {
        presetId: string;
        orientation: string;
        width: number | null;
        height: number | null;
      };
      presetCalls.push(body);
      pushState({
        viewport:
          body.presetId === 'responsive'
            ? PANE_VIEWPORT
            : {
                ...PANE_VIEWPORT,
                presetId: body.presetId,
                orientation: body.orientation,
                width: body.width!,
                height: body.height!,
                mobile: true,
              },
      });
      return ok(route, {});
    }

    if (method === 'POST' && path === '/paths/suggestions') {
      const { input: typed } = route.request().postDataJSON() as { input: string };
      const files = [
        { path: '/site/pages', label: 'pages', kind: 'directory', hidden: false },
        { path: '/site/page.html', label: 'page.html', kind: 'file', hidden: false },
        { path: '/site/pages/about.html', label: 'about.html', kind: 'file', hidden: false },
      ];
      const parent = typed.slice(0, typed.lastIndexOf('/') + 1);
      return ok(route, {
        basePath: parent,
        input: typed,
        suggestions: files.filter(
          (file) => file.path.startsWith(typed) && file.path === `${parent}${file.label}`,
        ),
      });
    }

    const uploadMatch = /^\/browser\/targets\/([^/]+)\/upload$/.exec(path);
    if (method === 'POST' && uploadMatch) {
      if (url.searchParams.get('chooserId') === 'chooser-too-large') {
        return route.fulfill({
          status: 413,
          contentType: 'application/json',
          body: JSON.stringify({
            error: {
              code: 'browser_upload_too_large',
              status: 413,
              message: 'Too large',
              requestId: 'browser-spec',
              data: { maxBytes: 48 * 1024 * 1024, maxFiles: 20 },
            },
          }),
        });
      }
      return ok(route, { acceptedCount: 1 });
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

  const pushControl = (message: Record<string, unknown>) => {
    for (const socket of streamSockets) {
      try {
        socket.send(JSON.stringify(message));
      } catch {
        // ignore closed sockets
      }
    }
  };

  return {
    openCalls,
    navigateCalls,
    restartCalls,
    pageCalls,
    devToolsLoads,
    presetCalls,
    controlCalls,
    setControl,
    failNextAnswer: () => {
      failNextAnswer = true;
    },
    pushState,
    pushControl,
    streamClientMessages,
    streamSockets,
    surfaces,
  };
}

/**
 * Clicks something in the pane and waits for that activation to finish: saving it puts focus back on the active pane a
 * moment later, which only a test is fast enough to run into.
 */
async function activated(page: Page, click: () => Promise<void>) {
  const saved = page.waitForResponse(/\/environment-focus$/);
  await click();
  await saved;
  await page.evaluate(async () => {
    for (let frame = 0; frame < 4; frame += 1) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
  });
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
  await activated(page, () => page.mouse.down());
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
      control: NOBODY,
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

  // It outlives losing focus, but not the page it was typed over.
  await addressInput.blur();
  await expect(addressInput).toHaveValue('/missing/file.html');
  const target = runtime.surfaces[0]!.panes[0]!;
  target.lastUrl = 'http://localhost:3000/followed-link';
  runtime.pushState({});
  await expect(page.locator('[data-browser-address]')).toHaveText('localhost:3000/followed-link');
});

const DIAGNOSTIC = 'error while loading shared libraries: libnss3.so';
/** What reveals the copy button: the wrapper whose opacity changes. */
const copyReveal = (page: Page) =>
  page.getByRole('button', { name: 'Copy message' }).locator('xpath=..');
const pageInput = (page: Page) => page.locator('textarea[data-browser-input="true"]').first();

for (const [name, marker, failing, text] of [
  [
    'startup failure',
    '[data-browser-failure]',
    {
      status: 'failed',
      failureReason: 'missing_libraries',
      failureDiagnostic: DIAGNOSTIC,
      missingLibraries: ['libnss3.so'],
    },
    'loading shared libraries',
  ],
  [
    'navigation failure',
    '[data-browser-navigation-failure]',
    {
      navigationError: { url: 'http://localhost:3000/', errorText: 'net::ERR_CONNECTION_REFUSED' },
    },
    'ERR_CONNECTION_REFUSED',
  ],
] as const) {
  test(`a ${name} can be selected by mouse and copied, by hand or with its button`, async ({
    page,
    context,
  }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await installFakeBrowserRuntime(page, {
      initialSurfaces: [
        browserSurface({ ...failing, missingLibraries: [...(failing.missingLibraries ?? [])] }),
      ],
    });
    await page.goto('./');
    const card = page.locator(marker);
    await expect(card).toBeVisible();
    const clipboard = () => page.evaluate(() => navigator.clipboard.readText());

    await dragAcross(page, card, text);
    expect(await selectedText(page)).toBe(text);
    await page.keyboard.press('ControlOrMeta+C');
    await expect.poll(clipboard).toBe(text);

    // A plain click drops the selection, and the page takes the keyboard again.
    await card.getByRole('paragraph').first().click();
    await expect(pageInput(page)).toBeFocused();

    const copyButton = card.getByRole('button', { name: 'Copy message' });
    await page.mouse.move(0, 0);
    await expect(copyReveal(page)).toHaveCSS('opacity', '0');
    await card.getByRole('paragraph').first().hover();
    await expect(copyReveal(page)).toHaveCSS('opacity', '1');
    await copyButton.click();
    await expect(card.getByRole('button', { name: 'Copied' })).toBeVisible();
    const copied = await clipboard();
    expect(copied).toContain(text);
    expect(copied).toContain((await card.getByRole('paragraph').first().textContent())!);
  });
}

test('the copy button shows on keyboard focus and says when it could not copy', async ({
  page,
}) => {
  await page.addInitScript(() =>
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true }),
  );
  await installFakeBrowserRuntime(page, {
    initialSurfaces: [browserSurface({ status: 'failed', failureReason: 'launch_failed' })],
  });
  await page.goto('./');
  const card = page.locator('[data-browser-failure]');
  await card.getByRole('button', { name: 'Retry' }).focus();
  await page.keyboard.press('Shift+Tab');
  const copyButton = card.getByRole('button', { name: 'Copy message' });
  await expect(copyButton).toBeFocused();
  await expect(copyReveal(page)).toHaveCSS('opacity', '1');
  await page.keyboard.press('Enter');
  await expect(card.getByRole('button', { name: 'Copy failed' })).toBeVisible();
});

test('selecting text in a pane that was not active keeps it once the activation is saved', async ({
  page,
}) => {
  const first = browserSurface({ status: 'failed', failureReason: 'launch_failed' });
  first.panes.push({
    ...first.panes[0]!,
    id: 602,
    sortOrder: 1,
    browserSessionId: 2,
    targetId: 'durable:2',
    status: 'ready',
    failureReason: null,
  });
  first.activePaneId = 602;
  await installFakeBrowserRuntime(page, { initialSurfaces: [first] });
  await page.goto('./');
  const card = page.locator('[data-browser-target="durable:1"] [data-browser-failure]');
  await expect(card).toBeVisible();
  await activated(page, () => dragAcross(page, card, 'headless browser'));
  expect(await selectedText(page)).toBe('headless browser');
});

test('coming back to a pane ends the selection left in it and gives it the keyboard', async ({
  page,
}) => {
  await installFakeBrowserRuntime(page, {
    initialSurfaces: [browserSurface({ status: 'failed', failureReason: 'launch_failed' })],
  });
  await page.goto('./');
  const card = page.locator('[data-browser-failure]');
  await dragAcross(page, card, 'headless browser');
  expect(await selectedText(page)).toBe('headless browser');
  await page.getByRole('button', { name: /^main/ }).first().click();
  await expect(pageInput(page)).toBeFocused();
  expect(await selectedText(page)).toBe('');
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

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';
const DEVTOOLS = '[data-browser-devtools]';
const live = { devToolsTargetId: 'WINDOW1' };
/** The pane at a wide and a narrow width: the toolbar answers to the pane, so the window only sets it up. */
const WIDE = { width: 1300, height: 800 };
const NARROW = { width: 760, height: 800 };

const pane = (page: Page) => page.locator('[data-pane-kind="browser_session"]').first();
const tool = (page: Page, name: string) => pane(page).getByRole('button', { name, exact: true });
const address = (page: Page) => page.locator('[data-browser-address-input]').first();

test('the toolbar keeps every tool in a wide pane and folds the rest into More in a narrow one', async ({
  page,
}) => {
  await page.setViewportSize(WIDE);
  const runtime = await installFakeBrowserRuntime(page, {
    initialSurfaces: [browserSurface({ live: { ...live, canGoForward: true } })],
  });
  await page.goto('./');
  const secondary = ['Forward', 'Copy URL', 'Device size', 'DevTools'];
  for (const name of secondary) await expect(tool(page, name)).toBeVisible();
  await expect(tool(page, 'More')).toBeHidden();
  await expect(page.locator('[data-browser-address]')).toHaveText('localhost:3000/');

  // Shift-click and the button's own menu are the two ways to a hard reload.
  await tool(page, 'Reload').click();
  await tool(page, 'Reload').click({ modifiers: ['Shift'] });
  await tool(page, 'Reload').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Hard reload' }).click();
  await expect.poll(() => runtime.pageCalls).toEqual(['reload', 'hard reload', 'hard reload']);

  await page.setViewportSize(NARROW);
  expect((await pane(page).boundingBox())!.width).toBeLessThan(560);
  for (const name of secondary) await expect(tool(page, name)).toBeHidden();
  for (const name of ['Back', 'Reload']) await expect(tool(page, name)).toBeVisible();
  await expect(tool(page, 'Split pane right')).toBeVisible();
  await tool(page, 'More').click();
  await expect(page.getByRole('menuitem')).toHaveText([
    'Forward',
    'Hard reload',
    'Copy URL',
    'Device size',
    'DevTools',
  ]);
  await page.getByRole('menuitem', { name: 'Forward' }).click();
  await expect.poll(() => runtime.pageCalls.at(-1)).toBe('forward');
});

for (const hold of [0, 100, 200]) {
  test(`a menu opened by a ${hold} ms click keeps the keyboard`, async ({ page }) => {
    await page.setViewportSize(NARROW);
    await installFakeBrowserRuntime(page, { initialSurfaces: [browserSurface({ live })] });
    await page.goto('./');
    await activated(page, () => pane(page).locator('[data-browser-canvas]').click());

    await activated(page, () => tool(page, 'More').click({ delay: hold }));
    const menu = page.getByRole('menu');
    await expect(menu).toBeVisible();
    await expect.poll(() => menu.evaluate((el) => el.contains(document.activeElement))).toBe(true);
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
  });
}

test('a click inside selected text drops the selection and gives the page the keyboard', async ({
  page,
}) => {
  await installFakeBrowserRuntime(page, {
    initialSurfaces: [browserSurface({ status: 'failed', failureReason: 'launch_failed' })],
  });
  await page.goto('./');
  const card = page.locator('[data-browser-failure]');
  await dragAcross(page, card, 'headless browser');
  expect(await selectedText(page)).toBe('headless browser');
  const inside = await page.evaluate(() => {
    const box = window.getSelection()!.getRangeAt(0).getBoundingClientRect();
    return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
  });
  await page.mouse.click(inside.x, inside.y, { delay: 100 });
  await expect(pageInput(page)).toBeFocused();
  expect(await selectedText(page)).toBe('');
});

test('the address bar completes folders, opens files, and submits an untouched address as it was', async ({
  page,
}) => {
  const stored = 'file:///site/my%20page.html?mode=a#part';
  const runtime = await installFakeBrowserRuntime(page, {
    initialSurfaces: [browserSurface({ lastUrl: stored, live })],
  });
  await page.goto('./');
  await expect(page.locator('[data-browser-address]')).toHaveText('/site/my page.html');
  // Saving the pane as active re-asserts its focus, which must leave the address bar alone.
  await activated(page, () => address(page).click());
  await expect(address(page)).toBeFocused();
  await expect(address(page)).toHaveValue('/site/my page.html');
  await page.keyboard.press('Enter');
  await expect.poll(() => runtime.navigateCalls.at(-1)?.url).toBe(stored);

  await address(page).click();
  await address(page).fill('/site/pa');
  const options = page.getByRole('option');
  await expect(options).toHaveText(['pages/', 'page.html']);
  // Tab completes without opening, and a folder goes on listing what is inside it.
  await page.keyboard.press('Tab');
  await expect(address(page)).toHaveValue('/site/pages/');
  await expect(options).toHaveText(['about.html']);
  expect(runtime.navigateCalls).toHaveLength(1);
  await page.keyboard.press('ArrowDown');
  await expect(options).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Enter');
  await expect.poll(() => runtime.navigateCalls.at(-1)?.url).toBe('/site/pages/about.html');
  await expect(page.locator('[data-browser-input="true"]')).toBeFocused();

  // Web addresses are edited in full, so a missing scheme never changes which page an edit opens.
  await address(page).click();
  await address(page).fill('http://localhost:4000/');
  await page.keyboard.press('Enter');
  await expect(page.locator('[data-browser-address]')).toHaveText('localhost:4000/');
  await address(page).click();
  await expect(address(page)).toHaveValue('http://localhost:4000/');
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-browser-input="true"]')).toBeFocused();
});

test('the pane’s shortcuts work only inside it, and the page never sees a claimed key', async ({
  page,
}) => {
  const runtime = await installFakeBrowserRuntime(page, {
    initialSurfaces: [browserSurface({ live: { ...live, canGoBack: true, canGoForward: true } })],
  });
  await page.goto('./');
  await page.evaluate(() => ((window as unknown as { kept: boolean }).kept = true));
  const input = page.locator('[data-browser-input="true"]');
  await activated(page, () => page.locator('[data-browser-canvas]').click());
  await expect(input).toBeFocused();

  await page.keyboard.press(`${MOD}+r`);
  await page.keyboard.press(`${MOD}+Shift+r`);
  await page.keyboard.press(`${MOD}+[`);
  await page.keyboard.press(`${MOD}+]`);
  await expect.poll(() => runtime.pageCalls).toEqual(['reload', 'hard reload', 'back', 'forward']);
  await page.keyboard.press('q');
  const keys = () =>
    runtime.streamClientMessages
      .filter((message) => (message as { type?: string }).type === 'key')
      .map((message) => (message as { key: string }).key.toLowerCase());
  await expect.poll(keys).toContain('q');
  // Neither the press nor its release: a release alone would be for a key the page never saw go down.
  for (const claimed of ['r', '[', ']']) expect(keys()).not.toContain(claimed);

  // In the address bar, Reload still means the page while the brackets belong to the text.
  await page.keyboard.press(`${MOD}+l`);
  await expect(address(page)).toBeFocused();
  await page.keyboard.press(`${MOD}+r`);
  await page.keyboard.press(`${MOD}+[`);
  await expect.poll(() => runtime.pageCalls.length).toBe(5);
  expect(runtime.pageCalls.at(-1)).toBe('reload');

  // Outside the pane the keys are not the pane's. (Cancelled here, or Chrome would reload Isagi.)
  await page.evaluate(() => window.addEventListener('keydown', (event) => event.preventDefault()));
  await page.getByRole('button', { name: /Add project/u }).focus();
  await page.keyboard.press(`${MOD}+r`);
  await page.keyboard.press(`${MOD}+[`);
  await page.keyboard.press(`${MOD}+l`);
  await expect(address(page)).not.toBeFocused();
  expect(runtime.pageCalls).toHaveLength(5);
  expect(await page.evaluate(() => (window as unknown as { kept?: boolean }).kept)).toBe(true);
});

test('a blank pane offers no tools, and keeps Reload from reloading Isagi', async ({ page }) => {
  const runtime = await installFakeBrowserRuntime(page, {
    initialSurfaces: [browserSurface({ lastUrl: null })],
  });
  await page.goto('./');
  await page.evaluate(() => ((window as unknown as { kept: boolean }).kept = true));
  for (const name of ['Back', 'Forward', 'Reload', 'Copy URL', 'Device size', 'DevTools']) {
    await expect(tool(page, name)).toBeDisabled();
  }
  await address(page).click();
  await page.keyboard.press(`${MOD}+r`);
  await page.waitForTimeout(200);
  expect(await page.evaluate(() => (window as unknown as { kept?: boolean }).kept)).toBe(true);
  expect(runtime.pageCalls).toEqual([]);
});

test('device mode: presets, rotation, sizes and a dragged edge, all shared with other viewers', async ({
  page,
}) => {
  const runtime = await installFakeBrowserRuntime(page, {
    initialSurfaces: [browserSurface({ live })],
  });
  await page.goto('./');
  await tool(page, 'Device size').click();
  const controls = page.locator('[data-browser-device-controls]');
  await expect(controls).toBeVisible();
  const width = page.getByRole('textbox', { name: 'Width' });
  const height = page.getByRole('textbox', { name: 'Height' });
  await expect(width).toHaveValue('390');
  await expect(height).toHaveValue('844');

  await tool(page, 'Rotate').click();
  await expect(width).toHaveValue('844');
  expect(runtime.presetCalls.at(-1)).toEqual({
    presetId: 'mobile_standard',
    orientation: 'landscape',
    width: 844,
    height: 390,
  });
  await tool(page, 'Device preset').click();
  await page.getByRole('menuitem', { name: /^Tablet/u }).click();
  await expect(width).toHaveValue('768');
  await width.fill('9000');
  await page.keyboard.press('Enter');
  await expect(width).toHaveValue('3840');
  await expect(tool(page, 'Device preset')).toHaveText('Custom');

  // The page keeps its size while the edge is dragged, and takes the new one on release.
  await tool(page, 'Device preset').click();
  await page.getByRole('menuitem', { name: /^Phone/u }).click();
  await expect(width).toHaveValue('390');
  const edge = page.locator('[data-browser-device-edge="width"]');
  const grab = async () => {
    const box = (await edge.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + 40, box.y + box.height / 2, { steps: 3 });
  };
  let calls = runtime.presetCalls.length;
  await grab();
  await expect(page.locator('[data-browser-device-draft]')).toBeVisible();
  expect(runtime.presetCalls).toHaveLength(calls);
  await page.mouse.up();
  await expect.poll(() => runtime.presetCalls.length).toBe(calls + 1);
  expect(Number(runtime.presetCalls.at(-1)!.width)).toBeGreaterThan(390);

  // Another viewer leaving device mode ends this drag: releasing it must not turn the device back on.
  calls = runtime.presetCalls.length;
  await grab();
  runtime.pushState({ viewport: PANE_VIEWPORT });
  await expect(controls).toHaveCount(0);
  await page.mouse.up();
  await page.waitForTimeout(200);
  expect(runtime.presetCalls).toHaveLength(calls);
  await expect(controls).toHaveCount(0);
});

test('docked DevTools moves sides without remounting, stays usable, and keeps the keyboard', async ({
  page,
}) => {
  await page.setViewportSize(WIDE);
  const runtime = await installFakeBrowserRuntime(page, {
    initialSurfaces: [browserSurface({ live })],
  });
  await page.goto('./');
  await tool(page, 'DevTools').click();
  const dock = page.locator(DEVTOOLS);
  await expect(dock).toBeVisible();
  const consoleInput = page.frameLocator(`${DEVTOOLS} iframe`).getByLabel('Console');
  await consoleInput.fill('kept');

  await tool(page, 'Move DevTools to bottom').click();
  await expect(page.locator('[data-browser-dock="bottom"]')).toBeVisible();
  await expect(consoleInput).toHaveValue('kept');
  await tool(page, 'Move DevTools to right').click();
  await expect(page.locator('[data-browser-dock="right"]')).toBeVisible();
  await expect(consoleInput).toHaveValue('kept');

  // Neither side can be squeezed away, by keyboard or pointer; double-click goes back to half.
  const divider = page.getByRole('slider', { name: 'Resize DevTools' });
  const viewWidth = async () => (await page.locator('[data-browser-view]').boundingBox())!.width;
  const dockWidth = async () => (await dock.boundingBox())!.width;
  const initial = await dockWidth();
  await divider.focus();
  await page.keyboard.press('ArrowLeft');
  await expect.poll(dockWidth).toBeCloseTo(initial + 16, 0);
  const drag = async (x: number) => {
    const box = (await divider.boundingBox())!;
    await page.mouse.move(box.x, box.y + 100);
    await page.mouse.down();
    await page.mouse.move(x, box.y + 100, { steps: 4 });
    await page.mouse.up();
  };
  await drag(WIDE.width - 5);
  await expect.poll(dockWidth).toBeCloseTo(300, 0);
  await drag(5);
  await expect.poll(viewWidth).toBeGreaterThanOrEqual(238);
  await divider.dblclick();
  await expect.poll(dockWidth).toBeCloseTo(initial, 0);

  // The palette still opens from inside DevTools.
  await consoleInput.click();
  await expect(page.locator(`${DEVTOOLS} iframe`)).toBeFocused();
  await page.keyboard.press(`${MOD}+k`);
  await expect(page.getByPlaceholder('Type a command…')).toBeVisible();
  await page.keyboard.press('Escape');

  // A pane too narrow for both side by side docks at the bottom, and says why it cannot move.
  await page.setViewportSize(NARROW);
  await expect(page.locator('[data-browser-dock="bottom"]')).toBeVisible();
  await expect(tool(page, 'Too narrow to dock right')).toBeDisabled();
  await expect(consoleInput).toHaveValue('kept');
  await page.setViewportSize(WIDE);

  runtime.pushState({ debuggerPaused: true });
  await expect(page.locator('[data-browser-paused]')).toContainText('Paused in DevTools');
  runtime.pushState({ debuggerPaused: false });
  await expect(page.locator('[data-browser-paused]')).toHaveCount(0);

  // The page's window is gone, as after a crash: the dock waits for the next one.
  runtime.pushState({ devToolsTargetId: null });
  await expect(dock).toContainText('DevTools reconnects when the page is back.');
  await expect(tool(page, 'Device size')).toBeDisabled();
  runtime.pushState({ devToolsTargetId: 'WINDOW2' });
  await expect(page.locator(`${DEVTOOLS} iframe`)).toHaveAttribute('src', /page\/WINDOW2$/u);
  await tool(page, 'Close DevTools').click();
  await expect(dock).toHaveCount(0);
});

test('docked DevTools reloads once in the new theme when Isagi changes theme', async ({ page }) => {
  await page.setViewportSize(WIDE);
  const runtime = await installFakeBrowserRuntime(page, {
    initialSurfaces: [browserSurface({ live })],
  });
  await page.goto('./');
  await tool(page, 'DevTools').click();
  const frame = page.frameLocator(`${DEVTOOLS} iframe`);
  // The fixture page starts in the default theme, light.
  await expect(frame.locator('output')).toHaveText('theme "default"');
  await tool(page, 'Move DevTools to bottom').click();
  await page.getByRole('slider', { name: 'Resize DevTools' }).focus();
  await page.keyboard.press('ArrowUp');
  const box = await page.locator(DEVTOOLS).boundingBox();

  let loads = 1;
  for (const [theme, stored] of [
    ['dark', 'theme "dark"'],
    ['light', 'theme "default"'],
  ] as const) {
    await page.evaluate((next) => (document.documentElement.dataset.theme = next), theme);
    await expect(frame.locator('output')).toHaveText(stored);
    loads += 1;
    expect(runtime.devToolsLoads.count).toBe(loads);
    await expect(page.locator('[data-browser-dock="bottom"]')).toBeVisible();
    expect(await page.locator(DEVTOOLS).boundingBox()).toEqual(box);
  }
});

test('the loading line shows for as long as the page loads', async ({ page }) => {
  const runtime = await installFakeBrowserRuntime(page, {
    initialSurfaces: [browserSurface({ live })],
  });
  await page.goto('./');
  await expect(tool(page, 'DevTools')).toBeEnabled();
  const line = page.locator('[data-browser-progress]');
  await expect(line).toHaveCount(0);
  runtime.pushState({ isLoading: true });
  await expect(line).toBeVisible();
  // It lies along the bottom of the header and takes no room of its own.
  const header = (await line.locator('..').boundingBox())!;
  const bar = (await line.boundingBox())!;
  expect(bar.width).toBeCloseTo(header.width, 0);
  expect(bar.y + bar.height).toBeCloseTo(header.y + header.height, -1);
  await page.waitForTimeout(500);
  await expect(line).toBeVisible();
  runtime.pushState({ isLoading: false });
  await expect(line).toHaveCount(0);
});

test('the palette acts on the focused browser pane, and only on one', async ({ page }) => {
  const runtime = await installFakeBrowserRuntime(page, {
    initialSurfaces: [browserSurface({ live })],
  });
  await page.goto('./');
  await activated(page, () => page.locator('[data-browser-canvas]').click());
  const choose = async (query: string) => {
    await page.keyboard.press(`${MOD}+k`);
    const input = page.getByPlaceholder('Type a command…');
    await input.fill(query);
    await input.press('Enter');
    await expect(input).toBeHidden();
  };
  await choose('Hard reload page');
  await expect.poll(() => runtime.pageCalls).toEqual(['hard reload']);
  await choose('Focus address bar');
  await expect(address(page)).toBeFocused();
  await choose('Toggle DevTools');
  await expect(page.locator(DEVTOOLS)).toBeVisible();

  // Control changes hands from the keyboard too, and the keyboard lands where it then belongs.
  await choose('Toggle DevTools');
  runtime.setControl(DRIVING);
  await expect(pane(page)).toBeFocused();
  await choose('Take control of browser');
  await expect(page.locator('[data-browser-input="true"]')).toBeFocused();
  await choose('Release control of browser');
  await expect.poll(() => runtime.controlCalls).toEqual(['take', 'release']);
});

test('page prompts render in the overlay layer, work by keyboard, handle upload limits, withdraw expired downloads, and popupOpened activates the new surface', async ({
  page,
}) => {
  await page.setViewportSize(WIDE);
  const popupSurface = browserSurface({
    id: 602,
    surfaceId: 502,
    title: 'Browser 2',
    browserSessionId: 2,
    targetId: 'durable:2',
    lastUrl: 'http://localhost:3000/popup',
  });
  popupSurface.id = 502;
  popupSurface.activePaneId = 602;

  const runtime = await installFakeBrowserRuntime(page, {
    initialSurfaces: [browserSurface({ live }), popupSurface],
  });
  await page.goto('./');
  await expect(tool(page, 'DevTools')).toBeEnabled();

  // 1. <select> menu opens in the overlay layer and selects via keyboard (ArrowDown + Enter).
  runtime.pushControl({
    type: 'selectMenu',
    selectId: 'sel-1',
    x: 40,
    y: 50,
    width: 180,
    height: 32,
    selectedIndex: 0,
    options: [
      { label: 'Alpha', disabled: false },
      { label: 'Beta', disabled: false },
      { label: 'Gamma (disabled)', disabled: true },
    ],
  });
  const menu = page.locator('[data-browser-overlay-layer] [data-browser-select-menu="sel-1"]');
  await expect(menu).toBeVisible();
  await expect(menu).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(menu).toHaveCount(0);
  expect(runtime.streamClientMessages).toContainEqual({
    type: 'selectReply',
    selectId: 'sel-1',
    index: 1,
  });

  // 2. Prompt dialog accepts keyboard input + Enter.
  runtime.pushControl({
    type: 'dialog',
    dialogId: 'dlg-1',
    dialogType: 'prompt',
    message: 'Enter a label for this build',
    defaultPrompt: 'v1',
  });
  const dialogInput = page.locator('[data-browser-overlay-layer] [data-browser-dialog-input]');
  await expect(dialogInput).toBeFocused();
  await dialogInput.fill('v2-release');
  await page.keyboard.press('Enter');
  await expect(page.locator('[data-browser-dialog]')).toHaveCount(0);
  expect(runtime.streamClientMessages).toContainEqual({
    type: 'dialogReply',
    dialogId: 'dlg-1',
    accept: true,
    promptText: 'v2-release',
  });

  // 3. Confirm dialog dismisses on Escape.
  runtime.pushControl({
    type: 'dialog',
    dialogId: 'dlg-2',
    dialogType: 'confirm',
    message: 'Discard unsaved draft?',
    defaultPrompt: '',
  });
  await expect(page.locator('[data-browser-dialog="confirm"]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-browser-dialog]')).toHaveCount(0);
  expect(runtime.streamClientMessages).toContainEqual({
    type: 'dialogReply',
    dialogId: 'dlg-2',
    accept: false,
    promptText: null,
  });

  // 4. File chooser bar shows inline error on 413 and cancels cleanly.
  runtime.pushControl({
    type: 'fileChooser',
    chooserId: 'chooser-too-large',
    multiple: true,
    accept: ['.txt'],
  });
  const fileBar = page.locator('[data-browser-overlay-layer] [data-browser-file-chooser]');
  await expect(fileBar).toBeVisible();
  await fileBar.locator('[data-browser-file-input]').setInputFiles({
    name: 'big.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('hello'),
  });
  await expect(fileBar.locator('[data-browser-file-error]')).toContainText('48 MiB');
  await fileBar.locator('[data-browser-file-cancel]').click();
  await expect(fileBar).toHaveCount(0);
  expect(runtime.streamClientMessages).toContainEqual({
    type: 'fileChooserCancel',
    chooserId: 'chooser-too-large',
  });

  // 5. Download bar shows explicit Save on completion, withdraws on expired, and supports local dismiss.
  runtime.pushControl({
    type: 'download',
    downloadId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    fileName: 'report.csv',
    state: 'completed',
    receivedBytes: 256,
    totalBytes: 256,
  });
  const saveLink = page.locator(
    '[data-browser-overlay-layer] [data-browser-download-save="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"]',
  );
  await expect(saveLink).toBeVisible();
  await expect(saveLink).toHaveAttribute('download', 'report.csv');
  runtime.pushControl({
    type: 'download',
    downloadId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    fileName: 'report.csv',
    state: 'expired',
    receivedBytes: 0,
    totalBytes: 0,
  });
  await expect(saveLink).toHaveCount(0);

  // 6. popupOpened activates the new popup surface for the clicking viewer.
  runtime.pushControl({
    type: 'popupOpened',
    worktreeId: 10,
    surfaceId: 502,
    paneId: 602,
  });
  await expect(page.locator('[data-browser-target="durable:2"]')).toBeVisible();
});

const canvas = (page: Page) => page.locator('[data-browser-canvas]');
const take = (page: Page) => page.locator('[data-browser-take-control]');
const card = (page: Page) => page.locator('[data-browser-control-request]');
const offer = (page: Page) => page.locator('[data-browser-control-offer]');
const sent = (runtime: { streamClientMessages: unknown[] }, type: string) =>
  runtime.streamClientMessages.filter((message) => (message as { type?: string }).type === type);
/** Marks this load of Isagi, to tell later whether a key reloaded it. */
const markLoad = (page: Page) =>
  page.evaluate(() => void ((window as unknown as { kept: boolean }).kept = true));
const sameLoad = (page: Page) =>
  page.evaluate(() => (window as unknown as { kept?: boolean }).kept === true);
const frames = (page: Page) =>
  page.evaluate(async () => {
    for (let frame = 0; frame < 6; frame += 1) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
  });

test('an agent in control: the page and its tools are locked, the rest of the pane still works', async ({
  page,
}) => {
  await page.setViewportSize(WIDE);
  const runtime = await installFakeBrowserRuntime(page, {
    initialSurfaces: [
      browserSurface({
        control: HUMAN,
        live: {
          ...live,
          canGoBack: true,
          canGoForward: true,
          viewport: { ...PANE_VIEWPORT, presetId: 'mobile_standard', width: 390, height: 600 },
        },
      }),
    ],
  });
  await page.goto('./');
  await activated(page, () => canvas(page).click());
  await expect(pageInput(page)).toBeFocused();
  await expect(page.locator('[data-browser-release-control]')).toBeVisible();
  await markLoad(page);

  // An open prompt goes with the page, and so does a drag on the device's edge.
  runtime.pushControl({
    type: 'dialog',
    dialogId: 'd1',
    dialogType: 'confirm',
    message: 'Sure?',
    defaultPrompt: '',
  });
  await expect(page.getByText('Sure?')).toBeVisible();
  runtime.setControl(DRIVING);
  await expect(page.locator('[data-browser-control-status="agent"]')).toHaveText(
    /Agent in control/u,
  );
  await expect(page.getByText('Sure?')).toBeHidden();
  await expect(page.locator('[data-browser-device-edge]')).toHaveCount(0);
  await expect(page.locator('[data-browser-edge-glow="working"]')).toBeVisible();

  for (const name of ['Back', 'Forward', 'Reload', 'Device size', 'Device preset', 'Rotate']) {
    await expect(tool(page, name)).toBeDisabled();
  }
  await expect(page.getByRole('textbox', { name: 'Width' })).toBeDisabled();
  for (const name of ['Copy URL', 'DevTools', 'Split pane right']) {
    await expect(tool(page, name)).toBeEnabled();
  }
  await tool(page, 'Show at 100%').click();
  await expect(tool(page, 'Shrink to fit')).toBeVisible();

  // The keyboard stays in the pane, which goes on claiming Reload so that it cannot reload Isagi.
  await activated(page, () => canvas(page).click({ position: { x: 60, y: 60 } }));
  await expect(pane(page)).toBeFocused();
  const before = runtime.streamClientMessages.length;
  for (const chord of ['r', 'Shift+r', '[', ']']) await page.keyboard.press(`${MOD}+${chord}`);
  await page.keyboard.press('q');
  await page.mouse.wheel(0, 200);
  await frames(page);
  expect(await sameLoad(page)).toBe(true);
  expect(runtime.pageCalls).toEqual([]);
  expect(
    runtime.streamClientMessages
      .slice(before)
      .filter((m) =>
        ['mouse', 'wheel', 'key', 'insertText'].includes((m as { type: string }).type),
      ),
  ).toEqual([]);

  // The address can be read and selected, not changed.
  await page.keyboard.press(`${MOD}+l`);
  await expect(address(page)).toBeFocused();
  await expect(address(page)).toHaveAttribute('readonly', '');
  await page.keyboard.type('nope');
  await page.keyboard.press('Enter');
  await expect(address(page)).toHaveValue('http://localhost:3000/');
  expect(runtime.navigateCalls).toEqual([]);
  await page.keyboard.press('Escape');
  await expect(pane(page)).toBeFocused();

  // Taking control gives the page back, keyboard included. The agent has answered the prompt by now.
  runtime.pushControl({ type: 'dialogClosed', dialogId: 'd1' });
  await take(page).click();
  await expect(page.locator('[data-browser-release-control]')).toBeVisible();
  await expect(pageInput(page)).toBeFocused();
  await expect(tool(page, 'Reload')).toBeEnabled();
  await page.locator('[data-browser-release-control]').click();
  await expect(page.locator('[data-browser-release-control]')).toHaveCount(0);
  expect(runtime.controlCalls).toEqual(['take', 'release']);
});

test('while an agent drives, the page’s prompts are its own and finished downloads stay the user’s', async ({
  page,
}) => {
  await page.setViewportSize(WIDE);
  const runtime = await installFakeBrowserRuntime(page, {
    initialSurfaces: [browserSurface({ control: HUMAN, live })],
  });
  const downloadId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  await page.route(new RegExp(`/downloads/${downloadId}`), (route) =>
    route.fulfill({
      headers: { 'content-disposition': 'attachment; filename="report.csv"' },
      contentType: 'text/csv',
      body: 'a,b',
    }),
  );
  await page.goto('./');
  await expect(tool(page, 'DevTools')).toBeEnabled();

  const openSelect = (selectId: string) =>
    runtime.pushControl({
      type: 'selectMenu',
      selectId,
      x: 40,
      y: 50,
      width: 180,
      height: 32,
      selectedIndex: 0,
      options: [{ label: 'Alpha', disabled: false }],
    });
  const openChooser = (chooserId: string) =>
    runtime.pushControl({ type: 'fileChooser', chooserId, multiple: false, accept: [] });
  const menu = page.locator('[data-browser-select-menu]');
  const chooser = page.locator('[data-browser-file-chooser]');
  const download = page.locator(`[data-browser-download="${downloadId}"]`);

  openSelect('before');
  openChooser('before');
  runtime.pushControl({
    type: 'download',
    downloadId,
    fileName: 'report.csv',
    state: 'completed',
    receivedBytes: 3,
    totalBytes: 3,
  });
  await expect(menu).toBeVisible();
  await expect(chooser).toBeVisible();
  await expect(download).toBeVisible();

  // Prompts already open go when the agent takes over, and ones it opens itself never show.
  runtime.setControl(DRIVING);
  await expect(menu).toHaveCount(0);
  await expect(chooser).toHaveCount(0);
  openSelect('during');
  openChooser('during');
  await frames(page);
  await expect(menu).toHaveCount(0);
  await expect(chooser).toHaveCount(0);
  // Hiding a prompt must not answer it: the agent may still want to.
  expect(sent(runtime, 'selectReply')).toEqual([]);
  expect(sent(runtime, 'fileChooserCancel')).toEqual([]);

  const saved = page.waitForEvent('download');
  await download.locator('[data-browser-download-save]').click();
  expect((await saved).suggestedFilename()).toBe('report.csv');
  await expect(take(page)).toBeVisible();
  await download.locator('[data-browser-download-dismiss]').click();
  await expect(download).toHaveCount(0);
  await expect(offer(page)).toHaveCount(0);

  // A prompt nobody answered is the user's again along with the page.
  await take(page).click();
  await expect(page.locator('[data-browser-select-menu="during"]')).toBeVisible();
  await expect(page.locator('[data-browser-file-chooser="during"]')).toBeVisible();
});

test('an address being typed is dropped when an agent takes over', async ({ page }) => {
  const runtime = await installFakeBrowserRuntime(page, {
    initialSurfaces: [browserSurface({ control: HUMAN, live })],
  });
  await page.goto('./');
  await activated(page, () => address(page).click());
  await address(page).fill('example.com/half');
  runtime.setControl(DRIVING);
  await expect(address(page)).toHaveValue('http://localhost:3000/');
  await expect(address(page)).toBeFocused();
  runtime.setControl(HUMAN);
  await expect(address(page)).not.toHaveAttribute('readonly', '');
  await address(page).fill('example.com');
  await address(page).press('Enter');
  await expect.poll(() => runtime.navigateCalls.length).toBe(1);
});

test('a drag on the device’s edge is dropped when an agent takes over', async ({ page }) => {
  const runtime = await installFakeBrowserRuntime(page, {
    initialSurfaces: [
      browserSurface({
        control: HUMAN,
        live: {
          ...live,
          viewport: { ...PANE_VIEWPORT, presetId: 'mobile_standard', width: 390, height: 600 },
        },
      }),
    ],
  });
  await page.goto('./');
  const box = (await page.locator('[data-browser-device-edge="width"]').boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + 40, box.y + box.height / 2, { steps: 3 });
  await expect(page.locator('[data-browser-device-draft]')).toBeVisible();
  runtime.setControl(DRIVING);
  await expect(page.locator('[data-browser-device-draft]')).toHaveCount(0);
  await page.mouse.up();
  await frames(page);
  expect(runtime.presetCalls).toEqual([]);
});

test('pressing a page an agent drives offers control there, and only a press does', async ({
  page,
}) => {
  const runtime = await installFakeBrowserRuntime(page, {
    initialSurfaces: [browserSurface({ control: STARTING, live })],
  });
  await page.goto('./');
  await expect(page.locator('[data-browser-starting-for-agent]')).toBeVisible();
  await expect(take(page)).toBeDisabled();
  await page.locator('[data-browser-starting-for-agent]').click();
  await expect(offer(page)).toHaveCount(0);

  runtime.setControl(DRIVING);
  await expect(page.locator('[data-browser-starting-for-agent]')).toHaveCount(0);
  await expect(take(page)).toBeEnabled();
  await canvas(page).hover();
  await page.mouse.wheel(0, 100);
  await page.keyboard.press('a');
  await expect(offer(page)).toHaveCount(0);

  // A press near the corner: the card stays inside the page area.
  const area = (await canvas(page).boundingBox())!;
  await page.mouse.click(area.x + area.width - 16, area.y + area.height - 16);
  await expect(offer(page)).toBeVisible();
  const box = (await offer(page).boundingBox())!;
  expect(box.x + box.width).toBeLessThanOrEqual(area.x + area.width);
  expect(box.y + box.height).toBeLessThanOrEqual(area.y + area.height);
  await expect(offer(page)).toHaveCount(0, { timeout: 6_000 });

  await canvas(page).click();
  await offer(page).getByRole('button', { name: 'Take control' }).click();
  await expect(offer(page)).toHaveCount(0);
  expect(runtime.controlCalls).toEqual(['take']);
});

test('a control request floats over the page, waits for an answer, and leaves the keyboard alone', async ({
  page,
}) => {
  const runtime = await installFakeBrowserRuntime(page, {
    initialSurfaces: [browserSurface({ control: HUMAN, live })],
  });
  await page.goto('./');
  await activated(page, () => canvas(page).click());
  await markLoad(page);
  const size = await canvas(page).boundingBox();
  const mouse = sent(runtime, 'mouse').length;

  runtime.setControl(requested('r1'));
  await expect(card(page)).toBeVisible();
  await expect(page.locator('[data-browser-edge-glow="waiting"]')).toBeVisible();
  await expect(pageInput(page)).toBeFocused();
  expect(await canvas(page).boundingBox()).toEqual(size);

  // Above a prompt the page has open, too.
  runtime.pushControl({
    type: 'dialog',
    dialogId: 'd1',
    dialogType: 'alert',
    message: 'Hello',
    defaultPrompt: '',
  });
  await expect(page.getByText('Hello')).toBeVisible();

  // An answer that failed can be given again.
  runtime.failNextAnswer();
  await card(page).getByRole('button', { name: 'Keep control' }).click();
  await expect(page.locator('[data-browser-navigation-error]')).toContainText('still starting');
  await expect(card(page).getByRole('button', { name: 'Keep control' })).toBeEnabled();
  runtime.pushControl({ type: 'dialogClosed', dialogId: 'd1' });
  await card(page).getByRole('button', { name: 'Keep control' }).click();
  await expect(card(page)).toHaveCount(0);
  await expect(pageInput(page)).toBeFocused();

  runtime.setControl(requested('r2'));
  await card(page).getByRole('button', { name: 'Allow' }).click();
  await expect(page.locator('[data-browser-control-status="agent"]')).toBeVisible();
  await expect(card(page)).toHaveCount(0);
  await expect(pane(page)).toBeFocused();
  await page.keyboard.press(`${MOD}+r`);
  await frames(page);
  expect(await sameLoad(page)).toBe(true);
  expect(runtime.controlCalls).toEqual([
    { requestId: 'r1', decision: 'deny' },
    { requestId: 'r1', decision: 'deny' },
    { requestId: 'r2', decision: 'allow' },
  ]);
  expect(sent(runtime, 'mouse')).toHaveLength(mouse);
});

test('both answers are off while one is on its way', async ({ page }) => {
  const runtime = await installFakeBrowserRuntime(page, {
    initialSurfaces: [browserSurface({ control: requested('r1'), live })],
  });
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(/\/control\/requests\/r1\/respond$/, async (route) => {
    await held;
    await route.fallback();
  });
  await page.goto('./');
  await card(page).getByRole('button', { name: 'Allow' }).click();
  await expect(card(page).getByRole('button', { name: 'Allow' })).toBeDisabled();
  await expect(card(page).getByRole('button', { name: 'Keep control' })).toBeDisabled();
  release();
  await expect(card(page)).toHaveCount(0);
  expect(runtime.controlCalls).toHaveLength(1);
});

test('a narrow pane keeps who is in control and Take control, and moves Release control to More', async ({
  page,
}) => {
  await page.setViewportSize(NARROW);
  const runtime = await installFakeBrowserRuntime(page, {
    initialSurfaces: [browserSurface({ control: DRIVING, live })],
  });
  await page.goto('./');
  await expect(page.locator('[data-browser-control-status="agent"]')).toHaveText(/Agent$/u);
  await expect(take(page)).toBeVisible();
  for (const name of ['Back', 'Reload']) await expect(tool(page, name)).toBeHidden();
  runtime.setControl(HUMAN);
  await expect(page.locator('[data-browser-release-control]')).toBeHidden();
  await tool(page, 'More').click();
  await page.getByRole('menuitem', { name: 'Release control' }).click();
  await expect.poll(() => runtime.controlCalls).toEqual(['release']);
});

test('the agent’s cursor follows the page’s own coordinates, and the page keeps its shape', async ({
  page,
}) => {
  await page.setViewportSize(WIDE);
  const tall = { ...PANE_VIEWPORT, width: 1280, height: 2400 };
  const runtime = await installFakeBrowserRuntime(page, {
    initialSurfaces: [browserSurface({ control: DRIVING, live: { ...live, viewport: tall } })],
  });
  await page.goto('./');
  await expect(tool(page, 'DevTools')).toBeEnabled();
  const jpeg = await page.evaluate(() => {
    const drawn = document.createElement('canvas');
    drawn.width = 128;
    drawn.height = 240;
    drawn.getContext('2d')!.fillRect(0, 0, 128, 240);
    return drawn.toDataURL('image/jpeg').split(',')[1]!;
  });
  // Several, because a size read from a closed frame only sometimes loses the race.
  for (let frame = 0; frame < 4; frame += 1) {
    for (const socket of runtime.streamSockets) socket.send(Buffer.from(jpeg, 'base64'));
    await frames(page);
  }
  const box = (await canvas(page).boundingBox())!;
  expect(box.width / box.height).toBeCloseTo(128 / 240, 1);

  const cursor = (over: Record<string, unknown>) =>
    runtime.pushControl({
      type: 'agentCursor',
      visible: true,
      x: 640,
      y: 600,
      action: 'move',
      button: null,
      clickSeq: 0,
      ...over,
    });
  const overlay = page.locator('[data-browser-agent-cursor]');
  const tip = page.locator('[data-browser-agent-cursor-tip]');
  const at = async () => {
    const spot = (await tip.boundingBox())!;
    return { x: (spot.x - box.x) / box.width, y: (spot.y - box.y) / box.height };
  };
  cursor({});
  await expect(overlay).toBeVisible();
  await expect.poll(async () => (await at()).x).toBeCloseTo(0.5, 1);
  await expect.poll(async () => (await at()).y).toBeCloseTo(0.25, 1);

  cursor({ x: 1152, y: 1800, action: 'down', button: 'left', clickSeq: 1 });
  await expect(page.locator('[data-browser-agent-click="left"]')).toHaveCount(1);
  await expect.poll(async () => (await at()).x).toBeCloseTo(0.9, 1);
  await expect.poll(async () => (await at()).y).toBeCloseTo(0.75, 1);
  cursor({ x: 1152, y: 1800, action: 'down', button: 'right', clickSeq: 2 });
  await expect(page.locator('[data-browser-agent-click="right"]')).toHaveCount(2);

  cursor({ visible: false });
  await expect(overlay).toHaveCount(0);
  cursor({ clickSeq: 2 });
  await expect(overlay).toHaveCount(1);
  runtime.setControl(HUMAN);
  await expect(overlay).toHaveCount(0);
  runtime.setControl(DRIVING);
  await expect(take(page)).toBeVisible();
  await expect(overlay).toHaveCount(0);
});

test('reduced motion: the agent’s cursor jumps, and presses draw no rings', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const runtime = await installFakeBrowserRuntime(page, {
    initialSurfaces: [browserSurface({ control: DRIVING, live })],
  });
  await page.goto('./');
  await expect(tool(page, 'DevTools')).toBeAttached();
  await expect(take(page)).toBeEnabled();
  await frames(page);
  runtime.pushControl({
    type: 'agentCursor',
    visible: true,
    x: 500,
    y: 350,
    action: 'down',
    button: 'left',
    clickSeq: 1,
  });
  await expect(page.locator('[data-browser-agent-cursor]')).toBeVisible();
  await expect(page.locator('[data-browser-agent-click]')).toHaveCount(0);
});

test('leaving the browser’s surface lets go of control; zen mode does not', async ({ page }) => {
  const runtime = await installFakeBrowserRuntime(page, {
    initialSurfaces: [
      browserSurface({ control: HUMAN, live }),
      {
        ...browserSurface({
          id: 602,
          surfaceId: 502,
          browserSessionId: 2,
          targetId: 'durable:2',
          title: 'Second',
          live,
        }),
        id: 502,
        title: 'Second',
        activePaneId: 602,
      },
    ],
  });
  await page.goto('./');
  await expect.poll(() => runtime.streamSockets.length).toBeGreaterThan(0);
  await expect(page.locator('[data-browser-release-control]')).toBeAttached();
  await frames(page);

  // Nothing has been activated here yet: the surface is only the one the runtime restored.
  for (let toggle = 0; toggle < 2; toggle += 1) {
    const sockets = runtime.streamSockets.length;
    // The page takes this key while it has the keyboard.
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.press(`${MOD}+.`);
    await expect.poll(() => runtime.streamSockets.length).toBeGreaterThan(sockets);
    await frames(page);
    // The page is sized to where the pane settles, not to the scale it animates in from.
    await expect
      .poll(() =>
        page.evaluate(() => {
          const stage = document.querySelector('[data-browser-view]')!.getBoundingClientRect();
          const box = document.querySelector('[data-browser-canvas]')!.getBoundingClientRect();
          const width = Math.abs(stage.width - box.width);
          const height = Math.abs(stage.height - box.height);
          return (
            Math.min(width, height) < 2 &&
            box.width < stage.width + 2 &&
            box.height < stage.height + 2
          );
        }),
      )
      .toBe(true);
  }
  expect(sent(runtime, 'leave')).toEqual([]);

  await page.getByText('Second', { exact: true }).first().click();
  await expect(pane(page)).toHaveAttribute('data-browser-target', 'durable:2');
  await expect.poll(() => sent(runtime, 'leave').length).toBe(1);
});

test('a start that fails hands the pane back, and a later agent’s browser is picked up once', async ({
  page,
}) => {
  const runtime = await installFakeBrowserRuntime(page, {
    initialSurfaces: [browserSurface({ control: STARTING, live })],
  });
  await page.goto('./');
  await expect(take(page)).toBeDisabled();
  const fail = () => {
    runtime.pushControl({
      type: 'error',
      code: 'browser_launch_failed',
      reason: 'launch_failed',
      missingLibraries: [],
      diagnostic: 'no luck',
    });
  };
  // The stream's last word is `starting`; only the session hears that nobody is in control any more.
  fail();
  runtime.setControl(NOBODY, { stream: false });
  await expect(take(page)).toHaveCount(0);
  await expect(page.locator('[data-browser-failure]')).toBeVisible();

  const sockets = runtime.streamSockets.length;
  runtime.setControl(STARTING, { stream: false });
  await expect(take(page)).toBeDisabled();
  expect(runtime.streamSockets).toHaveLength(sockets);
  runtime.setControl(DRIVING, { stream: false });
  await expect.poll(() => runtime.streamSockets.length).toBe(sockets + 1);
  await expect(page.locator('[data-browser-failure]')).toBeHidden();

  // Failing again does not loop, and Retry only looks again: restarting is the agent's to do.
  fail();
  runtime.setControl({ ...DRIVING, leaseExpiresAt: '2099-01-02T00:00:00.000Z' }, { stream: false });
  await expect(page.locator('[data-browser-failure]')).toBeVisible();
  await page.waitForTimeout(500);
  expect(runtime.streamSockets).toHaveLength(sockets + 1);
  await page.locator('[data-browser-failure]').getByRole('button', { name: 'Retry' }).click();
  await expect.poll(() => runtime.streamSockets.length).toBe(sockets + 2);
  expect(runtime.restartCalls).toEqual([]);
});

test('phase 5 qualitative prompt screenshots (opt-in via ISAGI_CAPTURE_PHASE5_SHOTS)', async ({
  page,
}) => {
  const outDir = process.env.ISAGI_CAPTURE_PHASE5_SHOTS;
  test.skip(!outDir, 'Only runs when capturing Phase 5 qualitative screenshots');

  const runtime = await installFakeBrowserRuntime(page, {
    initialSurfaces: [browserSurface({ live })],
  });
  await page.goto('./');
  await expect(tool(page, 'DevTools')).toBeEnabled();

  const sizes = [
    { name: 'normal', viewport: { width: 1280, height: 800 }, device: false },
    { name: 'narrow', viewport: { width: 680, height: 720 }, device: false },
    { name: 'shrunk-device', viewport: { width: 720, height: 640 }, device: true },
  ] as const;

  for (const theme of ['dark', 'light'] as const) {
    await page.evaluate((next) => (document.documentElement.dataset.theme = next), theme);
    for (const sz of sizes) {
      await page.setViewportSize(sz.viewport);
      if (sz.device) {
        runtime.pushState({
          viewport: {
            width: 390,
            height: 844,
            deviceScaleFactor: 2,
            presetId: 'mobile_standard',
            orientation: 'portrait',
            mobile: true,
          },
        });
      } else {
        runtime.pushState({ viewport: PANE_VIEWPORT });
      }
      await page.waitForTimeout(100);

      // 1. Select menu
      runtime.pushControl({
        type: 'selectMenu',
        selectId: `sel-${theme}-${sz.name}`,
        x: 32,
        y: 60,
        width: 180,
        height: 32,
        selectedIndex: 1,
        options: [
          { label: 'Production (us-east)', disabled: false },
          { label: 'Staging (eu-west)', disabled: false },
          { label: 'Archive (read-only)', disabled: true },
        ],
      });
      await expect(page.locator('[data-browser-select-menu]')).toBeVisible();
      await pane(page).screenshot({ path: `${outDir}/select-${theme}-${sz.name}.png` });
      runtime.pushControl({ type: 'selectMenuClosed', selectId: `sel-${theme}-${sz.name}` });

      // 2. Dialog (prompt)
      runtime.pushControl({
        type: 'dialog',
        dialogId: `dlg-${theme}-${sz.name}`,
        dialogType: 'prompt',
        message: 'Name this deployment snapshot before continuing.',
        defaultPrompt: 'release-2026-12',
      });
      await expect(page.locator('[data-browser-dialog="prompt"]')).toBeVisible();
      await pane(page).screenshot({ path: `${outDir}/dialog-${theme}-${sz.name}.png` });
      runtime.pushControl({ type: 'dialogClosed', dialogId: `dlg-${theme}-${sz.name}` });

      // 3. File chooser + download bar together
      runtime.pushControl({
        type: 'fileChooser',
        chooserId: `fc-${theme}-${sz.name}`,
        multiple: true,
        accept: ['.csv', '.json'],
      });
      runtime.pushControl({
        type: 'download',
        downloadId: `dl-${theme}-${sz.name}`,
        fileName: 'monthly-export-2026-12.csv',
        state: 'completed',
        receivedBytes: 42_000,
        totalBytes: 42_000,
      });
      await expect(page.locator('[data-browser-file-chooser]')).toBeVisible();
      await expect(page.locator('[data-browser-download-save]')).toBeVisible();
      await pane(page).screenshot({ path: `${outDir}/transfers-${theme}-${sz.name}.png` });
      runtime.pushControl({ type: 'fileChooserClosed', chooserId: `fc-${theme}-${sz.name}` });
      runtime.pushControl({
        type: 'download',
        downloadId: `dl-${theme}-${sz.name}`,
        fileName: 'monthly-export-2026-12.csv',
        state: 'expired',
        receivedBytes: 0,
        totalBytes: 0,
      });
    }
  }
});
