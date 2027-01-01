import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { expect, test, type CDPSession, type Locator, type Page } from '@playwright/test';

async function touchDrag(
  cdp: CDPSession,
  startX: number,
  startY: number,
  deltaX: number,
  deltaY: number,
  options?: { readonly steps?: number; readonly onMidDrag?: () => Promise<void> },
): Promise<void> {
  const steps = options?.steps ?? 10;
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x: startX, y: startY, id: 1 }],
  });
  for (let step = 1; step <= steps; step += 1) {
    const x = startX + (deltaX * step) / steps;
    const y = startY + (deltaY * step) / steps;
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x, y, id: 1 }],
    });
    if (options?.onMidDrag && step === steps) {
      await options.onMidDrag();
    }
  }
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchEnd',
    touchPoints: [],
  });
}

async function waitForSettledBox(locator: Locator) {
  let prev = await locator.boundingBox();
  for (let i = 0; i < 20; i += 1) {
    await locator.page().waitForTimeout(40);
    const next = await locator.boundingBox();
    if (prev && next && Math.abs(prev.x - next.x) < 0.5 && Math.abs(prev.y - next.y) < 0.5) {
      return next;
    }
    prev = next;
  }
  if (!prev) throw new Error('Expected element to have a bounding box');
  return prev;
}

async function touchDragLocator(
  cdp: CDPSession,
  locator: Locator,
  deltaX: number,
  deltaY: number,
  options?: { readonly offsetY?: number; readonly onMidDrag?: () => Promise<void> },
): Promise<void> {
  const box = await locator.boundingBox();
  if (!box) throw new Error('Expected element to have a bounding box');
  const startX = box.x + box.width / 2;
  const startY = box.y + (options?.offsetY ?? Math.min(20, box.height / 2));
  await touchDrag(
    cdp,
    startX,
    startY,
    deltaX,
    deltaY,
    options?.onMidDrag ? { onMidDrag: options.onMidDrag } : undefined,
  );
}

async function installCloseWatcherSpy(page: Page): Promise<void> {
  await page.addInitScript(() => {
    type CloseListener = () => void;
    interface SpyWatcher {
      close(): void;
      destroy(): void;
      addEventListener(type: string, listener: CloseListener): void;
      removeEventListener(type: string, listener: CloseListener): void;
      destroyed: boolean;
    }
    const instances: SpyWatcher[] = [];
    class MockCloseWatcher implements SpyWatcher {
      destroyed = false;
      private listeners = new Set<CloseListener>();
      constructor() {
        instances.push(this);
      }
      addEventListener(type: string, listener: CloseListener) {
        if (type === 'close') this.listeners.add(listener);
      }
      removeEventListener(type: string, listener: CloseListener) {
        if (type === 'close') this.listeners.delete(listener);
      }
      close() {
        if (this.destroyed) return;
        this.destroyed = true;
        for (const listener of [...this.listeners]) listener();
      }
      destroy() {
        this.destroyed = true;
        this.listeners.clear();
      }
    }
    (window as unknown as Record<string, unknown>).CloseWatcher = MockCloseWatcher;
    (window as unknown as Record<string, unknown>).testCloseWatchers = instances;
  });
}

test('BottomSheet blocks pane focus, moves the whole surface on touch drag, allows inner scroll, and restores focus', async ({
  page,
}) => {
  await page.goto('./');
  const cdp = await page.context().newCDPSession(page);
  const fixture = page.locator('[data-phone-containers-fixture]');
  const opener = page.locator('[data-open-sheet]');

  await expect(fixture).toHaveAttribute('data-pane-focus-allowed', 'true');
  await opener.focus();
  await opener.click();

  const surface = page.locator('[data-sheet-surface]');
  await expect(surface).toBeVisible();
  await expect(fixture).toHaveAttribute('data-pane-focus-allowed', 'false');

  // Focus moves into the sheet and Tab stays trapped inside it.
  await expect(surface).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.locator('[data-sheet-first-btn]')).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(page.locator('[data-sheet-last-btn]')).toBeFocused();

  // Scroll inner body down; touch-dragging down while scrolled must not dismiss the sheet.
  const scroller = surface.locator('.overflow-y-auto').first();
  await scroller.evaluate((el) => {
    el.scrollTop = 180;
  });
  await touchDragLocator(cdp, scroller, 0, 140, { offsetY: 80 });
  await expect(surface).toBeVisible();

  // Scroll back to top; touch-dragging down from the body moves the surface itself and closes.
  await scroller.evaluate((el) => {
    el.scrollTop = 0;
  });
  const beforeBodyDrag = await surface.boundingBox();
  expect(beforeBodyDrag).not.toBeNull();
  let movedSurfaceY = 0;
  await touchDragLocator(cdp, scroller, 0, 140, {
    offsetY: 80,
    onMidDrag: async () => {
      const during = await surface.boundingBox();
      movedSurfaceY = during?.y ?? 0;
    },
  });
  expect(movedSurfaceY).toBeGreaterThan((beforeBodyDrag?.y ?? 0) + 80);
  await expect(surface).toHaveCount(0);
  await expect(fixture).toHaveAttribute('data-pane-focus-allowed', 'true');
  await expect(opener).toBeFocused();

  // Re-open and verify handle touch drag also moves the surface itself and closes.
  await opener.click();
  await expect(surface).toBeVisible();
  const beforeHandleDrag = await waitForSettledBox(surface);
  let handleMovedY = 0;
  await touchDragLocator(cdp, surface.locator('[data-sheet-handle]').first(), 0, 140, {
    onMidDrag: async () => {
      const during = await surface.boundingBox();
      handleMovedY = during?.y ?? 0;
    },
  });
  expect(handleMovedY).toBeGreaterThan(beforeHandleDrag.y + 80);
  await expect(surface).toHaveCount(0);
});

test('SideDrawer closes on real touch drag toward its edge (left and right) without fighting vertical scroll', async ({
  page,
}) => {
  await page.goto('./');
  const cdp = await page.context().newCDPSession(page);

  // Left drawer
  await page.locator('[data-open-left-drawer]').click();
  const drawer = page.locator('[data-drawer-surface]');
  await expect(drawer).toBeVisible();

  // Vertical touch drag stays open.
  await touchDragLocator(cdp, drawer, 0, -140, { offsetY: 200 });
  await expect(drawer).toBeVisible();

  // Horizontal touch drag toward left edge moves the drawer surface and closes it.
  const beforeLeft = await waitForSettledBox(drawer);
  let movedLeftX = 0;
  await touchDragLocator(cdp, drawer, -180, 0, {
    offsetY: 200,
    onMidDrag: async () => {
      const during = await drawer.boundingBox();
      movedLeftX = during?.x ?? 0;
    },
  });
  expect(movedLeftX).toBeLessThan(beforeLeft.x - 80);
  await expect(drawer).toHaveCount(0);

  // Right drawer
  await page.locator('[data-open-right-drawer]').click();
  await expect(drawer).toBeVisible();
  const beforeRight = await waitForSettledBox(drawer);
  let movedRightX = 0;
  await touchDragLocator(cdp, drawer, 180, 0, {
    offsetY: 200,
    onMidDrag: async () => {
      const during = await drawer.boundingBox();
      movedRightX = during?.x ?? 0;
    },
  });
  expect(movedRightX).toBeGreaterThan(beforeRight.x + 80);
  await expect(drawer).toHaveCount(0);
});

test('ActionSheet and nested layers close top-first via CloseWatcher, and pending actions re-arm CloseWatcher', async ({
  page,
}) => {
  await installCloseWatcherSpy(page);
  await page.goto('./');

  const opener = page.locator('[data-open-left-drawer]');
  await opener.click();
  await expect(page.locator('[data-drawer-surface]')).toBeVisible();

  // Open a nested ActionSheet on top of the SideDrawer.
  await page.locator('[data-drawer-open-actions]').click();
  const sheet = page.locator('[data-sheet-surface]');
  await expect(sheet).toBeVisible();

  const closeTopWatcher = async () => {
    await page.evaluate(() => {
      const list = (
        window as unknown as { testCloseWatchers: Array<{ destroyed: boolean; close(): void }> }
      ).testCloseWatchers;
      const top = [...list].reverse().find((w) => !w.destroyed);
      if (!top) throw new Error('Expected an active CloseWatcher');
      top.close();
    });
  };
  const activeWatcherCount = () =>
    page.evaluate(() => {
      const list = (window as unknown as { testCloseWatchers: Array<{ destroyed: boolean }> })
        .testCloseWatchers;
      return list.filter((w) => !w.destroyed).length;
    });

  expect(await activeWatcherCount()).toBe(2);

  // Start the keepsMenuOpen pending action.
  await page.getByRole('menuitem', { name: 'Delete item' }).click();
  await expect(sheet).toBeVisible();

  // Trigger CloseWatcher.close() while pending: sheet stays open and re-arms a fresh watcher.
  await closeTopWatcher();
  await expect(sheet).toBeVisible();
  await expect.poll(activeWatcherCount).toBe(2);

  // Scrim tap and Escape also hold open while pending.
  await page.locator('[data-sheet-scrim]').click({ force: true });
  await page.keyboard.press('Escape');
  await expect(sheet).toBeVisible();

  // Error settlement keeps the sheet open with the error message.
  await page.evaluate(() => {
    document.querySelector<HTMLButtonElement>('[data-settle-error]')?.click();
  });
  await expect(sheet.getByRole('status')).toHaveText('Delete failed in fixture');

  // Now that it is no longer pending, the re-armed CloseWatcher closes ONLY the ActionSheet.
  await closeTopWatcher();
  await expect(sheet).toHaveCount(0);
  await expect(page.locator('[data-drawer-surface]')).toBeVisible();

  // Next CloseWatcher.close() closes the underlying SideDrawer and restores focus.
  await closeTopWatcher();
  await expect(page.locator('[data-drawer-surface]')).toHaveCount(0);
  await expect(opener).toBeFocused();

  // Verify successful settlement closes ActionSheet automatically.
  await page.locator('[data-open-action-sheet]').click();
  await expect(sheet).toBeVisible();
  await page.getByRole('menuitem', { name: 'Delete item' }).click();
  await page.evaluate(() => {
    document.querySelector<HTMLButtonElement>('[data-settle-success]')?.click();
  });
  await expect(sheet).toHaveCount(0);
});

test('usePhoneViewport detects keyboard on short phones and preserves state when moving between inputs', async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await page.goto('./');
  const fixture = page.locator('[data-phone-containers-fixture]');

  await expect(fixture).toHaveAttribute('data-viewport-height', '640');
  await expect(fixture).toHaveAttribute('data-keyboard-open', 'false');

  // Focus first input and shrink height below width (360x340): still reports keyboardOpen = true.
  await page.locator('[data-viewport-input-1]').focus();
  await page.setViewportSize({ width: 360, height: 340 });
  await expect(fixture).toHaveAttribute('data-viewport-height', '340');
  await expect(fixture).toHaveAttribute('data-keyboard-open', 'true');

  // Move focus directly to the second input while keyboard stays up: must stay keyboardOpen = true.
  await page.locator('[data-viewport-input-2]').focus();
  await page.waitForTimeout(50);
  await expect(fixture).toHaveAttribute('data-keyboard-open', 'true');
});

test('built app manifest and icons load cleanly under the production CSP', async ({ page }) => {
  const distRoot = path.resolve(import.meta.dirname, '../../dist');
  const csp = [
    "default-src 'self'",
    "frame-src 'self' blob:",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    "font-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "script-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');

  const cspViolations: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error' && /content security policy|manifest/i.test(msg.text())) {
      cspViolations.push(msg.text());
    }
  });

  await page.route('http://isagi-pwa.test/**', async (route) => {
    const url = new URL(route.request().url());
    const rel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
    const filePath = path.join(distRoot, rel);
    try {
      const body = await readFile(filePath);
      const contentType = rel.endsWith('.html')
        ? 'text/html; charset=utf-8'
        : rel.endsWith('.webmanifest')
          ? 'application/manifest+json; charset=utf-8'
          : rel.endsWith('.png')
            ? 'image/png'
            : rel.endsWith('.ico')
              ? 'image/x-icon'
              : rel.endsWith('.js')
                ? 'text/javascript; charset=utf-8'
                : rel.endsWith('.css')
                  ? 'text/css; charset=utf-8'
                  : 'application/octet-stream';
      await route.fulfill({
        status: 200,
        body,
        headers: {
          'content-type': contentType,
          'content-security-policy': csp,
        },
      });
    } catch {
      await route.fulfill({ status: 404, body: 'Not found' });
    }
  });

  await page.goto('http://isagi-pwa.test/');

  const manifestHref = await page.locator('link[rel="manifest"]').getAttribute('href');
  expect(manifestHref).toBe('./manifest.webmanifest');

  const manifestCheck = await page.evaluate(async () => {
    const res = await fetch('./manifest.webmanifest');
    const json = (await res.json()) as {
      id: string;
      name: string;
      display: string;
      start_url: string;
      scope: string;
      icons: Array<{ src: string; sizes: string; purpose?: string }>;
    };
    const iconStatuses = await Promise.all(
      json.icons.map(async (icon) => {
        const iconRes = await fetch(icon.src);
        return { src: icon.src, status: iconRes.status, type: iconRes.headers.get('content-type') };
      }),
    );
    return { status: res.status, json, iconStatuses };
  });

  expect(manifestCheck.status).toBe(200);
  expect(manifestCheck.json.display).toBe('standalone');
  expect(manifestCheck.json.id).toBe('/');
  expect(manifestCheck.json.start_url).toBe('/');
  expect(manifestCheck.json.scope).toBe('/');
  expect(manifestCheck.json.icons.some((i) => i.sizes === '192x192')).toBe(true);
  expect(manifestCheck.json.icons.some((i) => i.sizes === '512x512' && i.purpose === 'any')).toBe(
    true,
  );
  expect(
    manifestCheck.json.icons.some((i) => i.sizes === '512x512' && i.purpose === 'maskable'),
  ).toBe(true);
  for (const icon of manifestCheck.iconStatuses) {
    expect(icon.status).toBe(200);
    expect(icon.type).toContain('image/png');
  }
  expect(cspViolations).toEqual([]);
});
