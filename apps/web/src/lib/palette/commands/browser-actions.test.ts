import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { Effect } from 'effect';

import type { OpenBrowserInput, SurfaceDetail, WorkspaceSnapshot } from '@isagi/shared/contracts';

import { pendingAddressFocusPaneIdAtom } from '../../browser/queries.js';
import { runApp } from '../../state/runtime.js';
import { makeFakeRuntimeApi, makeTestRegistry } from '../../state/testing.js';
import type { Project } from '../../workspace/types.js';
import { assembleEntries } from '../entries.js';
import type { PaletteContext } from '../types.js';
import { startBrowserSessionCommand } from './browser-actions.js';
import { splitPaneDownCommand, splitPaneRightCommand } from './surface-actions.js';

function baseWorkspace(): WorkspaceSnapshot {
  return {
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
            surfaces: [
              {
                id: 501,
                title: 'Browser',
                activePaneId: 601,
                panes: [
                  {
                    id: 601,
                    kind: 'browser_session',
                    browserSessionId: 1,
                    originArtifactKey: null,
                    lastUrl: null,
                  },
                ],
              },
            ],
            activeSurfaceId: 501,
          },
        ],
      },
    ],
  };
}

function uiProjects(): readonly Project[] {
  return [
    {
      id: 1,
      name: 'isagi',
      glyph: 'IS',
      accent: 'blue',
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
          attention: 'idle',
          parked: false,
          surfaces: [
            {
              id: 501,
              title: 'Browser',
              activePaneId: 601,
              panes: [
                {
                  id: 601,
                  kind: 'browser_session',
                  browserSessionId: 1,
                  originArtifactKey: null,
                  lastUrl: null,
                },
              ],
              attention: 'idle',
            },
          ],
          activeSurfaceId: 501,
        },
      ],
    },
  ];
}

function browserSurfaceDetail(): SurfaceDetail {
  return {
    id: 501,
    worktreeId: 10,
    title: 'Browser',
    activePaneId: 601,
    layout: { kind: 'leaf', nodeId: 'leaf-601', paneId: 601, collapsed: false },
    panes: [
      {
        id: 601,
        surfaceId: 501,
        sortOrder: 0,
        title: 'Browser',
        session: {
          kind: 'browser_session',
          browserSession: {
            paneId: 601,
            id: 1,
            worktreeId: 10,
            targetId: 'durable:1',
            lastUrl: null,
            title: null,
            profileId: 'default',
            originArtifactKey: null,
            status: 'idle',
            canGoBack: false,
            canGoForward: false,
            isLoading: false,
            devToolsTargetId: null,
            debuggerPaused: false,
            viewport: {
              width: 1280,
              height: 800,
              deviceScaleFactor: 2,
              presetId: 'responsive',
              orientation: 'portrait',
              mobile: false,
            },
            navigationError: null,
            failureReason: null,
            failureDiagnostic: null,
            missingLibraries: [],
            control: {
              mode: 'unclaimed',
              idleExpiresAt: null,
              leaseExpiresAt: null,
              pendingRequest: null,
            },
          },
        },
      },
    ],
  };
}

function makePaletteCtx(
  t: TestContext,
  openCalls: OpenBrowserInput[],
  detail: SurfaceDetail = browserSurfaceDetail(),
): { readonly ctx: PaletteContext; readonly registry: ReturnType<typeof makeTestRegistry> } {
  const snapshot = baseWorkspace();
  const api = makeFakeRuntimeApi({
    fetchWorkspace: () => Effect.succeed(snapshot),
    getSurfaceDetail: () => Effect.succeed(detail),
    setWorktreeEnvironmentFocus: () =>
      Effect.succeed({ worktreeId: 10, activeSurfaceId: 501, activePaneId: 602 }),
    openBrowser: (input) =>
      Effect.sync(() => {
        openCalls.push(input);
        return {
          worktreeId: input.worktreeId,
          surfaceId: input.placement.kind === 'empty_surface' ? input.placement.surfaceId : 501,
          paneId: 602,
          browserSessionId: 2,
          targetId: 'durable:2' as const,
        };
      }),
  });
  const registry = makeTestRegistry({ api });
  t.after(() => registry.dispose());
  const projects = uiProjects();
  const project = projects[0]!;
  const worktree = project.status === 'present' ? project.worktrees[0]! : null;
  const ctx: PaletteContext = {
    projects,
    registry,
    app: (effect) => runApp(registry, effect),
    launchableHarnesses: [],
    editorAvailable: true,
    focusedBrowserPane: null,
    activeProject: project,
    activeWorktree: worktree,
    activeSurface: worktree?.surfaces[0] ?? null,
    activePaneId: 601,
  };
  return { ctx, registry };
}

test('start-browser-session appears in palette entries and opens a new_surface with pending address focus', async (t) => {
  const openCalls: OpenBrowserInput[] = [];
  const { ctx, registry } = makePaletteCtx(t, openCalls);

  const entries = assembleEntries(ctx);
  const entry = entries.find((e) => e.id === 'start-browser-session');
  assert.ok(entry, 'start-browser-session should appear in palette entries');

  await startBrowserSessionCommand.run({ worktreeId: '10' }, ctx);
  assert.deepEqual(openCalls, [
    { worktreeId: 10, placement: { kind: 'new_surface' }, initialUrl: null },
  ]);
  assert.equal(registry.get(pendingAddressFocusPaneIdAtom), 602);
});

test('start-browser-session from EmptySurface fills that surface using empty_surface placement', async (t) => {
  const openCalls: OpenBrowserInput[] = [];
  const { ctx, registry } = makePaletteCtx(t, openCalls);

  await startBrowserSessionCommand.run({ worktreeId: '10', intoSurfaceId: '777' }, ctx);
  assert.deepEqual(openCalls, [
    { worktreeId: 10, placement: { kind: 'empty_surface', surfaceId: 777 }, initialUrl: null },
  ]);
  assert.equal(registry.get(pendingAddressFocusPaneIdAtom), 602);
});

test('split-pane-right and split-pane-down on a browser pane open a blank browser beside it with address focus', async (t) => {
  const openCalls: OpenBrowserInput[] = [];
  const { ctx, registry } = makePaletteCtx(t, openCalls);

  const rightPre = await splitPaneRightCommand.preflight?.(ctx, {});
  assert.deepEqual(rightPre, {
    mode: 'run',
    values: {
      worktreeId: '10',
      surfaceId: '501',
      paneId: '601',
      sourceKind: 'browser_session',
    },
  });
  await splitPaneRightCommand.run(
    rightPre && rightPre.mode === 'run' ? (rightPre.values ?? {}) : {},
    ctx,
  );
  assert.deepEqual(openCalls[0], {
    worktreeId: 10,
    placement: { kind: 'split', paneId: 601, direction: 'right' },
    initialUrl: null,
  });
  assert.equal(registry.get(pendingAddressFocusPaneIdAtom), 602);

  const downPre = await splitPaneDownCommand.preflight?.(ctx, {});
  assert.equal(downPre?.mode, 'run');
  await splitPaneDownCommand.run(
    downPre && downPre.mode === 'run' ? (downPre.values ?? {}) : {},
    ctx,
  );
  assert.deepEqual(openCalls[1], {
    worktreeId: 10,
    placement: { kind: 'split', paneId: 601, direction: 'down' },
    initialUrl: null,
  });
});

test('split-pane-right on an editor pane remains unavailable', async (t) => {
  const openCalls: OpenBrowserInput[] = [];
  const editorDetail: SurfaceDetail = {
    id: 501,
    worktreeId: 10,
    title: 'Editor',
    activePaneId: 601,
    layout: { kind: 'leaf', nodeId: 'leaf-601', paneId: 601, collapsed: false },
    panes: [
      {
        id: 601,
        surfaceId: 501,
        sortOrder: 0,
        title: 'Editor',
        session: {
          kind: 'editor_context',
          editorContext: {
            paneId: 601,
            id: 7,
            worktreeId: 10,
            activePtyProcessId: null,
            attempt: { state: 'none' },
            processStatus: null,
            processDiagnostic: null,
            processDiagnosticDetail: null,
            workbenchReadiness: null,
            readinessDetail: null,
            endpoint: null,
            hasDiagnostics: false,
            createdAt: '2026-08-31T09:00:00.000Z',
            updatedAt: '2026-08-31T09:00:00.000Z',
          },
        },
      },
    ],
  };
  const { ctx } = makePaletteCtx(t, openCalls, editorDetail);
  const pre = await splitPaneRightCommand.preflight?.(ctx, {});
  assert.deepEqual(pre, { mode: 'unavailable' });
});

test('the Browser group lists what the focused browser pane can do right now, and nothing without one', (t) => {
  const { ctx, registry } = makePaletteCtx(t, []);
  const listed = (focusedBrowserPane: PaletteContext['focusedBrowserPane']) =>
    assembleEntries({ ...ctx, focusedBrowserPane }).filter((entry) => entry.group === 'browser');
  assert.deepEqual(listed(null), []);

  const calls: string[] = [];
  const blank: NonNullable<PaletteContext['focusedBrowserPane']> = {
    surfaceId: 501,
    paneId: 601,
    browserSessionId: 1,
    targetId: 'durable:1',
    hasPage: false,
    canGoBack: false,
    canGoForward: false,
    canToggleDevTools: false,
    canFocusAddress: true,
    devToolsOpen: false,
    isEmulated: false,
    control: 'unclaimed',
    commands: {
      toggleDevTools: () => calls.push('devtools'),
      reload: (hard) => calls.push(hard ? 'hard reload' : 'reload'),
      back: () => calls.push('back'),
      forward: () => calls.push('forward'),
      copyUrl: () => calls.push('copy'),
      rotateViewport: () => calls.push('rotate'),
      resetViewport: () => calls.push('reset'),
      takeControl: () => calls.push('take'),
      releaseControl: () => calls.push('release'),
      containsActiveElement: () => false,
    },
  };
  assert.deepEqual(
    listed(blank).map((entry) => entry.id),
    ['browser-focus-address'],
  );

  const page = listed({
    ...blank,
    hasPage: true,
    canGoBack: true,
    canGoForward: true,
    canToggleDevTools: true,
    canFocusAddress: true,
    isEmulated: true,
  });
  const driven = { ...blank, hasPage: true, canToggleDevTools: true, isEmulated: true };
  const held = ['browser-toggle-devtools', 'browser-focus-address', 'browser-copy-url'];
  const ids = (control: typeof blank.control) =>
    listed({ ...driven, control }).map((entry) => entry.id);
  assert.deepEqual(ids('driving'), ['browser-take-control', ...held]);
  // The runtime refuses to hand over a browser that is still starting.
  assert.deepEqual(ids('starting'), held);
  assert.ok(ids('human').includes('browser-release-control'));
  assert.ok(!ids('human').includes('browser-take-control'));
  for (const entry of page) void entry.run();
  assert.deepEqual(calls, [
    'devtools',
    'reload',
    'hard reload',
    'back',
    'forward',
    'copy',
    'rotate',
    'reset',
  ]);
  assert.equal(registry.get(pendingAddressFocusPaneIdAtom), 601);

  calls.length = 0;
  void listed({ ...driven, control: 'driving' })[0]!.run();
  void listed({ ...driven, control: 'human' })[0]!.run();
  assert.deepEqual(calls, ['take', 'release']);
});
