import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { makeTestRegistry } from '../state/testing.js';
import { drawerAtom } from '../workspace/store.js';
import { devToolsUrl } from './devtools.js';
import {
  focusedBrowserPaneAtom,
  routeDevToolsShortcut,
  type FocusedBrowserPane,
} from './focused-pane.js';

function route(t: TestContext, input: { pane: boolean; holdsFocus?: boolean; drawer?: boolean }) {
  const registry = makeTestRegistry();
  t.after(() => registry.dispose());
  const calls: string[] = [];
  const noop = () => {};
  const pane: FocusedBrowserPane = {
    surfaceId: 501,
    paneId: 601,
    browserSessionId: 1,
    targetId: 'durable:1',
    hasPage: true,
    canGoBack: false,
    canGoForward: false,
    canToggleDevTools: true,
    canFocusAddress: true,
    devToolsOpen: false,
    isEmulated: false,
    control: 'unclaimed',
    commands: {
      toggleDevTools: () => calls.push('docked'),
      reload: noop,
      back: noop,
      forward: noop,
      copyUrl: noop,
      rotateViewport: noop,
      resetViewport: noop,
      takeControl: noop,
      releaseControl: noop,
      containsActiveElement: () => input.holdsFocus === true,
    },
  };
  if (input.pane) registry.set(focusedBrowserPaneAtom, pane);
  if (input.drawer) registry.set(drawerAtom, { ...registry.get(drawerAtom), open: true });
  routeDevToolsShortcut(registry, () => calls.push('host'));
  return calls;
}

test('the DevTools shortcut is the pane’s only while the active browser pane really holds focus', (t) => {
  assert.deepEqual(route(t, { pane: true, holdsFocus: true }), ['docked']);
  assert.deepEqual(route(t, { pane: true, holdsFocus: false }), ['host']);
  assert.deepEqual(route(t, { pane: false }), ['host']);
  assert.deepEqual(route(t, { pane: true, holdsFocus: true, drawer: true }), ['host']);
});

test('DevTools connects back to the page’s own origin, securely when the page is', () => {
  assert.equal(
    devToolsUrl('ABC', { protocol: 'http:', host: '127.0.0.1:4000' }),
    '/devtools/devtools_app.html?ws=127.0.0.1:4000/devtools/page/ABC',
  );
  assert.equal(
    devToolsUrl('ABC', { protocol: 'https:', host: 'isagi.example' }),
    '/devtools/devtools_app.html?wss=isagi.example/devtools/page/ABC',
  );
});
