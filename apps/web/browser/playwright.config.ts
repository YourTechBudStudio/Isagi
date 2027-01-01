import { defineConfig } from '@playwright/test';

const fixturePort = Number(process.env.ISAGI_BROWSER_FIXTURE_PORT ?? 41_731);
if (!Number.isSafeInteger(fixturePort) || fixturePort < 1 || fixturePort > 65_535) {
  throw new RangeError('ISAGI_BROWSER_FIXTURE_PORT must be an integer from 1 to 65535');
}

/**
 * Run against a server somebody else started, at the same base URL.
 *
 * The default remains a self-starting `webServer`, which is what ordinary
 * repository usage wants. This escape hatch exists for environments where the
 * agent running the tests may not start a long-lived process: a human starts
 * `node browser/fixture-server.mjs 41731` from `apps/web`, and the run attaches
 * to it. Nothing else changes — same port, same base URLs, same projects — so a
 * spec cannot behave differently depending on who started the server.
 */
const externalServer = process.env.ISAGI_BROWSER_EXTERNAL_SERVER === '1';

export default defineConfig({
  testDir: './specs',
  outputDir: '../test-results',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list'], ['html', { outputFolder: '../playwright-report', open: 'never' }]],
  use: {
    baseURL: `http://127.0.0.1:${fixturePort}`,
    browserName: 'chromium',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  ...(externalServer
    ? {}
    : {
        webServer: {
          command: `node fixture-server.mjs ${fixturePort}`,
          url: `http://127.0.0.1:${fixturePort}`,
          reuseExistingServer: false,
          timeout: 30_000,
        },
      }),
  // The fixture bundle is multi-entry, so each project points at the page its
  // specs belong to. Without the `testMatch` filters every spec would run under
  // every project — the terminal specs twice over on the update page, and back.
  projects: [
    {
      name: 'dom-fallback',
      testMatch: /(terminal-.*|production-bundle)\.spec\.ts/,
      use: { baseURL: `http://127.0.0.1:${fixturePort}/?renderer=dom` },
    },
    {
      name: 'webgl-attempt',
      testMatch: /terminal-.*\.spec\.ts/,
      use: { baseURL: `http://127.0.0.1:${fixturePort}/?renderer=webgl` },
    },
    {
      name: 'update-surface',
      testMatch: /update-surface\.spec\.ts/,
      use: { baseURL: `http://127.0.0.1:${fixturePort}/update/` },
    },
    {
      name: 'editor-pane',
      testMatch: /editor-pane\.spec\.ts/,
      use: { baseURL: `http://127.0.0.1:${fixturePort}/test-support/editor/` },
    },
    {
      name: 'fluidcast-pane',
      testMatch: /fluidcast-pane\.spec\.ts/,
      use: {
        baseURL: `http://127.0.0.1:${fixturePort}/test-support/fluidcast/`,
        viewport: { width: 1440, height: 900 },
      },
    },
    {
      name: 'gui-chat',
      testMatch: /gui-chat\.spec\.ts/,
      use: {
        baseURL: `http://127.0.0.1:${fixturePort}/test-support/gui-chat/`,
        viewport: { width: 1280, height: 860 },
      },
    },
    {
      name: 'rail-reorder',
      testMatch: /rail-reorder\.spec\.ts/,
      use: { baseURL: `http://127.0.0.1:${fixturePort}/rail-reorder/` },
    },
    // Shares the rail page: the worktree menu is chrome on the same production
    // rail, and its own project keeps each spec file matched by exactly one.
    {
      name: 'rail-worktree-actions',
      testMatch: /rail-worktree-actions\.spec\.ts/,
      use: { baseURL: `http://127.0.0.1:${fixturePort}/rail-reorder/` },
    },
    // Both palette spec files share this page and this project. The alternation is
    // anchored so each file is matched exactly once and `command-endpoints.spec.ts`
    // — which needs a clipboard permission the rest should not have — keeps its own.
    {
      name: 'folder-project',
      testMatch: /folder-project\.spec\.ts/,
      use: { baseURL: `http://127.0.0.1:${fixturePort}/folder-project/` },
    },
    {
      name: 'workflow-bar',
      testMatch: /workflow-bar\.spec\.ts/,
      use: { baseURL: `http://127.0.0.1:${fixturePort}/workflow-bar/` },
    },
    {
      name: 'workflow-inspector',
      testMatch: /workflow-inspector\.spec\.ts/,
      use: { baseURL: `http://127.0.0.1:${fixturePort}/workflow-inspector/` },
    },
    // Shares the inspector page: the dock's Checkpoint column, its files tab and the Checkpoints tab.
    // Its own project so each spec file is matched by exactly one.
    {
      name: 'workflow-checkpoints',
      testMatch: /workflow-checkpoints\.spec\.ts/,
      use: { baseURL: `http://127.0.0.1:${fixturePort}/workflow-inspector/` },
    },
    // Serves its own document with its own headers through `page.route`, so it belongs to no
    // fixture page. It only needs a Chromium that enforces a content security policy.
    {
      name: 'sandboxed-html-preview',
      testMatch: /sandboxed-html-preview\.spec\.ts/,
    },
    // Like the preview above: its own documents and headers through `page.route`, no fixture page.
    {
      name: 'editor-frame-blob-navigation',
      testMatch: /editor-frame-blob-navigation\.spec\.ts/,
    },
    // The production startup gate and sign-in flow. The spec fakes the runtime with request and
    // socket routing outside the page, so its state survives the reload a sign-in performs.
    {
      name: 'startup-sign-in',
      testMatch: /startup-sign-in\.spec\.ts/,
      use: { baseURL: `http://127.0.0.1:${fixturePort}/test-support/startup/` },
    },
    // First-run onboarding on the same production startup page, its runtime faked the same way.
    {
      name: 'startup-onboarding',
      testMatch: /startup-onboarding\.spec\.ts/,
      use: { baseURL: `http://127.0.0.1:${fixturePort}/test-support/startup/` },
    },
    // Production App with a faked runtime + browser stream WebSocket for live browser pane specs.
    {
      name: 'browser-pane',
      testMatch: /browser-pane\.spec\.ts/,
      use: {
        baseURL: `http://127.0.0.1:${fixturePort}/test-support/startup/`,
        viewport: { width: 1280, height: 860 },
      },
    },
    {
      name: 'command-palette',
      testMatch: /command-palette(-path)?\.spec\.ts/,
      use: { baseURL: `http://127.0.0.1:${fixturePort}/command-palette/` },
    },
    // Shares the command-palette page, because the endpoint surfaces are the
    // strip and the drawer that page already mounts. Its own project so the
    // clipboard permission it needs is not granted to every other spec.
    {
      name: 'command-endpoints',
      testMatch: /command-endpoints\.spec\.ts/,
      use: {
        baseURL: `http://127.0.0.1:${fixturePort}/command-palette/`,
        permissions: ['clipboard-read', 'clipboard-write'],
      },
    },
    {
      name: 'phone-containers',
      testMatch: /phone-containers\.spec\.ts/,
      use: {
        baseURL: `http://127.0.0.1:${fixturePort}/phone-containers/`,
        viewport: { width: 390, height: 844 },
        hasTouch: true,
      },
    },
    // The production App as a phone meets it: a touch screen whose short side selects the phone
    // shell. Its runtime is faked from outside, like the other startup specs.
    {
      name: 'phone-shell',
      testMatch: /phone-(shell|terminal|browser)\.spec\.ts/,
      use: {
        baseURL: `http://127.0.0.1:${fixturePort}/test-support/startup/`,
        viewport: { width: 390, height: 844 },
        contextOptions: { screen: { width: 390, height: 844 } },
        isMobile: true,
        hasTouch: true,
      },
    },
  ],
});
