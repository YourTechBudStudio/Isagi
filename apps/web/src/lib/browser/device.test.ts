import assert from 'node:assert/strict';
import test from 'node:test';

import type { SetBrowserDevicePresetInput } from '@isagi/shared/contracts';

import {
  createDeviceSender,
  DEFAULT_DEVICE,
  deviceOf,
  isCustomSize,
  presetDevice,
  resizedDevice,
  rotatedDevice,
} from './device.js';

test('a pane-sized page has no device', () => {
  assert.equal(deviceOf(null), null);
  assert.equal(
    deviceOf({
      width: 900,
      height: 700,
      deviceScaleFactor: 2,
      presetId: 'responsive',
      orientation: 'portrait',
      mobile: false,
    }),
    null,
  );
});

test('rotating swaps the size, is not a custom size, and undoes itself', () => {
  const rotated = rotatedDevice(DEFAULT_DEVICE);
  assert.deepEqual(rotated, {
    presetId: 'mobile_standard',
    orientation: 'landscape',
    width: 844,
    height: 390,
  });
  assert.equal(isCustomSize(rotated), false);
  assert.deepEqual(rotatedDevice(rotated), DEFAULT_DEVICE);
});

test('a resized device keeps its preset, takes its orientation from its shape and stays in range', () => {
  const wide = resizedDevice(DEFAULT_DEVICE, { width: 900, height: 600 });
  assert.equal(wide.presetId, 'mobile_standard');
  assert.equal(wide.orientation, 'landscape');
  assert.equal(isCustomSize(wide), true);
  // A square has no shape to read, so it keeps what it was.
  assert.equal(resizedDevice(wide, { width: 600, height: 600 }).orientation, 'landscape');
  assert.equal(resizedDevice(DEFAULT_DEVICE, { width: 600, height: 600 }).orientation, 'portrait');
  const clamped = resizedDevice(DEFAULT_DEVICE, { width: 1, height: 99_999 });
  assert.deepEqual([clamped.width, clamped.height], [320, 2160]);
});

/** An `apply` that answers only when told to. */
function heldApply() {
  const sent: SetBrowserDevicePresetInput[] = [];
  const answers: (() => void)[] = [];
  return {
    sent,
    apply: (input: SetBrowserDevicePresetInput) => {
      sent.push(input);
      return new Promise<void>((resolve) => answers.push(resolve));
    },
    answer: async () => {
      answers.shift()!();
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

test('changes go out one at a time, and only the newest waiting one is sent', async () => {
  const held = heldApply();
  const sender = createDeviceSender(held.apply);
  const phone = presetDevice('mobile_standard');
  void sender.send(phone);
  void sender.send(resizedDevice(phone, { width: 500, height: 800 }));
  const last = sender.send(null);
  assert.equal(held.sent.length, 1);
  assert.equal(sender.pending(), null);

  await held.answer();
  assert.deepEqual(
    held.sent.map((input) => input.presetId),
    ['mobile_standard', 'responsive'],
  );
  await held.answer();
  await last;
  assert.equal(sender.pending(), undefined);
});

test('a waiting resize dies when another viewer turns the device off, a new device does not', async () => {
  const held = heldApply();
  const sender = createDeviceSender(held.apply);
  const phone = presetDevice('mobile_standard');
  void sender.send(phone);
  void sender.send(resizedDevice(phone, { width: 500, height: 800 }));
  sender.deviceTurnedOff();
  await held.answer();
  assert.equal(held.sent.length, 1);

  void sender.send(null);
  void sender.send(presetDevice('tablet_large'));
  sender.deviceTurnedOff();
  await held.answer();
  assert.equal(held.sent.at(-1)!.presetId, 'tablet_large');
  await held.answer();
});

test('a refused change does not block the next one', async () => {
  let calls = 0;
  const sender = createDeviceSender(() => {
    calls += 1;
    return calls === 1 ? Promise.reject(new Error('refused')) : Promise.resolve();
  });
  await assert.rejects(sender.send(DEFAULT_DEVICE));
  assert.equal(sender.pending(), undefined);
  await sender.send(DEFAULT_DEVICE);
  assert.equal(calls, 2);
});
