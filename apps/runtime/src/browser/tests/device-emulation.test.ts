import assert from 'node:assert/strict';
import test from 'node:test';

import { createDeviceReload } from '../session/device-reload.js';
import {
  deviceIdentityCommands,
  deviceKindOfUserAgent,
  type DeviceKind,
} from '../session/emulation.js';

const HOST_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/159.0.8154.112 Safari/537.36';

test('each kind of device reports one consistent identity', () => {
  const identity = (kind: DeviceKind) => {
    const commands = new Map(deviceIdentityCommands(kind, HOST_UA));
    const override = commands.get('Emulation.setUserAgentOverride') as {
      userAgent: string;
      platform?: string;
      userAgentMetadata: { mobile: boolean; platform: string; fullVersion: string };
    };
    assert.ok(!override.userAgent.includes('Headless'));
    assert.equal(deviceKindOfUserAgent(override.userAgent, HOST_UA), kind);
    assert.equal(override.userAgentMetadata.fullVersion, '159.0.8154.112');
    return {
      android: override.userAgent.includes('Android'),
      mobileToken: / Mobile /.test(override.userAgent),
      mobileHint: override.userAgentMetadata.mobile,
      androidHint: override.userAgentMetadata.platform === 'Android',
      ownPlatform: override.platform !== undefined,
      touch: commands.get('Emulation.setTouchEmulationEnabled')?.enabled,
    };
  };
  const every = (value: boolean) => ({
    android: value,
    mobileToken: value,
    mobileHint: value,
    androidHint: value,
    ownPlatform: value,
    touch: value,
  });
  assert.deepEqual(identity('desktop'), every(false));
  assert.deepEqual(identity('phone'), every(true));
  assert.deepEqual(identity('tablet'), { ...every(true), mobileToken: false, mobileHint: false });
});

function track(url: string | null = 'https://example.com/', submitted: readonly string[] = []) {
  const state = { reloads: 0, userNavigationPending: false };
  const device = createDeviceReload({
    kind: 'desktop',
    initial: { loaderId: 'first', url },
    wasSubmitted: (loaderId) => submitted.includes(loaderId),
    isUserNavigationPending: () => state.userNavigationPending,
    reload: () => {
      state.reloads += 1;
    },
  });
  const change = (kind: DeviceKind) => {
    device.setKind(kind);
    device.request();
  };
  const load = (
    loaderId: string,
    kind: DeviceKind,
    {
      method = 'GET',
      type = 'differentDocument',
      url: address = 'https://example.com/next',
      fromCache = false,
    } = {},
  ) => {
    device.navigationStarted(loaderId, type);
    device.requestSent(loaderId, { method, kind });
    device.responseReceived(loaderId, { url: address, fromCache });
    device.committed(loaderId, address);
  };
  return { device, state, change, load };
}

test('a page reloads once when it was loaded as another kind of device', () => {
  const { state, change, load } = track();
  change('desktop');
  assert.equal(state.reloads, 0);
  change('phone');
  assert.equal(state.reloads, 1);
  load('reloaded', 'phone', { type: 'reload' });
  assert.equal(state.reloads, 1, 'the reload itself does not reload again');
  change('tablet');
  assert.equal(state.reloads, 2);
});

test('a device change waits for a navigation in flight', () => {
  // Requested as a desktop, so it needs a reload once it arrives.
  const early = track();
  early.device.navigationStarted('next', 'differentDocument');
  early.device.requestSent('next', { method: 'GET', kind: 'desktop' });
  early.change('phone');
  early.device.loadingStopped();
  assert.equal(early.state.reloads, 0, 'the previous document stopping does not end it');
  early.device.committed('next', 'https://example.com/next');
  assert.equal(early.state.reloads, 1);

  // Changing back before it arrives needs none.
  const back = track();
  back.device.navigationStarted('next', 'differentDocument');
  back.change('phone');
  back.change('desktop');
  back.device.committed('next', 'https://example.com/next');
  assert.equal(back.state.reloads, 0);

  // A download or a 204 leaves the desktop page in place.
  const canceled = track();
  canceled.device.navigationStarted('download', 'differentDocument');
  canceled.device.requestSent('download', { method: 'GET', kind: 'desktop' });
  canceled.change('phone');
  canceled.device.requestCanceled('download');
  assert.equal(canceled.state.reloads, 1);

  // An address the user just entered, before Chromium reports it.
  const typed = track();
  typed.state.userNavigationPending = true;
  typed.change('phone');
  assert.equal(typed.state.reloads, 0);
  typed.state.userNavigationPending = false;
  typed.load('typed', 'phone');
  assert.equal(typed.state.reloads, 0, 'it was requested as a phone already');
});

test('a form result page and a page without an address are never reloaded', () => {
  const form = track();
  form.load('result', 'desktop', { method: 'POST' });
  form.change('phone');
  assert.equal(form.state.reloads, 0);

  const redirected = track();
  redirected.device.navigationStarted('result', 'differentDocument');
  redirected.device.requestSent('result', { method: 'POST', kind: 'desktop' });
  redirected.device.requestSent('result', { method: 'GET', kind: 'desktop' });
  redirected.device.committed('result', 'https://example.com/done');
  redirected.change('phone');
  assert.equal(redirected.state.reloads, 1, 'a form that redirected to a page is an ordinary page');

  const popup = track('https://example.com/', ['first']);
  popup.change('phone');
  assert.equal(popup.state.reloads, 0);

  for (const url of [null, 'about:blank', 'blob:https://example.com/1']) {
    const blank = track(url);
    blank.change('phone');
    assert.equal(blank.state.reloads, 0, String(url));
  }
});

test('a reload that went out before the latest change is corrected once it arrives', () => {
  const { state, change, load } = track();
  change('phone');
  // Changed back before Chromium reported the reload, which was sent as a phone.
  change('desktop');
  assert.equal(state.reloads, 1);
  load('late', 'phone', { type: 'reload' });
  assert.equal(state.reloads, 2);
  load('corrected', 'desktop', { type: 'reload' });
  assert.equal(state.reloads, 2);
});

test('a page taken from the cache belongs to the device that fetched it', () => {
  const { state, change, load } = track();
  const history = { type: 'historyDifferentDocument', fromCache: true };
  load('next', 'desktop');
  change('phone');
  load('next again', 'phone', { type: 'reload' });
  assert.equal(state.reloads, 1);
  load('back', 'phone', { ...history, url: 'https://example.com/' });
  assert.equal(state.reloads, 2, 'the desktop page is fetched again as a phone');
  load('back again', 'phone', { type: 'reload', url: 'https://example.com/' });
  load('forward', 'phone', history);
  assert.equal(state.reloads, 2, 'this one was fetched as a phone');
});

test('an identity that a reload cannot change does not loop', () => {
  const { state, change, load } = track();
  change('phone');
  for (let turn = 0; turn < 5; turn += 1) load(`stuck ${turn}`, 'desktop', { type: 'reload' });
  assert.equal(state.reloads, 1);
});
