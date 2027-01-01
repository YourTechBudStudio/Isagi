import { useEffect, useState } from 'react';

import { type AppearanceTheme, appearanceSettingsDefaults } from '@isagi/shared/contracts';

/**
 * Canvas hex values for `<meta name="theme-color">`, matching `--color-canvas` in `styles.css`.
 * Pinned against `styles.css` by `theme.test.ts` so the two cannot drift.
 */
export const THEME_CANVAS_COLORS: Readonly<Record<AppearanceTheme, string>> = {
  dark: '#24273a',
  light: '#e6e9ef',
};

/**
 * The document's color theme.
 *
 * The runtime owns the theme (`appearance.theme` in its `config.yaml`) and writes it into the document it serves, as
 * `data-theme` on the root element, so the first frame already has it and nothing is kept in browser storage. In Vite
 * development the dev server writes it the same way. CSS components never branch on the theme: `data-theme` selects
 * the token set in `styles.css`. Imperative SVG renderers that read computed tokens (such as Mermaid diagrams)
 * subscribe via `useDocumentTheme` so live theme updates repaint them. When `config.yaml` changes the theme while the
 * page is open, the runtime pushes `client_settings_changed` and `applyDocumentTheme` repaints the root in place.
 */

interface ThemeRoot {
  readonly dataset: DOMStringMap;
  readonly ownerDocument?: Pick<Document, 'querySelector'> | null | undefined;
}

function syncThemeColorMeta(theme: AppearanceTheme, root: ThemeRoot | undefined): void {
  const doc =
    root && 'ownerDocument' in root
      ? root.ownerDocument
      : typeof document === 'undefined'
        ? undefined
        : document;
  const meta = doc?.querySelector?.('meta[name="theme-color"]');
  if (meta) {
    meta.setAttribute('content', THEME_CANVAS_COLORS[theme]);
  }
}

/** The theme the document was served with, or `undefined` when the attribute is absent or not a theme. */
export function readDocumentTheme(root: {
  readonly dataset: DOMStringMap;
}): AppearanceTheme | undefined {
  const value = root.dataset.theme;
  return value === 'dark' || value === 'light' ? value : undefined;
}

/**
 * Keeps the served theme; paints the default only when the document carries none (a page not served by a runtime or
 * the dev server, such as a test fixture). Also aligns `<meta name="theme-color">`. Call once, before rendering.
 */
export function ensureDocumentTheme(root: ThemeRoot = document.documentElement): void {
  const existing = readDocumentTheme(root);
  const resolved = existing ?? appearanceSettingsDefaults.theme;
  if (existing === undefined) root.dataset.theme = resolved;
  syncThemeColorMeta(resolved, root);
}

/** Paints a theme the runtime pushed live (`client_settings_changed`); a no-op where there is no document. */
export function applyDocumentTheme(
  theme: AppearanceTheme,
  root: ThemeRoot | undefined = typeof document === 'undefined'
    ? undefined
    : document.documentElement,
): void {
  if (root !== undefined && root.dataset.theme !== theme) root.dataset.theme = theme;
  if (root !== undefined) syncThemeColorMeta(theme, root);
}

/** Subscribes to `document.documentElement.dataset.theme` for imperative renderers that read CSS tokens. */
export function useDocumentTheme(): AppearanceTheme {
  const read = (): AppearanceTheme =>
    typeof document === 'undefined'
      ? appearanceSettingsDefaults.theme
      : (readDocumentTheme(document.documentElement) ?? appearanceSettingsDefaults.theme);

  const [theme, setTheme] = useState<AppearanceTheme>(read);

  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
    const root = document.documentElement;
    const sync = () => setTheme(read());
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(root, { attributes: true, attributeFilter: ['data-theme'] });
    return () => observer.disconnect();
  }, []);

  return theme;
}
