import assert from 'node:assert/strict';
import test from 'node:test';

import { browserMoreItems, browserReloadItems } from './browser-menu.js';

test('browserReloadItems and browserMoreItems reflect page capabilities and dispatch actions', () => {
  const calls: string[] = [];
  const reload = browserReloadItems({
    canReload: false,
    onReload: (hard) => calls.push(hard ? 'hard' : 'reload'),
  });
  assert.equal(reload.length, 2);
  assert.equal(reload[0]?.disabled, true);
  assert.equal(reload[1]?.disabled, true);

  const more = browserMoreItems({
    blank: false,
    canReload: true,
    canSetDevice: true,
    canGoForward: true,
    canToggleDevTools: true,
    deviceEmulated: false,
    devToolsOpen: false,
    onReleaseControl: () => calls.push('release'),
    onForward: () => calls.push('forward'),
    onReload: (hard) => calls.push(hard ? 'hard' : 'reload'),
    onCopyUrl: () => calls.push('copy'),
    onToggleDevice: () => calls.push('device'),
    onToggleDevTools: () => calls.push('devtools'),
  });
  assert.equal(more.length, 6);
  assert.equal(
    more.every((item) => !item.disabled),
    true,
  );
  for (const item of more) item.onSelect();
  assert.deepEqual(calls, ['release', 'forward', 'hard', 'copy', 'device', 'devtools']);
});
