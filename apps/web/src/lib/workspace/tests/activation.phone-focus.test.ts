import assert from 'node:assert/strict';
import test from 'node:test';

import { AtomRegistry } from 'effect/reactivity';

import { setShellKind } from '../../shell/index.js';
import {
  focusProgrammatically,
  paneFocusAllowed,
  programmaticTextFocusAllowed,
} from '../activation.js';
import { enterPhoneOverlay } from '../store.js';

function fakeElement(tagName: string, attrs: Record<string, string> = {}) {
  let focused = 0;
  const el = {
    tagName: tagName.toUpperCase(),
    getAttribute: (name: string) => attrs[name] ?? null,
    focus: () => {
      focused += 1;
    },
  };
  return {
    el: el as unknown as HTMLElement,
    get focused() {
      return focused;
    },
  };
}

test('paneFocusAllowed tracks phone overlays while staying true on phone when no overlay is open', () => {
  const registry = AtomRegistry.make();
  setShellKind(registry, 'phone');

  assert.equal(paneFocusAllowed(registry), true);
  assert.equal(programmaticTextFocusAllowed(registry), false);

  const releaseFirst = enterPhoneOverlay(registry);
  assert.equal(paneFocusAllowed(registry), false);

  const releaseSecond = enterPhoneOverlay(registry);
  assert.equal(paneFocusAllowed(registry), false);

  releaseFirst();
  // Calling release twice is a no-op
  releaseFirst();
  assert.equal(paneFocusAllowed(registry), false);

  releaseSecond();
  assert.equal(paneFocusAllowed(registry), true);
});

test('focusProgrammatically allows text entry on desktop and suppresses it without fallback on phone', () => {
  const registry = AtomRegistry.make();
  const textarea = fakeElement('textarea');
  const textInput = fakeElement('input', { type: 'text' });
  const button = fakeElement('button');
  const div = fakeElement('div');

  // Desktop: everything focuses
  setShellKind(registry, 'desktop');
  assert.equal(programmaticTextFocusAllowed(registry), true);
  assert.equal(focusProgrammatically(registry, textarea.el), true);
  assert.equal(focusProgrammatically(registry, textInput.el), true);
  assert.equal(focusProgrammatically(registry, button.el), true);
  assert.equal(focusProgrammatically(registry, div.el), true);
  assert.equal(textarea.focused, 1);
  assert.equal(textInput.focused, 1);
  assert.equal(button.focused, 1);
  assert.equal(div.focused, 1);

  // Phone: text entry suppressed (no-op), non-text targets still focus
  setShellKind(registry, 'phone');
  assert.equal(programmaticTextFocusAllowed(registry), false);
  assert.equal(focusProgrammatically(registry, textarea.el), false);
  assert.equal(focusProgrammatically(registry, textInput.el), false);
  assert.equal(focusProgrammatically(registry, button.el), true);
  assert.equal(focusProgrammatically(registry, div.el), true);
  assert.equal(textarea.focused, 1);
  assert.equal(textInput.focused, 1);
  assert.equal(button.focused, 2);
  assert.equal(div.focused, 2);
});
