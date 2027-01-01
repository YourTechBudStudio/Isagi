/* eslint-disable no-control-regex -- what a terminal is sent starts with ESC */
import { expect, test, type CDPSession, type Locator, type Page } from '@playwright/test';

import {
  AGENT_TERMINAL,
  CHAT,
  installPhoneRuntime,
  SHELL_SURFACE,
  type PhoneRuntime,
  type PhoneRuntimeOptions,
} from './support/phone-runtime.js';

/**
 * A terminal operated by thumb on the production App: what the floating panels send, what fingers on
 * the terminal do, when the keyboard may move, and how the pane comes back from a lost connection.
 */

const SHELL = 621;

/** The sizes a program was given, without repeats of the one it already had. */
const sizes = ({ process }: ReturnType<PhoneRuntime['terminal']>) =>
  process.resizes.filter((size, index, all) => {
    const before = all[index - 1];
    return before?.cols !== size.cols || before.rows !== size.rows;
  });

const activePane = (page: Page) => page.locator('[data-pane-slot="active"]');
const button = (within: Page | Locator, name: string) =>
  within.getByRole('button', { name, exact: true });
const panels = (page: Page) => activePane(page).locator('[data-floating-panels]');
const joystick = (page: Page) => panels(page).locator('[data-joystick]');
const messageBox = (page: Page) => panels(page).getByRole('textbox', { name: 'Message' });
const screen = (page: Page) => activePane(page).locator('.xterm-screen');

async function openAgent(page: Page, options: PhoneRuntimeOptions = {}) {
  const runtime = await installPhoneRuntime(page, { activePaneId: AGENT_TERMINAL, ...options });
  await page.goto('./');
  await expect(panels(page)).toBeVisible();
  return { runtime, terminal: runtime.terminal(AGENT_TERMINAL) };
}

async function openShell(page: Page, options: PhoneRuntimeOptions & { replay?: string } = {}) {
  const runtime = await installPhoneRuntime(page, options);
  runtime.terminal(SHELL).process.replay = options.replay ?? null;
  await page.goto('./');
  await button(page, 'Open sidebar').tap();
  await page.getByRole('dialog', { name: 'Projects' }).getByText('Notes', { exact: true }).tap();
  await expect(page.getByRole('dialog', { name: 'Projects' })).toHaveCount(0);
  await expect(panels(page)).toBeVisible();
  return { runtime, terminal: runtime.terminal(SHELL) };
}

/** One finger, in real touch events. */
async function finger(page: Page) {
  const cdp: CDPSession = await page.context().newCDPSession(page);
  const send = (type: string, point?: { x: number; y: number }, timestamp?: number) =>
    cdp.send('Input.dispatchTouchEvent', {
      type: type as 'touchStart',
      ...(timestamp === undefined ? {} : { timestamp }),
      touchPoints: point ? [{ ...point, id: 1 }] : [],
    });
  return {
    down: (x: number, y: number) => send('touchStart', { x, y }),
    move: (x: number, y: number) => send('touchMove', { x, y }),
    up: () => send('touchEnd'),
    cancel: () => send('touchCancel'),
    drag: async (from: { x: number; y: number }, dy: number, { stepMs = 8 } = {}) => {
      // Stamped with the finger's own pace: a busy machine delivers the events much more slowly.
      const start = Date.now() / 1_000;
      const at = (step: number) => start + (step * stepMs) / 1_000;
      await send('touchStart', from, at(0));
      for (let step = 1; step <= 8; step += 1) {
        await send('touchMove', { x: from.x, y: from.y + (dy * step) / 8 }, at(step));
      }
      await send('touchEnd', undefined, at(8.5));
    },
  };
}

const centre = async (locator: Locator) => {
  const box = (await locator.boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
};

/** Which text field has focus: what the phone's keyboard, if open, is typing into. */
const focused = (page: Page) =>
  page.evaluate(() => {
    const element = document.activeElement;
    if (element?.matches('.xterm-helper-textarea')) return 'terminal';
    if (element?.closest('[data-message-box]')) return 'message';
    return 'nothing';
  });

/** The page goes away for a minute and comes back, without the minute. */
async function absence(page: Page, during: () => unknown = () => {}) {
  const show = (state: 'hidden' | 'visible') =>
    page.evaluate((visibility) => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => visibility,
      });
      if (visibility === 'visible') {
        const now = Date.now.bind(Date);
        Date.now = () => now() + 60_000;
      }
      document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
    }, state);
  await show('hidden');
  await during();
  await show('visible');
}

test('panels sit over terminals only, clear of the last line', async ({ page }) => {
  const { runtime, terminal } = await openAgent(page);
  expect(await panels(page).getByRole('button').allInnerTexts()).toEqual([
    '',
    'esc',
    '^C',
    'tab',
    '⇧tab',
    'ctrl',
    '/',
  ]);
  const clear = async () => {
    const last = (await screen(page).boundingBox())!;
    const top = (await panels(page).boundingBox())!.y;
    return last.y + last.height <= top;
  };
  await expect.poll(clear).toBe(true);
  // Layout settles on one size. It may be sent again, which a program does not notice.
  expect(sizes(terminal)).toHaveLength(1);

  // The chat beside it has none.
  await expect(page.locator(`[data-pane-id="${CHAT}"] [data-floating-panels]`)).toHaveCount(0);

  // Nor does a prompt that stands in for a terminal.
  terminal.error('session_attachment_moved');
  await expect(activePane(page)).toContainText('This session moved elsewhere');
  await expect(panels(page)).toHaveCount(0);
  expect(runtime.terminal(AGENT_TERMINAL).process.claims).toHaveLength(1);
});

test('keys send what the program expects and never move the keyboard', async ({ page }) => {
  const { terminal } = await openAgent(page);
  for (const name of ['Escape', 'Control C', 'Tab', 'Shift Tab', 'Slash']) {
    await button(panels(page), name).tap();
  }
  await expect.poll(terminal.typed).toBe('\x1b\x03\t\x1b[Z/');
  expect(await focused(page)).toBe('nothing');

  // With the keyboard up, a key leaves it up and where it was.
  await screen(page).tap();
  expect(await focused(page)).toBe('terminal');
  await button(panels(page), 'Escape').tap();
  expect(await focused(page)).toBe('terminal');

  // Ctrl holds for the next key, from the phone's keyboard too, and shows that it does.
  terminal.process.input.length = 0;
  const ctrl = button(panels(page), 'Control, for the next key');
  await ctrl.tap();
  await expect(ctrl).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.insertText('r');
  await expect(ctrl).toHaveAttribute('aria-pressed', 'false');
  await page.keyboard.insertText('r');
  await expect.poll(terminal.typed).toBe('\x12r');
});

test('a shell has the extra keys and no Shift Tab', async ({ page }) => {
  const { terminal } = await openShell(page);
  await expect(button(panels(page), 'Shift Tab')).toHaveCount(0);
  for (const name of ['Pipe', 'Tilde', 'Dash', 'Home', 'End']) {
    await button(panels(page), name).scrollIntoViewIfNeeded();
    await button(panels(page), name).tap();
  }
  await expect.poll(terminal.typed).toBe('|~-\x1b[H\x1b[F');
  terminal.output('\x1b[?1h');
  terminal.process.input.length = 0;
  await expect
    .poll(async () => {
      await button(panels(page), 'Home').tap();
      return terminal.typed();
    })
    .toContain('\x1bOH');
});

test('the joystick steps, repeats, and only presses Enter when it is meant', async ({ page }) => {
  const { terminal } = await openAgent(page);
  const touch = await finger(page);
  const { x, y } = await centre(joystick(page));
  const sent = () => terminal.process.input.splice(0).join('');

  await touch.down(x, y);
  await touch.move(x, y + 30);
  await touch.up();
  await expect.poll(() => terminal.process.input.length).toBe(1);
  expect(sent()).toBe('\x1b[B');

  await touch.down(x, y);
  await touch.move(x, y - 30);
  await page.waitForTimeout(800);
  await touch.move(x, y);
  await touch.up();
  const repeated = sent();
  expect(repeated).toMatch(/^(\x1b\[A){3,6}$/);

  await joystick(page).tap();
  await expect.poll(() => terminal.process.input.length).toBe(1);
  expect(sent()).toBe('\r');

  const edge = (await joystick(page).boundingBox())!;
  await touch.down(edge.x + 4, y);
  await touch.up();
  await expect.poll(() => terminal.process.input.length).toBe(1);
  expect(sent()).toBe('\x1b[D');
  expect(await focused(page)).toBe('nothing');
});

for (const [name, interrupt] of [
  ['the touch is cancelled', async ({ touch }) => touch.cancel()],
  [
    'the page hides',
    async ({ page }) =>
      page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
        document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
      }),
  ],
  [
    'the pane changes',
    async ({ runtime }) =>
      runtime.emit('focus_requested', {
        worktreeId: 10,
        surfaceId: SHELL_SURFACE,
        paneId: CHAT,
      }),
  ],
  ['the connection drops', async ({ terminal }) => terminal.drop()],
] as [
  string,
  (input: {
    page: Page;
    touch: Awaited<ReturnType<typeof finger>>;
    runtime: Awaited<ReturnType<typeof openAgent>>['runtime'];
    terminal: Awaited<ReturnType<typeof openAgent>>['terminal'];
  }) => Promise<unknown>,
][]) {
  test(`a held joystick stops when ${name}`, async ({ page }) => {
    const { runtime, terminal } = await openAgent(page);
    terminal.process.claimRefusal = 'session_already_attached';
    const touch = await finger(page);
    const { x, y } = await centre(joystick(page));
    await touch.down(x, y);
    await touch.move(x, y + 30);
    await expect.poll(() => terminal.process.input.length).toBeGreaterThan(2);
    await interrupt({ page, touch, runtime, terminal });
    await page.waitForTimeout(150);
    const stopped = terminal.process.input.length;
    await page.waitForTimeout(600);
    expect(terminal.process.input.length).toBe(stopped);
    if (name !== 'the touch is cancelled') await touch.up();
    await page.waitForTimeout(50);
    expect(terminal.typed()).not.toContain('\r');
  });
}

test('the message box sends a whole message, and keeps what was not sent', async ({ page }) => {
  const { terminal } = await openAgent(page);
  terminal.output('\x1b[?2004h');
  const chat = button(panels(page), 'Write a message');
  await chat.tap();
  await expect(messageBox(page)).toBeVisible();
  expect(await focused(page)).toBe('message');
  await expect(messageBox(page)).toHaveAttribute('placeholder', 'Message Claude Code');

  // It pushes the terminal up, and grows with the message up to a limit.
  const gap = async () => {
    const last = (await screen(page).boundingBox())!;
    const top = (await panels(page).locator('[data-message-box]').boundingBox())!.y;
    return top - (last.y + last.height);
  };
  await expect.poll(gap).toBeGreaterThanOrEqual(0);
  await messageBox(page).fill(Array.from({ length: 14 }, (_, line) => `line ${line}`).join('\n'));
  await expect.poll(async () => (await messageBox(page).boundingBox())!.height).toBe(140);
  await expect.poll(gap).toBeGreaterThanOrEqual(0);

  // Closing keeps the draft; a key pressed meanwhile goes to the program.
  await messageBox(page).fill('first\nsecond');
  await button(panels(page), 'Escape').tap();
  expect(await focused(page)).toBe('message');
  await chat.tap();
  await expect(messageBox(page)).toBeHidden();
  expect(await focused(page)).toBe('nothing');
  await chat.tap();
  await expect(messageBox(page)).toHaveValue('first\nsecond');

  terminal.process.input.length = 0;
  await button(panels(page), 'Send').tap();
  await expect(messageBox(page)).toBeHidden();
  await expect
    .poll(() => terminal.process.input)
    .toEqual(['\x1b[200~first\nsecond\x1b[201~', '\r']);

  // Empty, the same button is Enter.
  await chat.tap();
  await expect(messageBox(page)).toHaveValue('');
  await button(panels(page), 'Enter').tap();
  await expect.poll(() => terminal.process.input.length).toBe(3);
  expect(terminal.process.input[2]).toBe('\r');

  // Tapping the terminal closes it and types there instead.
  await chat.tap();
  await messageBox(page).fill('later');
  await screen(page).tap({ position: { x: 100, y: 60 } });
  await expect(messageBox(page)).toBeHidden();
  expect(await focused(page)).toBe('terminal');
});

test('swiping up on the keys opens the message box without pressing one', async ({ page }) => {
  const { terminal } = await openAgent(page);
  const touch = await finger(page);
  await touch.drag(await centre(button(panels(page), 'Tab')), -60);
  await expect(messageBox(page)).toBeVisible();
  expect(await focused(page)).toBe('message');
  expect(terminal.process.input).toEqual([]);
});

const LONG = Array.from({ length: 200 }, (_, line) => `output line ${line}`).join('\r\n');
const sliderTop = (page: Page) =>
  activePane(page)
    .locator('.xterm .scrollbar.vertical .slider')
    .evaluate((slider) => slider.getBoundingClientRect().top);

test('a drag scrolls output and glides, a touch stops it, and neither focuses', async ({
  page,
}) => {
  const { terminal } = await openShell(page, { replay: LONG });
  const touch = await finger(page);
  const from = { x: 180, y: 300 };
  // A terminal nobody has looked at yet opens at its oldest output.
  const top = await sliderTop(page);
  await touch.drag(from, -200);
  // The finger's own 200 px are about 33 px of scrollbar; the rest is the glide.
  await expect.poll(() => sliderTop(page)).toBeGreaterThan(top + 40);

  await touch.drag(from, -200);
  await touch.down(from.x, from.y);
  await touch.up();
  const held = await sliderTop(page);
  await page.waitForTimeout(200);
  expect(await sliderTop(page)).toBe(held);
  expect(await focused(page)).toBe('nothing');
  expect(terminal.process.input).toEqual([]);

  await screen(page).tap();
  expect(await focused(page)).toBe('terminal');
  // Typing goes to the latest output.
  await page.keyboard.insertText('x');
  await expect.poll(() => sliderTop(page)).toBeGreaterThan(top + 500);
});

test('in a full-screen program a drag does what a wheel does', async ({ page }) => {
  const { terminal } = await openShell(page, { replay: '\x1b[?1049h\x1b[2J\x1b[Hpager' });
  const touch = await finger(page);
  await touch.drag({ x: 180, y: 400 }, -120, { stepMs: 30 });
  await expect.poll(() => terminal.process.input.length).toBeGreaterThan(3);
  await page.waitForTimeout(300);
  expect(terminal.typed()).toMatch(/^(\x1b\[B)+$/);

  // One that tracks the mouse gets wheel reports, and a tap is still a click.
  terminal.process.input.length = 0;
  terminal.output('\x1b[?1000h\x1b[?1006h');
  await page.waitForTimeout(100);
  await touch.drag({ x: 180, y: 300 }, 120, { stepMs: 30 });
  await expect.poll(() => terminal.process.input.length).toBeGreaterThan(3);
  await page.waitForTimeout(300);
  expect(terminal.typed()).toMatch(/^(\x1b\[<64;\d+;\d+M)+$/);
  terminal.process.input.length = 0;
  await screen(page).tap();
  await expect.poll(terminal.typed).toMatch(/^\x1b\[<0;\d+;\d+M\x1b\[<0;\d+;\d+m$/);
});

test('a long-press selects a word, dragging extends it, and Copy copies', async ({ page }) => {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  const { terminal } = await openShell(page, { replay: 'alpha beta/gamma.ts delta\r\n' });
  const touch = await finger(page);
  const box = (await screen(page).boundingBox())!;
  const columns = terminal.process.resizes.at(-1)!.cols;
  const at = (column: number) => box.x + ((column + 0.5) * box.width) / columns;
  const y = box.y + 8;
  const copied = () => page.evaluate(() => navigator.clipboard.readText());

  await touch.down(at(10), y);
  await page.waitForTimeout(600);
  await touch.up();
  await button(page, 'Copy').tap();
  await expect.poll(copied).toBe('beta/gamma.ts');
  await expect(button(page, 'Copy')).toHaveCount(0);

  await touch.down(at(10), y);
  await page.waitForTimeout(600);
  await touch.move(at(15), y);
  await touch.move(at(22), y);
  await touch.up();
  await button(page, 'Copy').tap();
  await expect.poll(copied).toBe('beta/gamma.ts delta');
  expect(await focused(page)).toBe('nothing');

  // A tap elsewhere lets a selection go without opening the keyboard.
  await touch.down(at(2), y);
  await page.waitForTimeout(600);
  await touch.up();
  await expect(button(page, 'Copy')).toBeVisible();
  // The button follows its text: new output carries it out of view, and scrolling back returns it.
  terminal.output(LONG);
  await expect(button(page, 'Copy')).toHaveCount(0);
  await expect(async () => {
    await touch.drag({ x: 180, y: 150 }, 400);
    await expect(button(page, 'Copy')).toBeVisible({ timeout: 800 });
  }).toPass();
  await page.waitForTimeout(500);
  await screen(page).tap({ position: { x: 200, y: 200 } });
  await expect(button(page, 'Copy')).toHaveCount(0);
  expect(await focused(page)).toBe('nothing');
});

test("the phone's keyboard composes straight into the terminal", async ({ page }) => {
  const { terminal } = await openAgent(page);
  await screen(page).tap();
  const cdp = await page.context().newCDPSession(page);
  const compose = (text: string) =>
    cdp.send('Input.imeSetComposition', {
      text,
      selectionStart: text.length,
      selectionEnd: text.length,
    });
  /** What a line editor would be left holding. */
  const line = () => {
    const kept: string[] = [];
    for (const key of terminal.typed()) {
      if (key === '\x7f') kept.pop();
      else kept.push(key);
    }
    return kept.join('');
  };
  await compose('/');
  await expect.poll(line).toBe('/');
  await compose('/m');
  await expect.poll(line).toBe('/m');
  await cdp.send('Input.insertText', { text: '/model ' });
  await expect.poll(line).toBe('/model ');
  for (const text of ['k', 'か', 'かん', 'かんじ', '漢字']) await compose(text);
  await cdp.send('Input.insertText', { text: '漢字' });
  await expect.poll(line).toBe('/model 漢字');
  await page.waitForTimeout(100);
  expect(line()).toBe('/model 漢字');
});

test('the keyboard opening resizes the program once and keeps its last line', async ({ page }) => {
  const { terminal } = await openShell(page, { replay: LONG });
  await page.waitForTimeout(300);
  const before = sizes(terminal).length;
  for (const height of [780, 700, 620, 560, 520]) {
    await page.setViewportSize({ width: 390, height });
    await page.waitForTimeout(20);
  }
  await expect.poll(() => sizes(terminal).length).toBe(before + 1);
  await page.waitForTimeout(300);
  expect(sizes(terminal).length).toBe(before + 1);
  const last = (await screen(page).boundingBox())!;
  expect(last.y + last.height).toBeLessThanOrEqual((await panels(page).boundingBox())!.y);
});

test('a dropped connection rejoins the same process, output and keyboard untouched', async ({
  page,
}) => {
  const { terminal } = await openAgent(page);
  terminal.process.claimRefusal = 'session_already_attached';
  terminal.drop();
  await expect(activePane(page)).toContainText('Reconnecting');
  // The old output stays, and there is nothing to type into.
  await expect(screen(page)).toBeVisible();
  await expect(panels(page)).toHaveCount(0);
  await expect.poll(() => terminal.process.claims.length).toBeGreaterThanOrEqual(3);

  terminal.process.claimRefusal = null;
  await expect(panels(page)).toBeVisible();
  expect(terminal.process.attached).toBe(2);
  const [asked, ...rejoins] = terminal.process.claims;
  expect(asked).toBeNull();
  expect(new Set(rejoins)).toEqual(new Set([`process-${AGENT_TERMINAL}`]));
  expect(await focused(page)).toBe('nothing');
});

test('a process that is gone goes to the Reconnect prompt at once', async ({ page }) => {
  const { terminal } = await openAgent(page);
  terminal.process.claimRefusal = 'process_incarnation_stale';
  terminal.drop();
  await expect(button(activePane(page), 'Reconnect')).toBeVisible();
  const claims = terminal.process.claims.length;
  await page.waitForTimeout(1_500);
  expect(terminal.process.claims.length).toBe(claims);
});

test('a session taken over is never taken back', async ({ page }) => {
  const { terminal } = await openAgent(page);
  terminal.error('session_attachment_moved');
  await expect(activePane(page)).toContainText('This session moved elsewhere');
  await absence(page);
  await page.waitForTimeout(1_000);
  expect(terminal.process.claims).toHaveLength(1);
});

test('coming back to a silent connection replaces it; a healthy one is kept', async ({ page }) => {
  const { runtime, terminal } = await openAgent(page);
  await absence(page);
  await page.waitForTimeout(3_500);
  expect(terminal.process.attached).toBe(1);

  await absence(page, () => runtime.answerEvents(false));
  await expect.poll(() => terminal.process.attached, { timeout: 8_000 }).toBe(2);
  expect(terminal.process.claims[1]).toBe(`process-${AGENT_TERMINAL}`);
  await expect(panels(page)).toBeVisible();
});

test('an open command log reopens after a lost connection', async ({ page }) => {
  const { runtime } = await openAgent(page);
  await button(page, 'Open sidebar').tap();
  await button(page.getByRole('dialog', { name: 'Projects' }), 'Commands').tap();
  const drawer = page.getByRole('dialog', { name: 'Commands' });
  await drawer.getByText('dev', { exact: true }).tap();
  const log = drawer.locator('.xterm-screen');
  await expect(log).toBeVisible();
  await log.evaluate((node) => node.setAttribute('data-first', ''));
  await absence(page, () => runtime.answerEvents(false));
  await expect(drawer.locator('[data-first]')).toHaveCount(0, { timeout: 8_000 });
  await expect(drawer.locator('.xterm-screen')).toBeVisible();
});

test.describe('on the desktop', () => {
  test.use({
    viewport: { width: 1280, height: 860 },
    contextOptions: { screen: { width: 1280, height: 860 } },
    isMobile: false,
    hasTouch: false,
  });

  test('a dropped connection rejoins by the same rule, with no touch controls', async ({
    page,
  }) => {
    const runtime = await installPhoneRuntime(page, { activePaneId: AGENT_TERMINAL });
    const terminal = runtime.terminal(AGENT_TERMINAL);
    await page.goto('./');
    await expect.poll(() => terminal.process.attached).toBe(1);
    terminal.process.claimRefusal = 'session_already_attached';
    terminal.drop();
    await expect(page.getByText('Connection lost. Reconnecting…')).toBeVisible();
    terminal.process.claimRefusal = null;
    await expect.poll(() => terminal.process.attached).toBe(2);
    await expect(page.getByText('Connection lost. Reconnecting…')).toHaveCount(0);
    expect(new Set(terminal.process.claims.slice(1))).toEqual(
      new Set([`process-${AGENT_TERMINAL}`]),
    );
    await expect(page.locator('[data-floating-panels]')).toHaveCount(0);
  });
});
