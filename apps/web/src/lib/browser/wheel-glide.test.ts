import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createWheelGlide, isWheelNotch } from './wheel-glide.js';

const FRAME = 1_000 / 60;

describe('createWheelGlide', () => {
  it('pays a notch out over several refreshes and loses none of it', () => {
    const glide = createWheelGlide();
    glide.add({ x: 0, y: 100 }, true);
    const steps: number[] = [];
    for (let now = 0; glide.pending() && steps.length < 60; now += FRAME) {
      steps.push(glide.step(now)?.y ?? 0);
    }
    assert.equal(
      steps.reduce((sum, step) => sum + step, 0),
      100,
    );
    assert.ok(steps.length >= 6 && steps.length <= 15, `${steps.length} refreshes`);
    assert.ok(steps[0]! >= 30, 'the page answers at once');
    assert.ok(steps.every((step, i) => i === 0 || step <= steps[i - 1]!));
  });

  it('keeps moving between notches that arrive fifteen times a second', () => {
    const glide = createWheelGlide();
    let still = 0;
    for (let frame = 0; frame < 120; frame++) {
      if (frame % 4 === 0) glide.add({ x: 0, y: -100 }, true);
      if (glide.step(frame * FRAME) === null) still += 1;
    }
    assert.equal(still, 0);
  });

  it('passes fine scrolling straight through', () => {
    const glide = createWheelGlide();
    glide.add({ x: 3, y: 40 }, false);
    glide.add({ x: 0, y: 5 }, false);
    assert.deepEqual(glide.step(0), { x: 3, y: 45 });
    assert.equal(glide.pending(), false);
    assert.equal(glide.step(FRAME), null);
  });

  it('finishes at once for input that follows', () => {
    const glide = createWheelGlide();
    glide.add({ x: 0, y: 100 }, true);
    const first = glide.step(0)!.y;
    assert.deepEqual(glide.finish(), { x: 0, y: 100 - first });
    assert.equal(glide.finish(), null);
  });
});

describe('isWheelNotch', () => {
  it('tells a wheel from a trackpad', () => {
    const base = { deltaMode: 0, deltaX: 0 };
    assert.equal(isWheelNotch({ ...base, deltaY: 100, wheelDeltaY: -120 }), true);
    assert.equal(isWheelNotch({ ...base, deltaY: 120, wheelDeltaY: -120 }), true);
    assert.equal(isWheelNotch({ ...base, deltaY: 40, wheelDeltaY: -120 }), false);
    assert.equal(isWheelNotch({ ...base, deltaY: 7, wheelDeltaY: -21 }), false);
    assert.equal(isWheelNotch({ deltaMode: 1, deltaX: 0, deltaY: 3 }), true);
    assert.equal(isWheelNotch({ ...base, deltaY: 30 }), false);
  });
});
