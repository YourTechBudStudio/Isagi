import { mkdirSync } from 'node:fs';

import { expect, test, type CDPSession, type Locator, type Page } from '@playwright/test';

import {
  BROWSER,
  CHAT,
  installPhoneRuntime,
  type PhoneRuntime,
  type PhoneRuntimeOptions,
} from './support/phone-runtime.js';

/**
 * A browser pane under a thumb on the production App: the page it asks for, what fingers do to the
 * view and to the page, and when the phone's keyboard may open.
 */

const activePane = (page: Page) => page.locator('[data-pane-slot="active"]');
const button = (within: Page | Locator, name: string) =>
  within.getByRole('button', { name, exact: true });
const canvas = (page: Page) => activePane(page).locator('[data-browser-canvas]');
const address = (page: Page) => activePane(page).locator('[data-browser-address-input]');
const zoomOf = async (page: Page) => Number(await canvas(page).getAttribute('data-browser-zoom'));

async function openPage(page: Page, options: PhoneRuntimeOptions = {}) {
  const runtime = await installPhoneRuntime(page, { activePaneId: BROWSER, ...options });
  await page.goto('./');
  await expect(address(page)).toBeVisible();
  await expect.poll(() => zoomOf(page)).toBeGreaterThan(0);
  await expect.poll(() => sent(runtime, 'resize').length).toBeGreaterThan(0);
  await page.waitForTimeout(400);
  return runtime;
}

const sent = (runtime: PhoneRuntime, type: string) =>
  runtime.browserMessages
    .filter(({ paneId, message }) => paneId === BROWSER && message.type === type)
    .map(({ message }) => message);
const clicks = (runtime: PhoneRuntime) =>
  sent(runtime, 'mouse').filter((message) => message.action === 'down');

interface Spot {
  readonly x: number;
  readonly y: number;
}

/** Fingers, in real touch events at their own pace. */
async function fingers(page: Page) {
  const cdp: CDPSession = await page.context().newCDPSession(page);
  const send = (type: string, points: readonly Spot[], timestamp?: number) =>
    cdp.send('Input.dispatchTouchEvent', {
      type: type as 'touchStart',
      ...(timestamp === undefined ? {} : { timestamp }),
      touchPoints: points.map((point, id) => ({ ...point, id })),
    });
  const move = async (
    from: readonly Spot[],
    to: readonly Spot[],
    { stepMs = 8, rest = false } = {},
  ) => {
    const start = Date.now() / 1_000;
    const at = (step: number) => start + (step * stepMs) / 1_000;
    await send('touchStart', from, at(0));
    for (let step = 1; step <= 8; step += 1) {
      const points = from.map((point, index) => ({
        x: point.x + ((to[index]!.x - point.x) * step) / 8,
        y: point.y + ((to[index]!.y - point.y) * step) / 8,
      }));
      await send('touchMove', points, at(step));
    }
    await send('touchEnd', [], at(rest ? 40 : 8.5));
  };
  const tap = async (at: Spot) => {
    await send('touchStart', [at]);
    await send('touchEnd', []);
  };
  return { move, tap };
}

/** Where a point of the page is on the screen. */
async function onScreen(page: Page, spot: Spot): Promise<Spot> {
  const box = (await canvas(page).boundingBox())!;
  const zoom = await zoomOf(page);
  return { x: box.x + spot.x * zoom, y: box.y + spot.y * zoom };
}

const focused = (page: Page) =>
  page.evaluate(() => {
    const element = document.activeElement;
    if (element?.matches('[data-browser-password-input]')) return 'password';
    if (element?.matches('[data-browser-input]')) return 'page';
    if (element?.matches('[data-browser-address-input]')) return 'address';
    return 'nothing';
  });

const field = (change: Record<string, unknown> = {}) => ({
  type: 'pageFocus',
  focus: { kind: 'field', password: false, x: 900, y: 700, width: 200, height: 30, ...change },
});
const nothing = { type: 'pageFocus', focus: null };
/** What the phone's keyboard does to the screen. */
const keyboard = (page: Page, open: boolean) =>
  page.setViewportSize({ width: 390, height: open ? 500 : 844 });

test('asks for a desktop page, shows all of it, and frames it no larger than it is seen', async ({
  page,
}) => {
  const runtime = await openPage(page);
  expect(sent(runtime, 'resize').at(-1)).toMatchObject({ width: 1_280, height: 800 });
  // The first frames are asked for with the stream itself.
  const stream = new URL(runtime.browserStreamUrls.at(-1)!).searchParams;
  expect([stream.get('maxWidth'), stream.get('maxHeight')]).toEqual(['1280', '800']);
  expect(sent(runtime, 'frameCap')).toEqual([]);
  const box = (await canvas(page).boundingBox())!;
  expect(box.width).toBeCloseTo(390, 0);
  expect(box.x).toBeCloseTo(0, 0);
  // No desktop toolbar or device controls.
  await expect(activePane(page).locator('[data-browser-toolbar]')).toHaveCount(0);

  await page.setViewportSize({ width: 844, height: 390 });
  await expect
    .poll(async () => {
      const wide = (await canvas(page).boundingBox())!;
      const panels = (await activePane(page).locator('[data-floating-panels]').boundingBox())!;
      return wide.y >= 0 && wide.y + wide.height <= panels.y && wide.width < 844;
    })
    .toBe(true);
  expect(new Set(sent(runtime, 'resize').map(({ width }) => width))).toEqual(new Set([1_280]));
});

test('respects a device the desktop left on, without enlarging it', async ({ page }) => {
  await page.setViewportSize({ width: 430, height: 1_100 });
  await openPage(page, { browserDevice: true });
  expect(await zoomOf(page)).toBe(1);
  expect((await canvas(page).boundingBox())!.width).toBeCloseTo(390, 0);
});

test('a tap clicks where the finger is at any zoom, and never raises the keyboard', async ({
  page,
}) => {
  const runtime = await openPage(page);
  const hand = await fingers(page);
  const spot = { x: 640, y: 300 };
  const expectClick = async (count: number) => {
    await expect.poll(() => clicks(runtime).length).toBe(count);
    const click = clicks(runtime).at(-1)!;
    expect(Math.abs((click.x as number) - spot.x)).toBeLessThan(3);
    expect(Math.abs((click.y as number) - spot.y)).toBeLessThan(3);
    expect(click.clickCount).toBe(1);
  };
  await hand.tap(await onScreen(page, spot));
  await expectClick(1);

  await hand.tap(await onScreen(page, spot));
  await hand.tap(await onScreen(page, spot));
  await expect.poll(() => zoomOf(page)).toBeCloseTo(0.8, 2);
  await page.waitForTimeout(400);
  expect(clicks(runtime)).toHaveLength(1);
  await hand.tap(await onScreen(page, spot));
  await expectClick(2);

  const centre = await onScreen(page, spot);
  await hand.move(
    [
      { x: centre.x - 30, y: centre.y },
      { x: centre.x + 30, y: centre.y },
    ],
    [
      { x: centre.x - 60, y: centre.y },
      { x: centre.x + 60, y: centre.y },
    ],
  );
  await expect.poll(() => zoomOf(page)).toBeCloseTo(1.6, 1);
  await hand.tap(await onScreen(page, spot));
  await expectClick(3);
  expect(await focused(page)).toBe('nothing');
});

test('pinching zooms around the fingers, asks for sharper frames once settled, and a double-tap goes back', async ({
  page,
}) => {
  const runtime = await openPage(page);
  const hand = await fingers(page);
  const middle = { x: 195, y: 400 };
  await hand.move(
    [
      { x: middle.x - 20, y: middle.y },
      { x: middle.x + 20, y: middle.y },
    ],
    [
      { x: middle.x - 190, y: middle.y },
      { x: middle.x + 190, y: middle.y },
    ],
  );
  await expect.poll(() => zoomOf(page)).toBe(2);
  await expect
    .poll(() => sent(runtime, 'frameCap').at(-1))
    .toMatchObject({ maxWidth: 2_560, maxHeight: 1_600 });
  // The phone's own zoom stays out of it, and so does the page's size.
  expect(await page.evaluate(() => window.visualViewport!.scale)).toBe(1);
  expect(sent(runtime, 'resize').at(-1)).toMatchObject({ width: 1_280 });
  expect(clicks(runtime)).toHaveLength(0);

  await hand.tap(middle);
  await hand.tap(middle);
  await expect.poll(() => zoomOf(page)).toBeCloseTo(390 / 1_280, 2);
  await expect.poll(() => sent(runtime, 'frameCap').at(-1)).toMatchObject({ maxWidth: 1_280 });
});

test('a drag scrolls the whole page and glides; zoomed in, it moves the view first', async ({
  page,
}) => {
  const runtime = await openPage(page);
  const hand = await fingers(page);
  const scrolled = () =>
    sent(runtime, 'wheel').reduce((sum, message) => sum + (message.deltaY as number), 0);
  await hand.move([{ x: 200, y: 400 }], [{ x: 200, y: 340 }], { stepMs: 16 });
  const zoom = await zoomOf(page);
  await expect.poll(scrolled).toBeGreaterThan(60 / zoom + 20);
  const wheel = sent(runtime, 'wheel').at(-1)!;
  expect(wheel.deltaX).toBe(0);
  await page.waitForTimeout(1_500);

  await hand.tap({ x: 200, y: 400 });
  await hand.tap({ x: 200, y: 400 });
  await expect.poll(() => zoomOf(page)).toBeCloseTo(0.8, 2);
  await page.waitForTimeout(400);
  runtime.browserMessages.length = 0;
  const before = (await canvas(page).boundingBox())!;
  await hand.move([{ x: 200, y: 400 }], [{ x: 150, y: 400 }], { rest: true });
  const after = (await canvas(page).boundingBox())!;
  expect(after.x).toBeCloseTo(before.x - 50, 0);
  expect(after.width).toBeCloseTo(before.width, 0);
  expect(clicks(runtime)).toHaveLength(0);
});

test('the view survives a pane switch', async ({ page }) => {
  await openPage(page);
  const hand = await fingers(page);
  await hand.tap({ x: 200, y: 400 });
  await hand.tap({ x: 200, y: 400 });
  await expect.poll(() => zoomOf(page)).toBeCloseTo(0.8, 2);
  await page.waitForTimeout(400);
  const before = (await canvas(page).boundingBox())!;
  await page.locator('[data-pane-title]').or(button(page, 'Docs, pane 3 of 3. Switch pane')).tap();
  await page.getByText('Plan the shell').last().tap();
  await expect(activePane(page)).toHaveAttribute('data-pane-id', String(CHAT));
  await button(page, 'Plan the shell, pane 1 of 3. Switch pane').tap();
  await page.getByRole('dialog').getByText('Docs').tap();
  await expect(activePane(page)).toHaveAttribute('data-pane-id', String(BROWSER));
  await expect.poll(async () => (await canvas(page).boundingBox())!.x).toBeCloseTo(before.x, 0);
  expect((await canvas(page).boundingBox())!.y).toBeCloseTo(before.y, 0);
});

test('coming back to the page claims its size, which a desktop may have taken', async ({
  page,
}) => {
  const runtime = await openPage(page);
  await button(page, 'Docs, pane 3 of 3. Switch pane').tap();
  await page.getByText('Plan the shell').last().tap();
  await expect.poll(() => sent(runtime, 'pause').length).toBeGreaterThan(0);
  runtime.browserMessages.length = 0;
  await button(page, 'Plan the shell, pane 1 of 3. Switch pane').tap();
  await page.getByRole('dialog').getByText('Docs').tap();
  await expect.poll(() => sent(runtime, 'resize').length).toBeGreaterThan(0);
  const order = runtime.browserMessages
    .filter(({ paneId }) => paneId === BROWSER)
    .map(({ message }) => message.type);
  expect(order.indexOf('resume')).toBeGreaterThanOrEqual(0);
  expect(order.lastIndexOf('resize')).toBeGreaterThan(order.indexOf('resume'));
  expect(sent(runtime, 'resize').at(-1)).toMatchObject({ width: 1_280, height: 800 });
});

test('a tap that focuses a field opens the keyboard on it, and closing it goes back', async ({
  page,
}) => {
  const runtime = await openPage(page);
  const hand = await fingers(page);
  await hand.tap(await onScreen(page, { x: 950, y: 710 }));
  await expect.poll(() => clicks(runtime).length).toBe(1);
  expect(await focused(page)).toBe('nothing');
  runtime.browserSays(BROWSER, field());
  await expect.poll(() => focused(page)).toBe('page');
  await keyboard(page, true);
  const seen = async () => {
    const corner = await onScreen(page, { x: 900, y: 700 });
    const end = await onScreen(page, { x: 1_100, y: 730 });
    const panels = (await activePane(page).locator('[data-floating-panels]').boundingBox())!;
    return corner.x >= 0 && end.x <= 390 && corner.y > 50 && end.y < panels.y;
  };
  await expect.poll(seen).toBe(true);
  expect(await zoomOf(page)).toBeGreaterThan(0.7);
  expect(sent(runtime, 'resize').every(({ height }) => height === 800)).toBe(true);
  await expect(button(activePane(page), 'Open keyboard')).toHaveCount(0);

  // Put away by the user: the view returns, and the button and another tap both bring it back.
  await keyboard(page, false);
  await expect.poll(() => zoomOf(page)).toBeCloseTo(390 / 1_280, 2);
  await page.evaluate(() => {
    const log: string[] = [];
    (window as unknown as { focusLog: string[] }).focusLog = log;
    const input = document.activeElement!;
    for (const type of ['blur', 'focus']) input.addEventListener(type, () => log.push(type));
  });
  const focusLog = () =>
    page.evaluate(() => (window as unknown as { focusLog: string[] }).focusLog.splice(0));
  await button(activePane(page), 'Open keyboard').tap();
  expect(await focusLog()).toEqual(['blur', 'focus']);
  await page.waitForTimeout(400);
  await hand.tap(await onScreen(page, { x: 950, y: 710 }));
  await expect.poll(focusLog).toEqual(['blur', 'focus']);

  // The page lets go of the field.
  await keyboard(page, true);
  runtime.browserSays(BROWSER, nothing);
  await expect.poll(() => focused(page)).toBe('nothing');
});

test("a page's own focus only offers the keyboard, and so does another site's frame", async ({
  page,
}) => {
  const runtime = await openPage(page);
  const hand = await fingers(page);
  const offer = button(activePane(page), 'Open keyboard');
  await expect(offer).toHaveCount(0);
  runtime.browserSays(BROWSER, field());
  await expect(offer).toBeVisible();
  expect(await focused(page)).toBe('nothing');
  runtime.browserSays(BROWSER, nothing);
  await expect(offer).toHaveCount(0);

  await hand.tap(await onScreen(page, { x: 300, y: 300 }));
  await expect.poll(() => clicks(runtime).length).toBe(1);
  runtime.browserSays(BROWSER, {
    type: 'pageFocus',
    focus: { kind: 'frame', x: 0, y: 0, width: 900, height: 600 },
  });
  await expect(offer).toBeVisible();
  expect(await focused(page)).toBe('nothing');
  await offer.tap();
  expect(await focused(page)).toBe('page');

  // A tap is good for one answer.
  runtime.browserSays(BROWSER, nothing);
  await expect.poll(() => focused(page)).toBe('nothing');
  await hand.tap(await onScreen(page, { x: 300, y: 300 }));
  await expect.poll(() => clicks(runtime).length).toBe(2);
  runtime.browserSays(BROWSER, field());
  await expect.poll(() => focused(page)).toBe('page');
  runtime.browserSays(BROWSER, nothing);
  await expect.poll(() => focused(page)).toBe('nothing');
  runtime.browserSays(BROWSER, field());
  await page.waitForTimeout(300);
  expect(await focused(page)).toBe('nothing');
});

test("the phone's keyboard types, corrects and deletes, and passwords use a password field", async ({
  page,
}) => {
  const runtime = await openPage(page);
  /** What the page's field would hold. */
  const typed = () => {
    let text = '';
    for (const { paneId, message } of runtime.browserMessages) {
      if (paneId !== BROWSER) continue;
      if (message.type === 'insertText') text += message.text as string;
      if (message.type !== 'key' || message.action !== 'down') continue;
      if (message.key === 'Backspace') text = text.slice(0, -1);
      else text += (message.text as string | undefined) ?? '';
    }
    return text;
  };
  runtime.browserSays(BROWSER, field());
  await button(activePane(page), 'Open keyboard').tap();
  const ime = await page.context().newCDPSession(page);
  const compose = (text: string) =>
    ime.send('Input.imeSetComposition', {
      text,
      selectionStart: text.length,
      selectionEnd: text.length,
    });
  await compose('t');
  await compose('te');
  await compose('teh');
  await expect.poll(typed).toBe('teh');
  // The keyboard corrects the word as it commits it.
  await ime.send('Input.insertText', { text: 'the ' });
  await expect.poll(typed).toBe('the ');
  await page.keyboard.press('Backspace');
  await expect.poll(typed).toBe('the');

  runtime.browserMessages.length = 0;
  runtime.browserSays(BROWSER, field({ password: true }));
  await expect.poll(() => focused(page)).toBe('password');
  await ime.send('Input.insertText', { text: 'made-up' });
  await expect.poll(typed).toBe('made-up');
  runtime.browserSays(BROWSER, field());
  await expect.poll(() => focused(page)).toBe('page');
});

test('the address edits in place, submits, and lets go of the keyboard', async ({ page }) => {
  const runtime = await openPage(page);
  await address(page).tap();
  await expect(address(page)).toBeFocused();
  await expect
    .poll(() =>
      address(page).evaluate(
        (input: HTMLInputElement) => (input.selectionEnd ?? 0) - (input.selectionStart ?? 0),
      ),
    )
    .toBeGreaterThan(5);
  // The page keeps its size and its starting view behind the keyboard.
  const zoom = await zoomOf(page);
  await keyboard(page, true);
  await page.waitForTimeout(200);
  expect(await zoomOf(page)).toBeCloseTo(zoom, 3);
  await address(page).fill('example.com');
  await page.keyboard.press('Enter');
  await expect
    .poll(() => runtime.requests.find(({ path }) => path.endsWith('/navigate'))?.body)
    .toEqual({ url: 'example.com' });
  await expect.poll(() => focused(page)).toBe('nothing');
});

test('the rest of the browser is in the header sheet, without the desktop tools', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const runtime = await openPage(page, { browserPage: { canGoBack: true, canGoForward: true } });
  await button(activePane(page), 'Back').tap();
  await button(activePane(page), 'Reload').tap();
  const choose = async (name: string) => {
    await button(page, 'Pane actions').tap();
    await page.getByRole('menuitem', { name, exact: true }).tap();
    await expect(page.getByRole('menuitem')).toHaveCount(0);
  };
  await choose('Forward');
  await choose('Hard reload');
  await choose('Copy URL');
  await expect(page.getByText('Copied', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain('localhost:3000');
  const asked = runtime.requests.map(({ path }) => path.split('/').at(-1));
  for (const action of ['back', 'reload', 'forward']) expect(asked).toContain(action);

  await button(page, 'Pane actions').tap();
  await expect(page.getByRole('menuitem', { name: 'Delete pane' })).toBeVisible();
  for (const name of ['DevTools', 'Device size'])
    await expect(page.getByRole('menuitem', { name })).toHaveCount(0);
});

const LEASED = { mode: 'agent', leaseExpiresAt: '2027-01-01T00:00:00.000Z' };

test('an agent in control can be watched and zoomed, but not touched, until control is taken', async ({
  page,
}) => {
  const runtime = await openPage(page);
  const touch = await fingers(page);
  runtime.browserSays(BROWSER, field());
  await expect(button(activePane(page), 'Open keyboard')).toBeVisible();
  runtime.setBrowserControl(LEASED);
  await expect(activePane(page).getByText('Agent in control')).toBeVisible();
  // None of these would work, so their room goes to who is in control.
  await expect(address(page)).toHaveCount(0);
  await expect(button(activePane(page), 'Open keyboard')).toHaveCount(0);

  // The cursor is where the agent is, at its own size on a page drawn at under a third of it.
  runtime.browserSays(BROWSER, {
    type: 'agentCursor',
    visible: true,
    x: 640,
    y: 400,
    action: 'move',
    button: null,
    clickSeq: 0,
  });
  const arrow = activePane(page).locator('[data-browser-agent-cursor-tip] svg');
  const middle = await onScreen(page, { x: 640, y: 400 });
  await expect
    .poll(async () => {
      const box = (await arrow.boundingBox())!;
      return Math.hypot(box.x + 2 - middle.x, box.y + 2 - middle.y) < 3 && Math.round(box.width);
    })
    .toBe(24);

  const before = runtime.browserMessages.length;
  const fit = await zoomOf(page);
  await touch.move(
    [
      { x: middle.x - 40, y: middle.y },
      { x: middle.x + 40, y: middle.y },
    ],
    [
      { x: middle.x - 120, y: middle.y },
      { x: middle.x + 120, y: middle.y },
    ],
  );
  await expect.poll(() => zoomOf(page)).toBeGreaterThan(fit * 1.5);
  await touch.move([middle], [{ x: middle.x, y: middle.y - 150 }], { rest: true });
  await page.waitForTimeout(400);
  await touch.tap(middle);
  const offer = activePane(page).locator('[data-browser-control-offer]');
  await expect(offer).toBeVisible();
  const input = ['mouse', 'wheel', 'key', 'insertText'];
  expect(
    runtime.browserMessages
      .slice(before)
      .filter(({ message }) => input.includes(message.type as string)),
  ).toEqual([]);

  await button(offer, 'Take control').tap();
  await expect(address(page)).toBeVisible();
  await expect(offer).toHaveCount(0);
  await touch.tap(middle);
  await expect.poll(() => clicks(runtime).length).toBe(1);

  await button(page, 'Pane actions').tap();
  await page.getByRole('menuitem', { name: 'Release control', exact: true }).tap();
  await expect
    .poll(() => runtime.requests.map(({ path }) => path.split('/').slice(-2).join('/')))
    .toEqual(expect.arrayContaining(['control/take', 'control/release']));
});

test("an agent's request for control can be answered with a thumb", async ({ page }) => {
  const runtime = await openPage(page);
  runtime.setBrowserControl({
    mode: 'human',
    pendingRequest: {
      requestId: 'ask-1',
      requestedAt: '2027-01-01T00:00:00.000Z',
      expiresAt: '2027-01-01T00:01:00.000Z',
    },
  });
  const request = activePane(page).getByRole('region', { name: 'Control request' });
  await expect(request).toBeVisible();
  await page.waitForTimeout(400);
  const box = (await request.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(390);
  expect((await button(request, 'Keep control').boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await button(request, 'Keep control').tap();
  await expect
    .poll(() => runtime.requests.some(({ path }) => path.endsWith('/requests/ask-1/respond')))
    .toBe(true);
});

test('prompts stay readable, on screen and above the panels', async ({ page }) => {
  const runtime = await openPage(page);
  const clear = async (target: Locator) => {
    await expect(target).toBeVisible();
    const box = (await target.boundingBox())!;
    const panels = (await activePane(page).locator('[data-floating-panels]').boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    expect(box.y + box.height).toBeLessThanOrEqual(panels.y);
  };
  runtime.browserSays(BROWSER, {
    type: 'selectMenu',
    selectId: 's',
    x: 1_100,
    y: 700,
    width: 120,
    height: 30,
    selectedIndex: 0,
    options: Array.from({ length: 12 }, (_, index) => ({
      label: `Option ${index}`,
      disabled: false,
    })),
  });
  await clear(page.getByRole('listbox'));
  expect((await page.getByRole('option').first().boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await page.getByRole('option', { name: 'Option 1', exact: true }).tap();
  await expect.poll(() => sent(runtime, 'selectReply')).toMatchObject([{ index: 1 }]);

  runtime.browserSays(BROWSER, {
    type: 'fileChooser',
    chooserId: 'c',
    multiple: false,
    accept: [],
  });
  await clear(page.locator('[data-browser-file-chooser]'));
  runtime.browserSays(BROWSER, { type: 'fileChooserClosed', chooserId: 'c' });
  runtime.browserSays(BROWSER, {
    type: 'dialog',
    dialogId: 'd',
    dialogType: 'confirm',
    message: 'Leave the hut?',
    defaultPrompt: '',
  });
  await clear(button(page, 'OK'));
  await button(page, 'OK').tap();
  await expect.poll(() => sent(runtime, 'dialogReply')).toMatchObject([{ accept: true }]);
  expect(await focused(page)).toBe('nothing');
});

// Opt-in, like the other screenshot runs: for looking at, not for comparing.
const SHOTS = process.env.ISAGI_CAPTURE_PHONE_BROWSER_SHOTS;
for (const theme of ['dark', 'light'] as const) {
  for (const size of [
    { name: '390', width: 390, height: 844 },
    { name: 'landscape', width: 844, height: 390 },
  ]) {
    test(`screenshots, ${theme} ${size.name}`, async ({ page, context }) => {
      test.skip(!SHOTS, 'Set ISAGI_CAPTURE_PHONE_BROWSER_SHOTS to a directory.');
      mkdirSync(SHOTS!, { recursive: true });
      const site = await context.newPage();
      await site.setViewportSize({ width: 1_280, height: 800 });
      await site.setContent(`<body style="margin:0;background:#fbfaf7;color:#22302b;font:17px Georgia">
        <nav style="height:76px;display:flex;align-items:center;padding:0 64px;border-bottom:1px solid #e3dfd4"><b style="font-size:24px">Fernway</b></nav>
        <main style="padding:120px 64px"><h1 style="font-size:68px;font-weight:400;margin:0;width:560px">Walk hut to hut, carry half as much.</h1>
        <p>Beds, meals and trail reports for 212 mountain huts.</p>
        <input placeholder="you@example.com" style="position:absolute;left:64px;top:470px;width:300px;height:54px;box-sizing:border-box;padding:0 16px;font-size:16px"></main>`);
      const frame = await site.screenshot({ type: 'jpeg', quality: 80 });
      await site.close();
      await page.setViewportSize(size);
      const runtime = await openPage(page, { theme, browserFrame: frame });
      // The runtime writes the theme into the page it serves, which the fixture's page does not have.
      await page.evaluate((value) => void (document.documentElement.dataset.theme = value), theme);
      await page.waitForTimeout(1_500);
      const shot = (name: string) =>
        page.screenshot({ path: `${SHOTS}/${theme}-${size.name}-${name}.png` });
      await shot('01-page');
      const hand = await fingers(page);
      const spot = await onScreen(page, { x: 200, y: 300 });
      await hand.tap(spot);
      await hand.tap(spot);
      await page.waitForTimeout(700);
      await shot('02-zoomed');
      await hand.tap(await onScreen(page, { x: 200, y: 300 }));
      await page.waitForTimeout(350);
      runtime.browserSays(BROWSER, field({ x: 64, y: 470, width: 300, height: 54 }));
      await page.waitForTimeout(300);
      await page.setViewportSize({ width: size.width, height: size.name === '390' ? 510 : 220 });
      await page.waitForTimeout(700);
      await shot('03-typing');
      await page.setViewportSize(size);
      await page.waitForTimeout(700);
      await shot('04-keyboard-button');
      await address(page).tap();
      await page.waitForTimeout(300);
      await shot('05-address');
      await address(page).blur();
      await button(page, 'Pane actions').tap();
      await page.waitForTimeout(500);
      await shot('06-actions');
      await page.keyboard.press('Escape');
      await page.waitForTimeout(500);
      runtime.browserSays(BROWSER, {
        type: 'dialog',
        dialogId: 'd',
        dialogType: 'confirm',
        message: 'Book this hut?',
        defaultPrompt: '',
      });
      await page.waitForTimeout(400);
      await shot('07-dialog');
    });
  }
}
