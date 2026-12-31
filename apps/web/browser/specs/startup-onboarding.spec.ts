import { expect, test, type Locator, type Page, type Route } from '@playwright/test';

/**
 * The production startup gate through first-run onboarding (01 Experience → 02 Harnesses →
 * 03 Skills), against a runtime played from here with request routing, as in
 * `startup-sign-in.spec.ts`. The page is the production `App`. The fake answers the control-plane
 * reads, the inventory refresh, the one `PATCH /config` a Launch sends, and what an empty workspace
 * reads once the gate opens; any other request fails the test.
 *
 * Locators are production ones: roles, accessible names and copy the user reads. Geometry checks
 * read the stage's own elements, because "the header does not move" is the behaviour under test.
 */

type Availability =
  | 'available'
  | 'missing'
  | 'incompatible'
  | 'probe_failed'
  | 'unavailable'
  | 'pending';
type HarnessId = 'antigravity' | 'claude' | 'codex' | 'opencode' | 'pi';

const ROSTER: readonly HarnessId[] = ['antigravity', 'claude', 'codex', 'opencode', 'pi'];

interface HarnessFixture {
  readonly availability: Availability;
  /** `false` plays a harness without an SDK driver: Chat UI cannot drive it. */
  readonly sdk?: boolean;
}

interface Result {
  readonly outcome: 'succeeded' | 'partially_failed' | 'failed';
  readonly rows: ReadonlyArray<{ harness: HarnessId; action: string; reason?: string }>;
}

interface FakeRuntime {
  snapshot: Record<string, unknown>;
  harnesses: Record<HarnessId, HarnessFixture>;
  /** Answers the next `PATCH /config`; the default commits and reconciles successfully. */
  patch: (body: PatchBody) => { status: number; body: unknown };
  /** Runs before the inventory refresh answers, so a spec can hold it or change the machine. */
  refresh: () => Promise<{ status: number } | void>;
  readonly requests: string[];
  readonly patches: PatchBody[];
  readonly unanswered: string[];
}

interface PatchBody {
  readonly expectedPolicyRevision?: string;
  readonly appearance?: { readonly theme?: string };
  readonly harnesses?: Record<
    HarnessId,
    { enabled: boolean; installIsagiDocs: boolean; interface: 'gui' | 'terminal' }
  >;
}

const CLIENT_SETTINGS = {
  terminal: {
    scrollbackLines: 5_000,
    cache: { idleTtlMinutes: 180, maxHiddenSessions: 4, maxEstimatedBufferMiB: 64 },
  },
  appearance: { theme: 'light' },
  chat: { verbosity: 'medium' },
};

/** What an empty, onboarded workspace reads once the gate opens. */
const WORKSPACE_READS: Record<string, unknown> = {
  'GET /client-settings': CLIENT_SETTINGS,
  'GET /workspace': { projects: [] },
  'GET /workspace/active-context': { activeContext: { projectId: null, worktreeId: null } },
  'GET /workspace/durable-sessions': { sessions: [] },
  'GET /auth/session': { credential: 'cookie' },
  'GET /quotas': { harnesses: [] },
};

const PROTOCOL: Record<HarnessId, string> = {
  antigravity: 'Antigravity ACP',
  claude: 'Claude Agent SDK',
  codex: 'Codex App Server',
  opencode: 'OpenCode Server',
  pi: 'Pi RPC',
};

function reconciliation(result: Result | null) {
  return result
    ? {
        outcome: result.outcome,
        policyRevision: 'rev-2',
        inventoryGeneration: 1,
        fingerprint: 'fp',
        results: result.rows.map((row) => ({
          harness: row.harness,
          availability: 'available',
          action: row.action,
          reason: row.reason ?? null,
          destination: null,
          diagnostic: null,
        })),
      }
    : null;
}

function controlPlane(runtime: FakeRuntime) {
  return {
    ...runtime.snapshot,
    harnesses: ROSTER.map((harness) => {
      const fixture = runtime.harnesses[harness];
      const sdk = fixture.sdk ?? true;
      return {
        harness,
        availability: fixture.availability,
        policy: { enabled: false, installIsagiDocs: false },
        interface: 'terminal',
        chatUi: { supported: sdk, protocolLabel: sdk ? PROTOCOL[harness] : null },
        launch: { status: 'blocked', reason: 'onboarding_incomplete' },
      };
    }),
  };
}

const json = (route: Route, status: number, body: unknown) =>
  route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

const ok = (data: unknown) => ({ data, meta: { requestId: 'onboarding-fixture' } });

const apiError = (code: string, status: number, data?: unknown) => ({
  error: {
    code,
    status,
    message: 'runtime-authored, never shown',
    requestId: 'onboarding-fixture',
    ...(data === undefined ? {} : { data }),
  },
});

/** The runtime's side of a committed onboarding: the gate opens and the result is recorded. */
function commit(runtime: FakeRuntime, result: Result) {
  runtime.snapshot = {
    ...runtime.snapshot,
    onboardingComplete: true,
    policyRevision: 'rev-2',
    reconciliation: {
      ...(runtime.snapshot.reconciliation as object),
      lastResult: reconciliation(result),
    },
  };
  return {
    status: 200,
    body: ok({
      acceptedPolicyRevision: 'rev-2',
      reconciledPolicyRevision: 'rev-2',
      inventoryGeneration: 1,
      disposition: 'applied',
      reconciliation: reconciliation(result),
    }),
  };
}

const SUCCEEDED: Result = {
  outcome: 'succeeded',
  rows: [{ harness: 'claude', action: 'installed' }],
};

async function playRuntime(page: Page): Promise<FakeRuntime> {
  const runtime: FakeRuntime = {
    snapshot: {
      onboardingComplete: false,
      configStatus: 'missing',
      configDiagnostic: null,
      policyRevision: 'rev-1',
      inventory: { status: 'ready', generation: 1, environment: 'trusted' },
      reconciliation: {
        desiredFingerprint: null,
        runningFingerprint: null,
        lastCompletedFingerprint: null,
        lastAppliedFingerprint: null,
        lastResult: null,
      },
      tools: {
        codeServer: { status: 'ready', version: '4.135.0' },
        chromium: { status: 'ready', version: '159.0.8154.112' },
      },
    },
    harnesses: {
      antigravity: { availability: 'missing' },
      claude: { availability: 'available' },
      codex: { availability: 'available' },
      opencode: { availability: 'missing' },
      pi: { availability: 'missing' },
    },
    patch: () => commit(runtime, SUCCEEDED),
    refresh: async () => undefined,
    requests: [],
    patches: [],
    unanswered: [],
  };

  await page.route(/\/api\/v1\//, async (route) => {
    const request = route.request();
    const key = `${request.method()} ${new URL(request.url()).pathname.replace(/^.*\/api\/v1/, '')}`;
    runtime.requests.push(key);

    if (key === 'GET /control-plane') return json(route, 200, ok(controlPlane(runtime)));
    if (key === 'POST /control-plane/inventory/refresh') {
      const answer = await runtime.refresh();
      if (answer && answer.status !== 200) {
        return json(route, answer.status, apiError('api_unhandled_error', answer.status));
      }
      return json(route, 200, ok({ generation: 2 }));
    }
    if (key === 'PATCH /config') {
      const body = request.postDataJSON() as PatchBody;
      runtime.patches.push(body);
      const answer = runtime.patch(body);
      return json(route, answer.status, answer.body);
    }
    if (key in WORKSPACE_READS) return json(route, 200, ok(WORKSPACE_READS[key]));
    runtime.unanswered.push(key);
    return json(route, 404, apiError('api_route_not_found', 404));
  });
  // The events socket, once the workspace mounts: open, sending nothing.
  await page.routeWebSocket(/\/api\/v1\//, () => undefined);
  return runtime;
}

const heading = (page: Page, name: string) => page.getByRole('heading', { name });
const step1 = (page: Page) => heading(page, 'Pick your workspace.');
const step2 = (page: Page) => heading(page, "Who's in the room?");
const step3 = (page: Page) => heading(page, 'Teach them Isagi.');
const workbench = (page: Page) => page.getByText('No worktrees on the canvas.');
const card = (page: Page, name: string) =>
  page.locator('button.ob-h-card').filter({ has: page.getByText(name, { exact: true }) });
const tab = (page: Page, prefix: string) =>
  page.getByRole('navigation', { name: 'Onboarding steps' }).getByRole('button', {
    name: new RegExp(`^${prefix}`),
  });
const writes = (runtime: FakeRuntime) =>
  runtime.requests.filter((r) => !r.startsWith('GET ') && !r.startsWith('POST /control-plane/'));

/** A box once it has stopped moving: two reads a frame apart agree. */
async function settledBox(locator: Locator) {
  let previous = await locator.boundingBox();
  for (let i = 0; i < 40; i++) {
    await locator.page().waitForTimeout(50);
    const next = await locator.boundingBox();
    if (
      previous &&
      next &&
      previous.x === next.x &&
      previous.y === next.y &&
      previous.width === next.width
    )
      return next;
    previous = next;
  }
  throw new Error('the element never settled');
}

async function toStep3(page: Page) {
  await expect(step1(page)).toBeVisible();
  await page.getByRole('button', { name: /^Continue with/ }).click();
  await expect(step2(page)).toBeVisible();
  await page.getByRole('button', { name: /^Continue \(/ }).click();
  await expect(step3(page)).toBeVisible();
}

let runtime: FakeRuntime;

test.beforeEach(async ({ page }) => {
  runtime = await playRuntime(page);
});

test.afterEach(() => {
  expect(runtime.unanswered, 'every runtime request the page made was faked').toEqual([]);
});

for (const viewport of [
  { width: 1280, height: 900 },
  { width: 900, height: 600 },
]) {
  test.describe(`at ${viewport.width}×${viewport.height}`, () => {
    test.use({ viewport });

    test('the boot column morphs into a header that holds still across the three steps', async ({
      page,
    }) => {
      runtime.snapshot = { ...runtime.snapshot, inventory: { status: 'pending' } };
      await page.goto('./');
      await expect(page.getByText('Checking your environment…')).toBeVisible();
      const mark = page.locator('.boot-mark');
      const loading = await settledBox(mark);
      expect(Math.abs(loading.x + loading.width / 2 - viewport.width / 2)).toBeLessThanOrEqual(1);

      runtime.snapshot = {
        ...runtime.snapshot,
        inventory: { status: 'ready', generation: 1, environment: 'trusted' },
      };
      await expect(step1(page)).toBeVisible();
      const header = page.locator('.boot-head-row');
      const at1 = await settledBox(header);
      const markAt1 = await settledBox(mark);
      expect(markAt1.x, 'the mark glides flush left').toBeCloseTo(at1.x, 0);
      expect(markAt1.y).toBeLessThan(loading.y);

      // The tabs, with their full live labels, clear the mark.
      const tabs = await settledBox(page.getByRole('navigation', { name: 'Onboarding steps' }));
      expect(tabs.x).toBeGreaterThan(markAt1.x + markAt1.width + 8);

      await page.getByRole('button', { name: /^Continue with/ }).click();
      await expect(step2(page)).toBeVisible();
      const at2 = await settledBox(header);
      await page.getByRole('button', { name: /^Continue \(/ }).click();
      await expect(step3(page)).toBeVisible();
      const at3 = await settledBox(header);
      expect(at2.y).toBe(at1.y);
      expect(at3.y).toBe(at1.y);

      // Every step's footer is reachable: the stage scrolls rather than clipping.
      await tab(page, '01 Experience').click();
      const cta = page.getByRole('button', { name: /^Continue with/ });
      await cta.scrollIntoViewIfNeeded();
      await expect(cta).toBeInViewport();
    });
  });
}

test('Screen 1 previews the theme live and saves nothing; Launch sends one patch and opens the workspace', async ({
  page,
}) => {
  runtime.harnesses.pi = { availability: 'available', sdk: false };
  await page.goto('./');
  await expect(step1(page)).toBeVisible();
  const root = page.locator('html');
  await expect(root).toHaveAttribute('data-theme', 'light');

  const themes = page.getByRole('group', { name: 'Color theme' });
  await themes.getByRole('button', { name: 'Dark' }).click();
  await expect(root).toHaveAttribute('data-theme', 'dark');
  await expect(themes.getByRole('button', { name: 'Dark' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await themes.getByRole('button', { name: 'Light' }).click();
  await expect(root).toHaveAttribute('data-theme', 'light');
  await themes.getByRole('button', { name: 'Dark' }).click();
  expect(writes(runtime), 'a theme preview writes nothing').toEqual([]);

  await page.getByRole('button', { name: 'Continue with Chat UI →' }).click();
  await expect(step2(page)).toBeVisible();
  // Pi has no SDK driver: selectable, labelled, and saved as terminal.
  await expect(card(page, 'Pi')).toContainText('terminal only');
  await expect(card(page, 'Pi')).toHaveAttribute('aria-pressed', 'true');
  await expect(card(page, 'Claude Code')).toContainText('Claude Agent SDK');
  await page.getByRole('button', { name: 'Continue (3 selected) →' }).click();
  await expect(step3(page)).toBeVisible();
  expect(writes(runtime)).toEqual([]);

  await page.getByRole('button', { name: 'Launch Isagi →' }).click();
  await expect(workbench(page)).toBeVisible();
  await expect(page.locator('.boot-stage')).toHaveCount(0);
  await expect(root).toHaveAttribute('data-theme', 'dark');

  expect(runtime.patches).toHaveLength(1);
  const [patch] = runtime.patches;
  expect(patch?.expectedPolicyRevision).toBe('rev-1');
  expect(patch?.appearance).toEqual({ theme: 'dark' });
  expect(patch?.harnesses?.claude).toEqual({
    enabled: true,
    installIsagiDocs: true,
    interface: 'gui',
  });
  expect(patch?.harnesses?.pi).toEqual({
    enabled: true,
    installIsagiDocs: true,
    interface: 'terminal',
  });
  expect(patch?.harnesses?.opencode).toEqual({
    enabled: false,
    installIsagiDocs: false,
    interface: 'gui',
  });
  expect(writes(runtime)).toEqual(['PATCH /config']);
});

test('keyboard: arrows pick the experience, digits toggle cards, Enter advances once, Space toggles docs once', async ({
  page,
}) => {
  runtime.harnesses.claude = { availability: 'missing' };
  runtime.harnesses.codex = { availability: 'missing' };
  await page.goto('./');
  await expect(step1(page)).toBeVisible();

  const chat = page.getByRole('button', { name: /^Isagi Chat UI/ });
  const tui = page.getByRole('button', { name: /^Native TUI/ });
  await page.keyboard.press('ArrowRight');
  await expect(tui).toHaveAttribute('aria-pressed', 'true');
  await expect(tab(page, '01 Experience')).toHaveText('01 Experience · TUI');
  // Arrows on the theme switch belong to the switch.
  await page.getByRole('button', { name: 'Light' }).focus();
  await page.keyboard.press('ArrowLeft');
  await expect(tui).toHaveAttribute('aria-pressed', 'true');
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('ArrowLeft');
  await expect(chat).toHaveAttribute('aria-pressed', 'true');

  // Enter on a focused choice card advances without re-toggling it.
  await tui.focus();
  await page.keyboard.press('Enter');
  await expect(step2(page)).toBeVisible();
  await expect(tab(page, '01 Experience')).toHaveText('01 Experience · Chat UI');

  // Nothing detected: nothing selected, so Step 3 is out of reach by every route.
  await expect(page.getByText('Pick at least one harness to continue.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Continue (0 selected) →' })).toBeDisabled();
  await expect(tab(page, '03 Skills')).toBeDisabled();
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('Enter');
  await expect(step2(page)).toBeVisible();

  // Digits follow the alphabetical card order.
  await page.keyboard.press('2');
  await expect(card(page, 'Claude Code')).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('2');
  await expect(card(page, 'Claude Code')).toHaveAttribute('aria-pressed', 'false');
  await page.keyboard.press('5');
  await expect(card(page, 'Pi')).toHaveAttribute('aria-pressed', 'true');
  await expect(tab(page, '02 Harnesses')).toHaveText('02 Harnesses · 1');

  await card(page, 'Pi').focus();
  await page.keyboard.press('Enter');
  await expect(step3(page)).toBeVisible();
  await expect(tab(page, '02 Harnesses')).toHaveText('02 Harnesses · 1');

  const docs = page.getByRole('button', { name: /isagi-docs/ });
  await expect(docs).toHaveAttribute('aria-pressed', 'true');
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press(' ');
  await expect(docs).toHaveAttribute('aria-pressed', 'false');
  await expect(tab(page, '03 Skills')).toHaveText('03 Skills · 0');
  await docs.focus();
  await page.keyboard.press(' ');
  await expect(docs).toHaveAttribute('aria-pressed', 'true');

  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('Enter');
  await expect(workbench(page)).toBeVisible();
  expect(runtime.patches).toHaveLength(1);
  expect(runtime.patches[0]?.harnesses?.pi?.enabled).toBe(true);
});

test('Rescan blocks navigation but not the cards, switches on only untouched finds, and fails inline', async ({
  page,
}) => {
  let release!: () => void;
  runtime.refresh = () =>
    new Promise<void>((resolve) => {
      release = () => {
        runtime.harnesses.opencode = { availability: 'available' };
        runtime.harnesses.pi = { availability: 'available' };
        resolve();
      };
    });
  await page.goto('./');
  await expect(step1(page)).toBeVisible();
  await page.getByRole('button', { name: /^Continue with/ }).click();
  await expect(step2(page)).toBeVisible();

  await page.getByRole('button', { name: /Rescan/ }).click();
  await expect(page.getByRole('button', { name: /Scanning…/ })).toBeDisabled();
  await expect(page.getByRole('button', { name: /^Continue \(/ })).toBeDisabled();
  await expect(page.getByRole('button', { name: '← Back' })).toBeDisabled();
  await expect(tab(page, '01 Experience')).toBeDisabled();
  // Mid-scan the user decides about Pi (on, then off), by click and by digit.
  await card(page, 'Pi').click();
  await expect(card(page, 'Pi')).toHaveAttribute('aria-pressed', 'true');
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('5');
  await expect(card(page, 'Pi')).toHaveAttribute('aria-pressed', 'false');

  release();
  await expect(page.getByRole('button', { name: /Found 2 new/ })).toBeVisible();
  await expect(card(page, 'OpenCode')).toHaveAttribute('aria-pressed', 'true');
  await expect(card(page, 'Pi'), 'a touched harness keeps the user’s choice').toHaveAttribute(
    'aria-pressed',
    'false',
  );
  await expect(card(page, 'OpenCode')).toContainText('detected');
  await expect(page.getByRole('button', { name: 'Continue (3 selected) →' })).toBeEnabled();
  await expect(page.getByRole('button', { name: /Rescan/ })).toBeVisible({ timeout: 3_000 });

  runtime.refresh = async () => ({ status: 500 });
  await page.getByRole('button', { name: /Rescan/ }).click();
  await expect(page.getByRole('alert')).toContainText('Something went wrong inside the runtime.');
  await expect(page.getByRole('button', { name: 'Continue (3 selected) →' })).toBeEnabled();
  expect(writes(runtime)).toEqual([]);
});

test('a partial reconciliation holds Screen 3 with per-harness results; Retry boots on once it succeeds', async ({
  page,
}) => {
  runtime.patch = () => {
    const answer = commit(runtime, {
      outcome: 'partially_failed',
      rows: [
        { harness: 'claude', action: 'installed' },
        { harness: 'codex', action: 'failed', reason: 'target_resolution_failed' },
      ],
    });
    return {
      ...answer,
      body: {
        ...(answer.body as object),
        data: { ...(answer.body as { data: object }).data, disposition: 'superseded' },
      },
    };
  };
  await page.goto('./');
  await toStep3(page);
  await page.getByRole('button', { name: 'Launch Isagi →' }).click();

  await expect(page.getByText('Setup finished with issues.')).toBeVisible();
  await expect(
    page.getByText("isagi couldn't resolve where this agent keeps skills."),
  ).toBeVisible();
  await expect(page.getByText(/Your configuration changed while this was saving/)).toBeVisible();
  await expect(workbench(page)).toHaveCount(0);

  runtime.refresh = async () => {
    runtime.snapshot = {
      ...runtime.snapshot,
      reconciliation: {
        ...(runtime.snapshot.reconciliation as object),
        lastResult: reconciliation(SUCCEEDED),
      },
    };
  };
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(workbench(page)).toBeVisible();
  expect(runtime.patches, 'a retry never rewrites config').toHaveLength(1);
});

test('a failed reconciliation can be left for later with Open workspace', async ({ page }) => {
  runtime.patch = () =>
    commit(runtime, {
      outcome: 'failed',
      rows: [{ harness: 'claude', action: 'failed', reason: 'environment_capture_failed' }],
    });
  await page.goto('./');
  await toStep3(page);
  await page.getByRole('button', { name: 'Launch Isagi →' }).click();
  await expect(page.getByText("Setup couldn't finish.")).toBeVisible();
  // Under attention Enter belongs to the explicit buttons.
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('Enter');
  await expect(page.getByText("Setup couldn't finish.")).toBeVisible();
  await page.getByRole('button', { name: 'Open workspace →' }).click();
  await expect(workbench(page)).toBeVisible();
});

test('a stale revision keeps the draft, refetches, and the next Launch carries the new revision', async ({
  page,
}) => {
  let refused = false;
  runtime.patch = (body) => {
    if (!refused) {
      refused = true;
      runtime.snapshot = { ...runtime.snapshot, policyRevision: 'rev-9' };
      return {
        status: 409,
        body: apiError('harness_policy_conflict', 409, {
          expectedPolicyRevision: body.expectedPolicyRevision,
          actualPolicyRevision: 'rev-9',
        }),
      };
    }
    return commit(runtime, SUCCEEDED);
  };
  await page.goto('./');
  await expect(step1(page)).toBeVisible();
  await page.getByRole('button', { name: 'Dark' }).click();
  await page.getByRole('button', { name: /^Continue with/ }).click();
  await card(page, 'Codex').click();
  await page.getByRole('button', { name: /^Continue \(/ }).click();
  await page.getByRole('button', { name: 'Launch Isagi →' }).click();

  await expect(page.getByRole('alert')).toContainText(
    'Your harness configuration changed before this save could apply. Try again.',
  );
  await expect(page.getByRole('alert')).toContainText(
    'harness_policy_conflict · request onboarding-fixture',
  );
  await expect(step3(page)).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

  await page.getByRole('button', { name: 'Launch Isagi →' }).click();
  await expect(workbench(page)).toBeVisible();
  expect(runtime.patches.map((p) => p.expectedPolicyRevision)).toEqual(['rev-1', 'rev-9']);
  expect(runtime.patches[1]?.harnesses?.codex?.enabled).toBe(false);
});

test('Launch hands off to the provisioning gate while the editor is still downloading', async ({
  page,
}) => {
  runtime.patch = () => {
    const answer = commit(runtime, SUCCEEDED);
    runtime.snapshot = {
      ...runtime.snapshot,
      tools: {
        codeServer: { status: 'downloading', version: '4.135.0' },
        chromium: { status: 'ready', version: '159.0.8154.112' },
      },
    };
    return answer;
  };
  await page.goto('./');
  await toStep3(page);
  await page.getByRole('button', { name: 'Launch Isagi →' }).click();
  await expect(page.getByText('Fetching the editor…')).toBeVisible();
  await expect(step3(page)).toHaveCount(0);
  await expect(page.locator('.boot-stage')).toHaveAttribute('data-boot-layout', 'centered');

  runtime.snapshot = {
    ...runtime.snapshot,
    tools: {
      codeServer: {
        status: 'failed',
        version: '4.135.0',
        reason: 'download_failed',
        diagnostic: null,
      },
      chromium: { status: 'ready', version: '159.0.8154.112' },
    },
  };
  await expect(page.getByText("The editor download didn't finish.")).toBeVisible();
  await expect(page.locator('.boot-stage')).toHaveAttribute('data-boot-layout', 'centered');
  await expect(workbench(page)).toHaveCount(0);
});

test.describe('with reduced motion', () => {
  test('the morph and every flourish snap', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto('./');
    await expect(step1(page)).toBeVisible();
    const durations = await page.evaluate(() =>
      [
        '.boot-col',
        '.boot-head-spacer',
        '.boot-mark',
        '.boot-track',
        '.ob-sky-thumb',
        '.ob-c-top',
      ].map((selector) => {
        const style = getComputedStyle(document.querySelector(selector)!);
        return [selector, style.transitionDuration, style.animationName] as const;
      }),
    );
    for (const [selector, transition, animation] of durations) {
      expect(transition, selector).toBe('0s');
      expect(animation, selector).toBe('none');
    }
    await page.getByRole('button', { name: 'Dark' }).click();
    const orb = await page.evaluate(
      () => getComputedStyle(document.querySelector('.ob-orb')!).animationName,
    );
    expect(orb).toBe('none');
  });
});
