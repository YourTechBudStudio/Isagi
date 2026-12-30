import assert from 'node:assert/strict';
import test from 'node:test';

import {
  applicationMenuTemplate,
  routeDevToolsShortcut,
  TOGGLE_DEVTOOLS_CHANNEL,
  type DevToolsWindow,
} from './menu.js';

const isUi = (url: string) => url.startsWith('http://127.0.0.1:47321/');

test("the menu is Electron's default apart from Toggle Developer Tools", () => {
  const toggleDevTools = () => {};
  for (const isMac of [true, false]) {
    const template = applicationMenuTemplate({ isMac, toggleDevTools });
    assert.deepEqual(
      template.map((menu) => menu.role ?? menu.label),
      [...(isMac ? ['appMenu'] : []), 'fileMenu', 'editMenu', 'View', 'windowMenu'],
    );
    const view = template.find((menu) => menu.label === 'View')!.submenu;
    assert.ok(Array.isArray(view));
    assert.deepEqual(
      view.map((item) => item.role ?? item.type ?? item.label),
      [
        'reload',
        'forceReload',
        'Toggle Developer Tools',
        'separator',
        'resetZoom',
        'zoomIn',
        'zoomOut',
        'separator',
        'togglefullscreen',
      ],
    );
    const item = view[2]!;
    assert.equal(item.accelerator, isMac ? 'Alt+Command+I' : 'Ctrl+Shift+I');
    assert.equal(item.click, toggleDevTools);
  }
});

function contents(state: { url: string; devToolsFocused?: boolean; destroyed?: boolean }) {
  const calls: string[] = [];
  const window: DevToolsWindow = {
    isDestroyed: () => state.destroyed === true,
    isDevToolsFocused: () => state.devToolsFocused === true,
    toggleDevTools: () => calls.push('host devtools'),
    getURL: () => state.url,
    mainFrame: { send: (channel) => calls.push(channel) },
  };
  return { window, calls };
}

test('the shortcut asks the UI only while the UI is shown and its DevTools is not focused', () => {
  const ui = contents({ url: 'http://127.0.0.1:47321/' });
  routeDevToolsShortcut(ui.window, isUi);
  assert.deepEqual(ui.calls, [TOGGLE_DEVTOOLS_CHANNEL]);

  const loader = contents({ url: 'file:///loader.html' });
  routeDevToolsShortcut(loader.window, isUi);
  assert.deepEqual(loader.calls, ['host devtools']);

  const inside = contents({ url: 'http://127.0.0.1:47321/', devToolsFocused: true });
  routeDevToolsShortcut(inside.window, isUi);
  assert.deepEqual(inside.calls, ['host devtools']);

  const gone = contents({ url: 'http://127.0.0.1:47321/', destroyed: true });
  routeDevToolsShortcut(gone.window, isUi);
  assert.deepEqual(gone.calls, []);
  assert.doesNotThrow(() => routeDevToolsShortcut(undefined, isUi));
});
