import type { Locator, Page } from '@playwright/test';

/** Drags across `text` inside `within` at a person's pace, long enough for deferred pane focus to land mid-press. */
export async function dragAcross(page: Page, within: Locator, text: string) {
  const measure = () =>
    within.evaluate((root, wanted) => {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const start = node.textContent!.indexOf(wanted);
        if (start < 0) continue;
        const range = document.createRange();
        range.setStart(node, start);
        range.setEnd(node, start + wanted.length);
        const rects = range.getClientRects();
        const first = rects[0]!;
        const last = rects[rects.length - 1]!;
        return {
          from: { x: first.left + 0.5, y: first.top + first.height / 2 },
          to: { x: last.right - 0.5, y: last.top + last.height / 2 },
        };
      }
      throw new Error(`"${wanted}" is not there to select`);
    }, text);
  // A surface animates in, so wait until its text has stopped moving.
  let line = await measure();
  for (let previous = ''; previous !== JSON.stringify(line); line = await measure()) {
    previous = JSON.stringify(line);
    await page.waitForTimeout(120);
  }
  await page.mouse.move(line.from.x, line.from.y);
  await page.mouse.down();
  // Held still first: until the pointer moves there is no selection to protect, only the press.
  await page.waitForTimeout(120);
  for (let step = 1; step <= 10; step += 1) {
    await page.mouse.move(
      line.from.x + ((line.to.x - line.from.x) * step) / 10,
      line.from.y + ((line.to.y - line.from.y) * step) / 10,
    );
    await page.waitForTimeout(20);
  }
  await page.mouse.up();
  // The release takes up any focus the press held, sometimes a few frames later; let it land before looking.
  await page.waitForTimeout(150);
}

export const selectedText = (page: Page) => page.evaluate(() => window.getSelection()!.toString());
