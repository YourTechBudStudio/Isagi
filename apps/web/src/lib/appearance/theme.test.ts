import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  applyDocumentTheme,
  ensureDocumentTheme,
  readDocumentTheme,
  THEME_CANVAS_COLORS,
} from './theme.js';

function root(theme?: string) {
  return { dataset: theme === undefined ? {} : { theme } } as unknown as HTMLElement;
}

describe('document theme', () => {
  it('reads the served theme', () => {
    assert.equal(readDocumentTheme(root('dark')), 'dark');
    assert.equal(readDocumentTheme(root('light')), 'light');
    assert.equal(readDocumentTheme(root('system')), undefined);
    assert.equal(readDocumentTheme(root()), undefined);
  });

  it('keeps the served theme and paints the default only when there is none', () => {
    const served = root('dark');
    ensureDocumentTheme(served);
    assert.equal(served.dataset.theme, 'dark');
    const bare = root();
    ensureDocumentTheme(bare);
    assert.equal(bare.dataset.theme, 'light');
    const invalid = root('system');
    ensureDocumentTheme(invalid);
    assert.equal(invalid.dataset.theme, 'light');
  });

  it('never touches browser storage', () => {
    const storage = new Proxy({}, { get: () => assert.fail('localStorage was accessed') });
    Object.assign(globalThis, { window: { localStorage: storage }, localStorage: storage });
    try {
      ensureDocumentTheme(root());
      readDocumentTheme(root('dark'));
    } finally {
      Reflect.deleteProperty(globalThis, 'window');
      Reflect.deleteProperty(globalThis, 'localStorage');
    }
  });

  it('repaints a theme the runtime pushed live', () => {
    const served = root('light');
    applyDocumentTheme('dark', served);
    assert.equal(served.dataset.theme, 'dark');
    applyDocumentTheme('dark', undefined);
  });

  it('keeps THEME_CANVAS_COLORS in sync with --color-canvas in styles.css', () => {
    const stylesPath = fileURLToPath(new URL('../../styles.css', import.meta.url));
    const css = readFileSync(stylesPath, 'utf8');

    const darkBlock = css.match(/@theme\s*\{[\s\S]*?--color-canvas:\s*(#[0-9a-fA-F]{6})/);
    const lightBlock = css.match(
      /:root\[data-theme='light'\]\s*\{[\s\S]*?--color-canvas:\s*(#[0-9a-fA-F]{6})/,
    );

    assert.ok(darkBlock?.[1], 'expected dark --color-canvas in @theme');
    assert.ok(lightBlock?.[1], "expected light --color-canvas in :root[data-theme='light']");
    assert.equal(THEME_CANVAS_COLORS.dark, darkBlock[1].toLowerCase());
    assert.equal(THEME_CANVAS_COLORS.light, lightBlock[1].toLowerCase());
  });

  it('syncs the theme-color meta tag on ensure and apply', () => {
    let metaContent = '#000000';
    const fakeMeta = {
      setAttribute(name: string, value: string) {
        if (name === 'content') metaContent = value;
      },
    };
    const rootWithMeta = {
      dataset: { theme: 'dark' } as DOMStringMap,
      ownerDocument: {
        querySelector: (selector: string) =>
          selector === 'meta[name="theme-color"]' ? (fakeMeta as unknown as Element) : null,
      },
    };

    ensureDocumentTheme(rootWithMeta);
    assert.equal(metaContent, THEME_CANVAS_COLORS.dark);

    applyDocumentTheme('light', rootWithMeta);
    assert.equal(rootWithMeta.dataset.theme, 'light');
    assert.equal(metaContent, THEME_CANVAS_COLORS.light);
  });
});
