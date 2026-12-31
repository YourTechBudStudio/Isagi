import assert from 'node:assert/strict';
import test from 'node:test';

import { createPhoneViewportTracker } from './viewport.js';

test('short phone keyboard shrink below innerWidth still detects keyboardOpen', () => {
  const tracker = createPhoneViewportTracker();

  // Short phone upright: 360x640
  const initial = tracker.sample({
    width: 360,
    height: 640,
    scale: 1,
    offsetTop: 0,
    textInputFocused: false,
    reason: 'init',
  });
  assert.equal(initial.height, 640);
  assert.equal(initial.keyboardOpen, false);

  // Android resizes-content shrinks height to 340 (< width 360); baseline must stay on width 360.
  const withKeyboard = tracker.sample({
    width: 360,
    height: 340,
    scale: 1,
    offsetTop: 0,
    textInputFocused: true,
    reason: 'resize',
  });
  assert.equal(withKeyboard.height, 340);
  assert.equal(withKeyboard.keyboardOpen, true);
});

test('moving focus between two text inputs while keyboard stays open preserves keyboardOpen', () => {
  const tracker = createPhoneViewportTracker();

  tracker.sample({
    width: 390,
    height: 844,
    scale: 1,
    offsetTop: 0,
    textInputFocused: false,
    reason: 'init',
  });

  const firstInput = tracker.sample({
    width: 390,
    height: 520,
    scale: 1,
    offsetTop: 0,
    textInputFocused: true,
    reason: 'resize',
  });
  assert.equal(firstInput.keyboardOpen, true);

  // Transient focusout must not lower the baseline to 520.
  const betweenInputs = tracker.sample({
    width: 390,
    height: 520,
    scale: 1,
    offsetTop: 0,
    textInputFocused: false,
    reason: 'focusout',
  });
  assert.equal(betweenInputs.keyboardOpen, false);

  // Focusing the second input immediately sees the original 844 baseline.
  const secondInput = tracker.sample({
    width: 390,
    height: 520,
    scale: 1,
    offsetTop: 0,
    textInputFocused: true,
    reason: 'focusin',
  });
  assert.equal(secondInput.keyboardOpen, true);
});

test('pinch zoom or iOS auto-zoom does not shrink shell height or falsely report keyboardOpen', () => {
  const tracker = createPhoneViewportTracker();

  tracker.sample({
    width: 390,
    height: 844,
    scale: 1,
    offsetTop: 0,
    textInputFocused: false,
    reason: 'init',
  });

  // Zoomed 1.5x: visualViewport.height is ~563, but unzoomed layout height is 845.
  const zoomed = tracker.sample({
    width: 390,
    height: 563,
    scale: 1.5,
    offsetTop: 40,
    textInputFocused: true,
    reason: 'resize',
  });
  assert.equal(zoomed.height, 845);
  assert.equal(zoomed.keyboardOpen, false);
});

test('address bar shrink and split-screen resize without text focus do not report keyboardOpen', () => {
  const tracker = createPhoneViewportTracker();

  tracker.sample({
    width: 390,
    height: 844,
    scale: 1,
    offsetTop: 0,
    textInputFocused: false,
    reason: 'init',
  });

  // Small address-bar shrink while focused
  const addressBar = tracker.sample({
    width: 390,
    height: 760,
    scale: 1,
    offsetTop: 0,
    textInputFocused: true,
    reason: 'resize',
  });
  assert.equal(addressBar.keyboardOpen, false);

  // Split-screen resize without text focus lowers baseline
  const splitScreen = tracker.sample({
    width: 390,
    height: 420,
    scale: 1,
    offsetTop: 0,
    textInputFocused: false,
    reason: 'resize',
  });
  assert.equal(splitScreen.keyboardOpen, false);

  // Focusing in split-screen without further shrink is not a keyboard
  const focusedInSplit = tracker.sample({
    width: 390,
    height: 420,
    scale: 1,
    offsetTop: 0,
    textInputFocused: true,
    reason: 'focusin',
  });
  assert.equal(focusedInSplit.keyboardOpen, false);
});
