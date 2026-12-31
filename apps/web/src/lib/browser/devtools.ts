import type { AppearanceTheme } from '@isagi/shared/contracts';

/** DevTools keeps its settings as JSON in this origin's `localStorage`. */
export function storeDevToolsTheme(theme: AppearanceTheme): void {
  try {
    window.localStorage.setItem('ui-theme', JSON.stringify(theme === 'dark' ? 'dark' : 'default'));
  } catch {
    // Without storage DevTools follows the system theme.
  }
}

/** The socket scheme follows the page's own, as a secure page may not open a plain socket. */
export function devToolsUrl(
  targetId: string,
  location: { readonly protocol: string; readonly host: string },
): string {
  const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
  return `/devtools/devtools_app.html?${scheme}=${location.host}/devtools/page/${targetId}`;
}
