import type { MenuItemConstructorOptions } from 'electron';

/** Tells the UI's main frame that the DevTools shortcut was used; the UI decides whose DevTools it means. */
export const TOGGLE_DEVTOOLS_CHANNEL = 'isagi:toggle-devtools';

/**
 * Electron's default application menu with one item replaced: Toggle Developer Tools runs `toggleDevTools` instead of
 * its role, which could only ever open the DevTools of Isagi's own window. Everything else keeps its role, and with it
 * the platform's Quit, Hide, Minimize, Close and editing shortcuts.
 */
export function applicationMenuTemplate(options: {
  readonly isMac: boolean;
  readonly toggleDevTools: () => void;
}): MenuItemConstructorOptions[] {
  return [
    ...(options.isMac ? [{ role: 'appMenu' as const }] : []),
    { role: 'fileMenu' },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        {
          label: 'Toggle Developer Tools',
          accelerator: options.isMac ? 'Alt+Command+I' : 'Ctrl+Shift+I',
          click: options.toggleDevTools,
        },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    { role: 'windowMenu' },
  ];
}

/** The part of the window's `webContents` the shortcut needs. */
export interface DevToolsWindow {
  readonly isDestroyed: () => boolean;
  readonly isDevToolsFocused: () => boolean;
  readonly toggleDevTools: () => void;
  readonly getURL: () => string;
  readonly mainFrame: { readonly send: (channel: string) => void };
}

/**
 * Asks the UI, which knows whether a browser pane has focus, only when the UI is what the window shows and Isagi's own
 * DevTools does not have focus. Otherwise the loader could never be inspected, and the shortcut pressed inside
 * Isagi's DevTools could not close it.
 */
export function routeDevToolsShortcut(
  contents: DevToolsWindow | undefined,
  isUi: (url: string) => boolean,
): void {
  if (!contents || contents.isDestroyed()) return;
  if (isUi(contents.getURL()) && !contents.isDevToolsFocused()) {
    contents.mainFrame.send(TOGGLE_DEVTOOLS_CHANNEL);
    return;
  }
  contents.toggleDevTools();
}
