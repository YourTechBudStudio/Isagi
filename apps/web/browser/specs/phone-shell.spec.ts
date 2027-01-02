import { expect, test, type CDPSession, type Locator, type Page } from '@playwright/test';

import {
  AGENT_TERMINAL,
  agentAttention,
  BROWSER,
  CHAT,
  FEATURE,
  FEATURE_SURFACE,
  installPhoneRuntime,
  MAIN,
  NOTES_SURFACE,
  REVIEW_SURFACE,
  SHELL_SURFACE,
  waitingRun,
  type PhoneRuntimeOptions,
} from './support/phone-runtime.js';

/**
 * The phone shell on the production App: which pane is on screen and how that changes, what the
 * drawers and sheets do, and what must not happen on the way (a remount, a refit, a keyboard).
 */

async function open(page: Page, options?: PhoneRuntimeOptions) {
  const runtime = await installPhoneRuntime(page, options);
  await page.goto('./');
  await expect(title(page)).toBeVisible();
  await expect(page.locator('[data-pane-slot="active"]')).toBeVisible();
  return runtime;
}

const title = (page: Page) => page.locator('[data-phone-shell] header [data-pane-name]');
const activePane = (page: Page) => page.locator('[data-pane-slot="active"]');
const button = (within: Page | Locator, name: string | RegExp) =>
  within.getByRole('button', { name, exact: typeof name === 'string' });
const sidebar = (page: Page) => page.getByRole('dialog', { name: 'Projects' });
const sheet = (page: Page) => page.locator('[data-sheet-surface]');
/** The collapsed workflow: one button that opens the sheet holding everything else. */
const workflowRow = (page: Page) =>
  page.getByRole('region', { name: 'Workflow' }).getByRole('button');

/** Drags the header title by `dx`, leaving the finger down until `during` has run. */
async function swipeTitle(
  page: Page,
  dx: number,
  {
    during,
    end = 'touchEnd',
    stepMs = 0,
  }: {
    during?: () => Promise<void>;
    end?: 'touchEnd' | 'touchCancel';
    stepMs?: number;
  } = {},
) {
  const cdp: CDPSession = await page.context().newCDPSession(page);
  const box = (await title(page).boundingBox())!;
  const from = { x: 200, y: box.y + box.height / 2 };
  const touch = (type: string, x?: number) =>
    cdp.send('Input.dispatchTouchEvent', {
      type: type as 'touchStart',
      touchPoints: x === undefined ? [] : [{ x, y: from.y, id: 1 }],
    });
  await touch('touchStart', from.x);
  for (let step = 1; step <= 8; step += 1) {
    if (stepMs > 0) await page.waitForTimeout(stepMs);
    await touch('touchMove', from.x + (dx * step) / 8);
  }
  await during?.();
  await touch(end);
  await cdp.detach();
}

/** A phone's cut-outs, which the test browser reports as zero: notch and home bar, then sideways. */
const PHONE_SIZES = [
  { width: 360, height: 800, top: 47, right: 0, bottom: 34, left: 0 },
  { width: 390, height: 844, top: 47, right: 0, bottom: 34, left: 0 },
  { width: 844, height: 390, top: 0, right: 47, bottom: 21, left: 47 },
] as const;

/** Opens the shell on a phone of this size and returns a check that something is clear of its edges. */
async function openWithSafeAreas(
  page: Page,
  size: (typeof PHONE_SIZES)[number],
  options?: PhoneRuntimeOptions,
) {
  await page.setViewportSize({ width: size.width, height: size.height });
  const runtime = await open(page, options);
  await page.addStyleTag({
    content: `:root[data-shell='phone'] {
      --safe-top: ${size.top}px; --safe-right: ${size.right}px;
      --safe-bottom: ${size.bottom}px; --safe-left: ${size.left}px;
    }`,
  });
  const expectClear = async (target: Locator) => {
    await expect(target).toBeVisible();
    // Polled, because everything here arrives with a transition.
    await expect
      .poll(async () => {
        const box = await target.boundingBox();
        if (!box) return 'gone';
        const edges = [
          ['left', size.left - box.x],
          ['top', size.top - box.y],
          ['right', box.x + box.width - (size.width - size.right)],
          ['bottom', box.y + box.height - (size.height - size.bottom)],
        ] as const;
        return edges.filter(([, over]) => over > 0.5).map(([edge]) => edge);
      })
      .toEqual([]);
  };
  return { runtime, expectClear };
}

/** Records every time a text field takes focus: on a phone each one would raise the keyboard. */
async function watchTextFocus(page: Page) {
  await page.addInitScript(() => {
    const seen: string[] = [];
    (window as unknown as { textFocus: string[] }).textFocus = seen;
    document.addEventListener('focusin', ({ target }) => {
      if (target instanceof HTMLElement && target.matches('input, textarea, [contenteditable]')) {
        seen.push(target.outerHTML.slice(0, 120));
      }
    });
  });
  return () => page.evaluate(() => (window as unknown as { textFocus: string[] }).textFocus);
}

test('opens on the last surface and pane, as one phone shell', async ({ page }) => {
  await open(page, { activePaneId: AGENT_TERMINAL });
  await expect(title(page)).toHaveText('Claude in a terminal');
  await expect(button(page, 'Claude in a terminal, pane 2 of 3. Switch pane')).toBeVisible();
  await expect(activePane(page)).toHaveAttribute('data-pane-id', String(AGENT_TERMINAL));
  // One shell: none of the desktop's chrome is in the document.
  await expect(page.locator('[data-phone-shell]')).toHaveCount(1);
  await expect(page.locator('[data-pane-action-cluster]')).toHaveCount(0);
  await expect(page.getByRole('separator')).toHaveCount(0);
  await expect(page.getByLabel('Focus mode')).toHaveCount(0);
});

test('swiping the title pages through the panes without remounting one', async ({ page }) => {
  const textFocus = await watchTextFocus(page);
  await open(page);
  // The terminal measures itself while off-screen, at the size it will have on it.
  const terminal = page.locator(`[data-pane-id="${AGENT_TERMINAL}"]`);
  await expect(terminal.locator('.xterm-screen')).toBeAttached();
  await page.evaluate(() => {
    const nodes = [...document.querySelectorAll('[data-pane-slot], .xterm-screen, .gui-pane')];
    (window as unknown as { panes: Element[] }).panes = nodes;
  });
  const samePanes = () =>
    page.evaluate(() => {
      const kept = (window as unknown as { panes: Element[] }).panes;
      const now = [...document.querySelectorAll('[data-pane-slot], .xterm-screen, .gui-pane')];
      return kept.length === now.length && kept.every((node, index) => node === now[index]);
    });
  const size = await terminal.locator('.xterm-screen').evaluate((node) => node.clientWidth);

  await swipeTitle(page, -120);
  await expect(title(page)).toHaveText('Claude in a terminal');
  await swipeTitle(page, -120);
  await expect(title(page)).toHaveText('Docs');
  // Past the last pane it only resists.
  await swipeTitle(page, -120);
  await expect(title(page)).toHaveText('Docs');
  await swipeTitle(page, 120);
  await expect(title(page)).toHaveText('Claude in a terminal');
  expect(await samePanes()).toBe(true);
  expect(await terminal.locator('.xterm-screen').evaluate((node) => node.clientWidth)).toBe(size);

  await page.setViewportSize({ width: 844, height: 390 });
  await expect(title(page)).toHaveText('Claude in a terminal');
  await expect(page.locator('[data-phone-shell]')).toHaveCount(1);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(title(page)).toBeVisible();
  expect(await samePanes()).toBe(true);
  expect(await textFocus()).toEqual([]);
});

test('a swipe that is cancelled or falls short changes nothing', async ({ page }) => {
  const runtime = await open(page);
  await page.waitForTimeout(400);
  const saved = () => runtime.requests.filter(({ path }) => path.endsWith('environment-focus'));
  const before = saved().length;
  const left = () => activePane(page).evaluate((node) => node.getBoundingClientRect().left);

  await swipeTitle(page, -160, {
    end: 'touchCancel',
    during: async () => {
      // The panes follow the finger while the active pane stays what it was.
      await expect.poll(left).toBe(-160);
      await expect(title(page)).toHaveText('Plan the shell');
    },
  });
  await expect.poll(left).toBe(0);
  await swipeTitle(page, -40, { stepMs: 40 });
  await expect.poll(left).toBe(0);
  await expect(title(page)).toHaveText('Plan the shell');
  await expect(sheet(page)).toHaveCount(0);
  expect(saved().length).toBe(before);
});

test('after a swipe, Enter on the title still opens the pane map', async ({ page }) => {
  await open(page);
  await swipeTitle(page, -120);
  await expect(title(page)).toHaveText('Claude in a terminal');
  await button(page, /Switch pane/).focus();
  await page.keyboard.press('Enter');
  await expect(sheet(page)).toBeVisible();
});

test('a pane sheet does not come back with its pane', async ({ page }) => {
  const runtime = await open(page);
  const focus = (paneId: number) =>
    runtime.emit('focus_requested', { worktreeId: MAIN, surfaceId: SHELL_SURFACE, paneId });
  await button(page, 'Pane actions').tap();
  await expect(sheet(page)).toBeVisible();
  focus(AGENT_TERMINAL);
  await expect(title(page)).toHaveText('Claude in a terminal');
  await expect(sheet(page)).toHaveCount(0);
  focus(CHAT);
  await expect(title(page)).toHaveText('Plan the shell');
  await page.waitForTimeout(400);
  await expect(sheet(page)).toHaveCount(0);
});

test('swiping right on the first pane opens the sidebar', async ({ page }) => {
  await open(page);
  await swipeTitle(page, 120);
  await expect(sidebar(page)).toBeVisible();
});

test('the pane map names each pane and moves to the one tapped', async ({ page }) => {
  const runtime = await open(page, {
    attention: [
      agentAttention(MAIN, SHELL_SURFACE, CHAT, 'working'),
      agentAttention(MAIN, SHELL_SURFACE, AGENT_TERMINAL, 'waiting'),
    ],
  });
  await button(page, /Switch pane/).tap();
  const rows = sheet(page).getByRole('listitem');
  await expect(rows).toHaveText([
    'Plan the shellWorking',
    'Claude in a terminalWaiting on you',
    'DocsBrowser',
  ]);
  await expect(sheet(page)).toContainText('isagi / main');
  // The header, too, says a neighbour waits rather than that this one works.
  await expect(page.locator('[data-phone-shell] header button .bg-waiting').first()).toBeVisible();

  // With no pane header to say it, a session still starting says so here.
  runtime.setAttention([]);
  runtime.setPaneStatus(AGENT_TERMINAL, 'starting');
  await expect(rows.nth(1)).toContainText('Starting');

  await rows.nth(2).getByRole('button').tap();
  await expect(sheet(page)).toHaveCount(0);
  await expect(title(page)).toHaveText('Docs');
  await expect(activePane(page)).toHaveAttribute('data-pane-id', String(BROWSER));
});

test('a pane leaving the screen lets go of the keyboard and the next does not take it', async ({
  page,
}) => {
  await open(page);
  const composer = activePane(page).locator('textarea, [contenteditable="true"]').first();
  await composer.tap();
  await expect(composer).toBeFocused();
  await swipeTitle(page, -120);
  await expect(title(page)).toHaveText('Claude in a terminal');
  await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).toBe('BODY');
});

test('a browser streams only while its pane is on screen', async ({ page }) => {
  const runtime = await open(page);
  const visibility = () =>
    runtime.browserMessages
      .filter(({ message }) => message.type === 'pause' || message.type === 'resume')
      .map(({ message }) => message.type);
  // It mounts off-screen, so the first thing it says is that nobody is watching.
  await expect.poll(() => visibility().at(-1)).toBe('pause');
  expect(visibility()).not.toContain('resume');
  await swipeTitle(page, -120);
  await expect(title(page)).toHaveText('Claude in a terminal');
  await swipeTitle(page, -120);
  await expect.poll(() => visibility().at(-1)).toBe('resume');
  await swipeTitle(page, 120);
  await expect.poll(() => visibility().at(-1)).toBe('pause');
});

test('the sidebar stays for a worktree and closes for a surface', async ({ page }) => {
  const textFocus = await watchTextFocus(page);
  await open(page);
  await button(page, 'Open sidebar').tap();
  await sidebar(page).getByText('feat/mobile-shell').tap();
  await expect(sidebar(page).getByText('Player bug')).toBeVisible();
  await expect(sidebar(page)).toBeVisible();
  await sidebar(page).getByText('Player bug').tap();
  await expect(sidebar(page)).toHaveCount(0);
  await expect(title(page)).toHaveText('Player bug');
  expect(await textFocus()).toEqual([]);

  await button(page, 'Open sidebar').tap();
  await sidebar(page).getByText('fluidcast').tap();
  await expect(sidebar(page)).toHaveCount(0);
  await expect(page.getByText('/repo/fluidcast').first()).toBeVisible();
});

test('a row keeps its actions beside it, and a failed delete keeps its sheet', async ({ page }) => {
  const runtime = await open(page);
  await button(page, 'Open sidebar').tap();
  await sidebar(page).getByText('Notes').click({ button: 'right' });
  await expect(page.getByRole('menu')).toHaveCount(0);

  runtime.refuse(`DELETE /surfaces/${NOTES_SURFACE}`, 'internal_error');
  await button(sidebar(page), 'Actions for Notes').tap();
  const release = runtime.hold(`DELETE /surfaces/${NOTES_SURFACE}`);
  const remove = sheet(page).getByRole('menuitem', { name: /delete/i });
  await remove.tap();
  await expect(remove).toBeDisabled();
  release();
  await expect(sheet(page).getByRole('status')).toBeVisible();

  runtime.refuse(`DELETE /surfaces/${NOTES_SURFACE}`, null);
  await remove.tap();
  await expect(sheet(page)).toHaveCount(0);
  await expect(sidebar(page).getByText('Notes')).toHaveCount(0);
  await expect(sidebar(page)).toBeVisible();
});

test('an action that leads elsewhere closes the sidebar and hands over the keyboard', async ({
  page,
}) => {
  await open(page);
  await button(page, 'Open sidebar').tap();
  await button(sidebar(page), 'Actions for isagi').tap();
  await sheet(page)
    .getByRole('menuitem', { name: /worktree/i })
    .first()
    .tap();
  await expect(sidebar(page)).toHaveCount(0);
  await expect(sheet(page)).toHaveCount(0);
  await expect(page.locator('input:focus')).toBeVisible();
});

test('the header sheet switches an agent between chat and terminal', async ({ page }) => {
  const runtime = await open(page);
  const mode = `PUT /agent-sessions/${1_000 + CHAT}/interaction-mode`;
  const release = runtime.hold(mode);
  await button(page, 'Pane actions').tap();
  const toTerminal = sheet(page).getByRole('menuitem', { name: /terminal/i });
  await toTerminal.tap();
  await expect(toTerminal).toBeDisabled();
  await expect(sheet(page).getByRole('menuitem', { name: 'Delete pane' })).toBeDisabled();
  release();
  await expect(sheet(page)).toHaveCount(0);
  await expect(activePane(page).locator('.xterm-screen')).toBeVisible();

  await button(page, 'Pane actions').tap();
  await sheet(page).getByRole('menuitem', { name: /chat/i }).tap();
  await expect(sheet(page)).toHaveCount(0);
  await expect(activePane(page).locator('.gui-pane')).toBeVisible();

  runtime.refuse(mode, 'internal_error');
  await button(page, 'Pane actions').tap();
  await toTerminal.tap();
  // The refusal is a toast, below the header and inside the screen.
  const toast = page.locator('[aria-live="polite"]').getByRole('button');
  await expect(toast).toBeInViewport({ ratio: 1 });
  const header = (await page.getByRole('banner').boundingBox())!;
  await expect
    .poll(async () => (await toast.boundingBox())!.y)
    .toBeGreaterThan(header.y + header.height);
  await expect(activePane(page).locator('.gui-pane')).toBeVisible();
});

test('splitting from the header sheet brings the new pane into view', async ({ page }) => {
  await open(page);
  await page.evaluate(() => {
    (window as unknown as { panes: Element[] }).panes = [
      ...document.querySelectorAll('[data-pane-slot]'),
    ];
  });
  await button(page, 'Pane actions').tap();
  await sheet(page)
    .getByRole('menuitem', { name: /split right/i })
    .tap();
  // An agent pane asks which harness first.
  await page
    .locator('.fixed > .h-fit')
    .getByRole('button', { name: /Claude/ })
    .tap();
  await expect(button(page, 'Claude, pane 2 of 4. Switch pane')).toBeVisible();
  await expect(activePane(page).locator('.gui-pane')).toBeVisible();
  expect(
    await page.evaluate(() => {
      const now = [...document.querySelectorAll('[data-pane-slot]')];
      const before = (window as unknown as { panes: Element[] }).panes;
      return { count: now.length, kept: before.every((node) => now.includes(node)) };
    }),
  ).toEqual({ count: 4, kept: true });
  await page.waitForTimeout(400);
  await expect(page.locator('input:focus, textarea:focus, [contenteditable]:focus')).toHaveCount(0);
});

test('splitting a terminal never raises the keyboard', async ({ page }) => {
  const textFocus = await watchTextFocus(page);
  await open(page);
  await button(page, 'Open sidebar').tap();
  await sidebar(page).getByText('Notes').tap();
  await expect(title(page)).toHaveText('zsh');
  await button(page, 'Pane actions').tap();
  await sheet(page)
    .getByRole('menuitem', { name: /split down/i })
    .tap();
  await expect(button(page, 'zsh, pane 2 of 2. Switch pane')).toBeVisible();
  await expect(activePane(page).locator('.xterm-screen')).toBeVisible();
  await page.waitForTimeout(400);
  expect(await textFocus()).toEqual([]);
});

test('a failed pane delete is explained in the header sheet', async ({ page }) => {
  const runtime = await open(page);
  runtime.refuse(`DELETE /surfaces/${SHELL_SURFACE}/panes/${CHAT}`, 'internal_error');
  await button(page, 'Pane actions').tap();
  await sheet(page).getByRole('menuitem', { name: 'Delete pane' }).tap();
  await expect(sheet(page).getByRole('status')).toBeVisible();
});

test('commands run from the list, open their log, and go back to the list', async ({ page }) => {
  await open(page);
  await button(page, 'Open sidebar').tap();
  await button(sidebar(page), 'Commands').tap();
  await expect(sidebar(page)).toHaveCount(0);
  const drawer = page.getByRole('dialog', { name: 'Commands' });
  await expect(drawer).toContainText('failed');
  await button(drawer, 'Run storybook').tap();
  await expect(button(drawer, 'Stop storybook')).toBeVisible();
  await expect(button(drawer, 'Back')).toHaveCount(0);

  await drawer.getByText('dev', { exact: true }).tap();
  await expect(drawer.getByText('http://localhost:5173/')).toBeVisible();
  await expect(drawer.locator('.xterm-screen')).toBeVisible();
  await button(drawer, 'Back').tap();
  await expect(drawer.getByText('typecheck')).toBeVisible();

  // Closing from a log starts the next visit at the list.
  await drawer.getByText('dev', { exact: true }).tap();
  await expect(button(drawer, 'Back')).toBeVisible();
  await button(drawer, 'Close').tap();
  await expect(drawer).toHaveCount(0);
  await button(page, 'Open sidebar').tap();
  await button(sidebar(page), 'Commands').tap();
  await expect(drawer.getByText('typecheck')).toBeVisible();
});

test('quotas open in a sheet with one harness expanded at a time', async ({ page }) => {
  await open(page);
  await button(page, 'Open sidebar').tap();
  await button(sidebar(page), 'Quotas').tap();
  await expect(sidebar(page)).toHaveCount(0);
  await expect(button(sheet(page), /^Claude/)).toHaveAttribute('aria-expanded', 'true');
  await button(sheet(page), /Antigravity/).tap();
  await expect(button(sheet(page), /Antigravity/)).toHaveAttribute('aria-expanded', 'true');
  await expect(button(sheet(page), /^Claude/)).toHaveAttribute('aria-expanded', 'false');
});

test('the menu dot means something elsewhere is waiting', async ({ page }) => {
  const runtime = await open(page, {
    // What is on screen shows its own.
    attention: [agentAttention(MAIN, SHELL_SURFACE, CHAT, 'waiting')],
  });
  const dot = page.locator('[data-menu-waiting]');
  await expect(dot).toHaveCount(0);
  runtime.setAttention([agentAttention(FEATURE, FEATURE_SURFACE, 631, 'error')]);
  await expect(dot).toHaveCount(0);
  // Another worktree, where a worker beside it would hide it from the combined state.
  runtime.setAttention([
    agentAttention(FEATURE, FEATURE_SURFACE, 631, 'waiting'),
    agentAttention(FEATURE, FEATURE_SURFACE, 632, 'working'),
  ]);
  await expect(dot).toBeVisible();
  runtime.setAttention([]);
  await expect(dot).toHaveCount(0);
  // A workflow counts even where every pane is a terminal.
  runtime.setRuns([waitingRun(NOTES_SURFACE)]);
  await expect(dot).toBeVisible();
});

test('start a worktree and an agent, then answer a workflow, all by touch', async ({ page }) => {
  const runtime = await open(page, { runs: [waitingRun(REVIEW_SURFACE)] });
  const palette = page.locator('.fixed > .h-fit');
  const search = button(page, 'Search and run commands');

  await search.tap();
  await palette.getByRole('button', { name: /^Open worktree/ }).tap();
  await palette.getByRole('button', { name: /isagi/ }).last().tap();
  await palette.locator('input').fill('feat/pocket');
  await palette.getByRole('button', { name: /create branch/ }).tap();
  await palette.getByRole('button', { name: /main/ }).tap();
  await expect(palette).toHaveCount(0);
  await expect(page.getByRole('banner')).toContainText('feat/pocket');

  await search.tap();
  await palette.locator('input').fill('start agent');
  await palette.getByRole('button', { name: /Start agent session/ }).tap();
  await palette.getByRole('button', { name: /Claude/ }).tap();
  await expect(palette).toHaveCount(0);
  await expect(title(page)).toHaveText('Claude');
  await expect(activePane(page).locator('.gui-pane')).toBeVisible();

  // The run is waiting in the first worktree, which the menu button says.
  await button(page, /Open sidebar, something is waiting/i).tap();
  await sidebar(page).getByText('main', { exact: true }).tap();
  await sidebar(page).getByText('Review workflow').tap();
  await expect(sidebar(page)).toHaveCount(0);
  // A question arriving neither covers the agent nor raises the keyboard.
  await expect(workflowRow(page)).toContainText('Waiting for you');
  await expect(sheet(page)).toHaveCount(0);
  await workflowRow(page).tap();
  const bar = sheet(page);
  await expect(bar).toContainText('Ship it?');
  await expect(page.locator('input:focus, textarea:focus')).toHaveCount(0);
  await bar.getByRole('button', { name: 'Ship it?' }).tap();
  await button(bar, 'Continue').tap();
  await expect(bar).toContainText('Anything to add?');
  await button(bar, 'Back').tap();
  await expect(bar).toContainText('Ship it?');
  await button(bar, 'Continue').tap();
  await bar.getByRole('textbox').fill('Looks good');

  // Going back to the agent mid-answer keeps the answer.
  await page.keyboard.press('Escape');
  await expect(bar).toHaveCount(0);
  await workflowRow(page).tap();
  await expect(bar.getByRole('textbox')).toHaveValue('Looks good');
  await button(bar, 'Continue').tap();
  await expect(bar).toHaveCount(0);
  expect(runtime.requests.find(({ path }) => path.endsWith('/advance'))?.body).toEqual({
    executionId: 9,
    answers: { ship: true, note: 'Looks good' },
  });
});

test('in landscape a workflow question keeps its button on screen', async ({ page }) => {
  await page.setViewportSize({ width: 844, height: 390 });
  await open(page, { runs: [waitingRun(REVIEW_SURFACE)] });
  await button(page, /Open sidebar/).tap();
  await sidebar(page).getByText('Review workflow').tap();
  await workflowRow(page).tap();
  await expect(button(sheet(page), 'Continue')).toBeInViewport({ ratio: 1 });
});

test('a long workflow message leaves the agent its room and the answer in reach', async ({
  page,
}) => {
  const message = 'The reviewer found two problems in the phone shell and is fixing both. '.repeat(
    14,
  );
  const run = waitingRun(SHELL_SURFACE);
  await open(page, {
    runs: [{ ...run, uiFeedback: { kind: 'info', phase: 'Review', message } }],
  });
  const composer = activePane(page).locator('textarea, [contenteditable="true"]').first();
  const bar = page.getByRole('region', { name: 'Workflow' });
  await expect(bar).toBeVisible();
  expect((await bar.boundingBox())!.height).toBeLessThan(56);
  await composer.tap();
  await page.keyboard.type('What changed?');
  await expect(composer).toBeFocused();

  await workflowRow(page).tap();
  await expect(sheet(page)).toContainText('The reviewer found two problems');
  await expect(button(sheet(page), 'Continue')).toBeInViewport({ ratio: 1 });
  await button(sheet(page), 'Cancel').tap();
  await expect(button(sheet(page), 'Cancel workflow')).toBeInViewport({ ratio: 1 });
  await button(sheet(page), 'Keep running').tap();

  // With the keyboard up, the sheet stands on it with the field and its button both visible.
  await sheet(page).getByRole('button', { name: 'Ship it?' }).tap();
  await button(sheet(page), 'Continue').tap();
  await sheet(page).getByRole('textbox').tap();
  await page.setViewportSize({ width: 390, height: 420 });
  await expect(button(sheet(page), 'Continue')).toBeInViewport({ ratio: 1 });
  const field = sheet(page).getByRole('textbox');
  await field.scrollIntoViewIfNeeded();
  await expect(field).toBeInViewport({ ratio: 1 });
  await field.fill('Looks good');
});

test('a refused answer keeps the sheet open and says why', async ({ page }) => {
  const runtime = await open(page, { runs: [waitingRun(SHELL_SURFACE)] });
  runtime.refuse('POST /workflows/runs/77/advance', 'internal_error');
  await workflowRow(page).tap();
  await sheet(page).getByRole('button', { name: 'Ship it?' }).tap();
  await button(sheet(page), 'Continue').tap();
  await sheet(page).getByRole('textbox').fill('Looks good');
  await button(sheet(page), 'Continue').tap();
  await expect(sheet(page).getByRole('status')).toContainText("Couldn't advance the workflow.");
  await expect(sheet(page).getByRole('textbox')).toHaveValue('Looks good');
});

test('answering a paused workflow closes the sheet', async ({ page }) => {
  const run = waitingRun(SHELL_SURFACE);
  const runtime = await open(page, {
    runs: [{ ...run, status: 'paused', controls: { ...run.controls, pause: false, resume: true } }],
  });
  await workflowRow(page).tap();
  await sheet(page).getByRole('button', { name: 'Ship it?' }).tap();
  await button(sheet(page), 'Continue').tap();
  await sheet(page).getByRole('textbox').fill('Looks good');
  await button(sheet(page), 'Continue').tap();
  await expect(sheet(page)).toHaveCount(0);
  expect(runtime.requests.filter(({ path }) => path.endsWith('/advance'))).toHaveLength(1);

  // The answer is spent: a later change to the run must not close a sheet opened since.
  await workflowRow(page).tap();
  await expect(sheet(page)).toBeVisible();
  runtime.setRuns([{ ...run, status: 'running', current: null }]);
  await expect(sheet(page)).toContainText('Driving');
  await page.waitForTimeout(400);
  await expect(sheet(page)).toBeVisible();
});

test('an empty multiple choice keeps its options beside the error', async ({ page }) => {
  await open(page, {
    runs: [
      waitingRun(SHELL_SURFACE, [
        {
          kind: 'multi-select',
          key: 'keep',
          label: 'Which ones stay?',
          required: true,
          options: [
            { value: 'x', label: 'Xray' },
            { value: 'y', label: 'Yank' },
          ],
        },
      ]),
    ],
  });
  await workflowRow(page).tap();
  await button(sheet(page), 'Continue').tap();
  await expect(sheet(page)).toContainText('Answer this before continuing.');
  await sheet(page).getByRole('button', { name: /Xray/ }).tap();
  await expect(sheet(page)).not.toContainText('Answer this before continuing.');
  await button(sheet(page), 'Continue').tap();
  await expect(sheet(page)).toHaveCount(0);
});

test('closing the sheet drops an unconfirmed cancel', async ({ page }) => {
  await open(page, { runs: [waitingRun(SHELL_SURFACE)] });
  await workflowRow(page).tap();
  await button(sheet(page), 'Cancel').tap();
  await expect(button(sheet(page), 'Cancel workflow')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(sheet(page)).toHaveCount(0);
  await workflowRow(page).tap();
  await expect(sheet(page)).toContainText('Ship it?');
  await expect(button(sheet(page), 'Cancel workflow')).toHaveCount(0);
});

test('five workflow actions fit a narrow phone', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  const run = waitingRun(SHELL_SURFACE);
  await open(page, {
    runs: [
      {
        ...run,
        status: 'failed',
        current: null,
        controls: { pause: false, resume: false, retry: true, cancel: true, dismiss: true },
      },
    ],
  });
  await workflowRow(page).tap();
  for (const name of ['Retry', 'Cancel', 'Dismiss', 'Inspect', 'Log']) {
    const action = button(sheet(page), name);
    await expect(action).toBeVisible();
    expect(await action.evaluate((node) => node.scrollWidth - node.clientWidth)).toBe(0);
  }
});

test('with the keyboard up, a tall sheet stays below the status bar', async ({ page }) => {
  const size = PHONE_SIZES.find(({ top }) => top > 0)!;
  const run = waitingRun(SHELL_SURFACE, [
    { kind: 'text', key: 'note', label: 'Anything to add?', required: false },
  ]);
  await openWithSafeAreas(page, size, {
    runs: [
      {
        ...run,
        uiFeedback: { kind: 'info', phase: 'Review', message: 'A long finding. '.repeat(80) },
      },
    ],
  });
  await workflowRow(page).tap();
  await sheet(page).getByRole('textbox').tap();
  await page.setViewportSize({ width: size.width, height: 480 });
  // Full height only once the keyboard is recognised, so this cannot pass on the closed-keyboard cap.
  await expect
    .poll(async () => Math.round((await sheet(page).boundingBox())!.height))
    .toBe(480 - size.top);
  expect((await sheet(page).boundingBox())!.y).toBeGreaterThanOrEqual(size.top - 0.5);
  await expect(button(sheet(page), 'Continue')).toBeInViewport({ ratio: 1 });
});

test('Android back closes what is open, one layer at a time', async ({ page }) => {
  // Chromium's desktop build has no back gesture, so the test plays it through the same API.
  await page.addInitScript(() => {
    const live: { onclose: (() => void) | null }[] = [];
    class Watcher extends EventTarget {
      onclose: (() => void) | null = null;
      constructor() {
        super();
        live.push(this);
      }
      close() {
        if (!live.includes(this)) return;
        live.splice(live.indexOf(this), 1);
        this.dispatchEvent(new Event('close'));
        this.onclose?.();
      }
      requestClose() {
        this.close();
      }
      destroy() {
        const index = live.indexOf(this);
        if (index >= 0) live.splice(index, 1);
      }
    }
    Object.assign(window, {
      CloseWatcher: Watcher,
      back: () => (live.at(-1) as Watcher | undefined)?.close(),
    });
  });
  await open(page, { runs: [waitingRun(REVIEW_SURFACE)] });
  const back = () => page.evaluate(() => (window as unknown as { back: () => void }).back());
  const historyLength = await page.evaluate(() => history.length);

  await button(page, /Open sidebar/).tap();
  await button(sidebar(page), 'Actions for Notes').tap();
  await expect(sheet(page)).toBeVisible();
  await back();
  await expect(sheet(page)).toHaveCount(0);
  await expect(sidebar(page)).toBeVisible();
  await back();
  await expect(sidebar(page)).toHaveCount(0);

  // The Commands drawer goes from a log to its list, then closes.
  const drawer = page.getByRole('dialog', { name: 'Commands' });
  await button(page, /Open sidebar/).tap();
  await button(sidebar(page), 'Commands').tap();
  await drawer.getByText('dev', { exact: true }).tap();
  await expect(button(drawer, 'Back')).toBeVisible();
  await back();
  await expect(drawer.getByText('typecheck')).toBeVisible();
  await back();
  await expect(drawer).toHaveCount(0);

  const palette = page.locator('.fixed > .h-fit');
  await button(page, 'Search and run commands').tap();
  await expect(palette).toBeVisible();
  await back();
  await expect(palette).toHaveCount(0);

  await button(page, /Open sidebar/).tap();
  await sidebar(page).getByText('Review workflow').tap();
  await workflowRow(page).tap();
  await expect(sheet(page)).toBeVisible();
  await back();
  await expect(sheet(page)).toHaveCount(0);
  await workflowRow(page).tap();
  await button(sheet(page), 'Inspect').tap();
  await expect(sheet(page)).toHaveCount(0);
  const inspector = page.getByRole('dialog', { name: /release-check/ });
  await expect(inspector).toBeVisible();
  await back();
  await expect(inspector).toHaveCount(0);
  expect(await page.evaluate(() => history.length)).toBe(historyLength);
});

test('the palette fits the visible height and backs out by touch', async ({ page }) => {
  await open(page);
  await button(page, 'Search and run commands').tap();
  await expect(page.locator('input:focus')).toBeVisible();
  // The keyboard takes the lower half of the screen.
  await page.setViewportSize({ width: 390, height: 420 });
  const results = page.getByRole('button', { name: 'Add project' }).first();
  await expect(results).toBeVisible();
  const bottom = await page
    .locator('.fixed > .h-fit')
    .evaluate((node) => node.getBoundingClientRect().bottom);
  expect(bottom).toBeLessThanOrEqual(420);
  await results.tap();
  const back = page.locator('.fixed > .h-fit').getByRole('button', { name: 'Back' });
  await back.tap();
  await expect(back).toHaveCount(0);
  await page.locator('.fixed.backdrop-blur-sm').tap({ position: { x: 4, y: 412 } });
  await expect(page.locator('input:focus')).toHaveCount(0);

  // The full list leaves no scrim to tap, so the palette carries its own way out.
  const palette = page.locator('.fixed > .h-fit');
  await button(page, 'Search and run commands').tap();
  await button(palette, 'Close').tap();
  await expect(palette).toHaveCount(0);
  await button(page, 'Search and run commands').tap();
  await page.getByRole('button', { name: 'Add project' }).first().tap();
  await button(palette, 'Close').tap();
  await expect(palette).toHaveCount(0);
});

for (const size of PHONE_SIZES) {
  const name = `${size.width} × ${size.height}`;

  test(`${name}: the shell and its layers clear the cut-outs`, async ({ page }) => {
    const { expectClear } = await openWithSafeAreas(page, size, {
      runs: [waitingRun(REVIEW_SURFACE)],
    });
    await expectClear(button(page, /Open sidebar/));
    await expectClear(button(page, 'Pane actions'));
    await expectClear(activePane(page));

    await button(page, 'Pane actions').tap();
    await expectClear(sheet(page).getByRole('menuitem').first());
    await expectClear(sheet(page).getByRole('menuitem').last());
    await page.keyboard.press('Escape');
    await expect(sheet(page)).toHaveCount(0);

    await button(page, /Open sidebar/).tap();
    await expectClear(button(sidebar(page), 'Add project'));
    await expectClear(button(sidebar(page), 'Commands'));
    await button(sidebar(page), 'Commands').tap();
    const drawer = page.getByRole('dialog', { name: 'Commands' });
    await expectClear(button(drawer, 'Close'));
    await drawer.getByText('dev', { exact: true }).tap();
    await expectClear(drawer.locator('.isagi-xterm').first());
    await button(drawer, 'Close').tap();
    await expect(drawer).toHaveCount(0);

    await button(page, 'Search and run commands').tap();
    await expectClear(page.locator('.fixed > .h-fit'));
    await page.keyboard.press('Escape');

    await button(page, /Open sidebar/).tap();
    await sidebar(page).getByText('Review workflow').tap();
    await expectClear(workflowRow(page));
    await workflowRow(page).tap();
    await expectClear(button(sheet(page), 'Continue'));
    await button(sheet(page), 'Inspect').tap();
    const inspector = page.getByRole('dialog', { name: /release-check/ });
    await expectClear(inspector);
    await button(inspector, 'Close inspector').tap();
    await expect(inspector).toHaveCount(0);
    await expectClear(workflowRow(page));
  });

  test(`${name}: the composer's menus stay inside the pane`, async ({ page }) => {
    for (const emptyChat of [false, true]) {
      const { expectClear } = await openWithSafeAreas(page, size, { emptyChat });
      const pane = (await activePane(page).boundingBox())!;
      for (const pill of ['.model-pill', '.mode-pill', '.ctx-pill']) {
        await activePane(page).locator(pill).tap();
        const menu = activePane(page).locator('.ctrl-pop.open');
        await expectClear(menu);
        expect((await menu.boundingBox())!.y).toBeGreaterThanOrEqual(pane.y);
        await page.keyboard.press('Escape');
        await expect(menu).toHaveCount(0);
      }
      await activePane(page).locator('textarea, [contenteditable="true"]').first().tap();
      await page.keyboard.type('/');
      await expectClear(activePane(page).locator('.slash-pop.open'));
      // A draft outlives the reload this loop makes.
      await page.keyboard.press('Backspace');
      await page.waitForTimeout(400);
      await page.unrouteAll({ behavior: 'ignoreErrors' });
    }
  });

  test(`${name}: the browser's panels and a toast clear the cut-outs, with no tooltips`, async ({
    page,
  }) => {
    const { runtime, expectClear } = await openWithSafeAreas(page, size, {
      activePaneId: BROWSER,
      browserDevice: true,
    });
    const pane = activePane(page);
    await expectClear(pane.locator('[data-floating-panels]'));
    await button(page, 'Pane actions').tap();
    const last = page.getByRole('menuitem', { name: 'Delete pane' });
    await last.scrollIntoViewIfNeeded();
    await expectClear(last);
    await page.keyboard.press('Escape');

    await button(pane, 'Reload').tap();
    await page.waitForTimeout(400);
    await expect(page.locator('[data-tooltip]')).toHaveCount(0);

    runtime.refuse('PUT /workspace/active-context', 'internal_error');
    await button(page, 'Open sidebar').tap();
    await sidebar(page).getByText('feat/mobile-shell').tap();
    await expectClear(page.locator('[aria-live="polite"] .pointer-events-auto').first());
  });
}

test('the editor loads, and leaves by the header', async ({ page }) => {
  await open(page, { editor: true });
  await button(page, 'Open sidebar').tap();
  await sidebar(page).getByText('Notes').tap();
  await expect(title(page)).toHaveText('Editor');
  await expect(sidebar(page)).toHaveCount(0);
  const field = page.frameLocator('iframe').getByLabel('Editor');
  await field.tap();
  await expect(field).toBeFocused();
  await button(page, 'Open sidebar').tap();
  await sidebar(page).getByText('Mobile shell').tap();
  await expect(title(page)).toHaveText('Plan the shell');
});
