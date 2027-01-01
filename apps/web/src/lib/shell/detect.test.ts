import assert from 'node:assert/strict';
import test from 'node:test';

import { AtomRegistry } from 'effect/reactivity';

import {
  applyDocumentShell,
  detectShellKind,
  isPhoneShell,
  setShellKind,
  shellKindAtom,
} from './detect.js';

test('detectShellKind classifies phones upright and sideways as phone', () => {
  assert.equal(
    detectShellKind({ coarsePrimaryPointer: true, screenWidth: 390, screenHeight: 844 }),
    'phone',
  );
  assert.equal(
    detectShellKind({ coarsePrimaryPointer: true, screenWidth: 844, screenHeight: 390 }),
    'phone',
  );
  assert.equal(
    detectShellKind({ coarsePrimaryPointer: true, screenWidth: 412, screenHeight: 915 }),
    'phone',
  );
});

test('detectShellKind classifies tablets, touch laptops, and narrow desktop windows as desktop', () => {
  // Tablet (iPad Mini / iPad)
  assert.equal(
    detectShellKind({ coarsePrimaryPointer: true, screenWidth: 744, screenHeight: 1133 }),
    'desktop',
  );
  assert.equal(
    detectShellKind({ coarsePrimaryPointer: true, screenWidth: 600, screenHeight: 960 }),
    'desktop',
  );
  // Touch laptop with coarse primary pointer
  assert.equal(
    detectShellKind({ coarsePrimaryPointer: true, screenWidth: 1440, screenHeight: 900 }),
    'desktop',
  );
  // Narrow desktop window (fine primary pointer, even if screen were tiny)
  assert.equal(
    detectShellKind({ coarsePrimaryPointer: false, screenWidth: 390, screenHeight: 844 }),
    'desktop',
  );
  assert.equal(
    detectShellKind({ coarsePrimaryPointer: false, screenWidth: 1920, screenHeight: 1080 }),
    'desktop',
  );
  // Degenerate zero dimensions
  assert.equal(
    detectShellKind({ coarsePrimaryPointer: true, screenWidth: 0, screenHeight: 0 }),
    'desktop',
  );
});

test('setShellKind seeds the atom and updates the root styling attribute', () => {
  const registry = AtomRegistry.make();
  const root = { dataset: {} as DOMStringMap };

  assert.equal(registry.get(shellKindAtom), 'desktop');
  assert.equal(isPhoneShell(registry), false);

  setShellKind(registry, 'phone', root);
  assert.equal(registry.get(shellKindAtom), 'phone');
  assert.equal(isPhoneShell(registry), true);
  assert.equal(root.dataset.shell, 'phone');

  applyDocumentShell('desktop', root);
  assert.equal(root.dataset.shell, 'desktop');
});
