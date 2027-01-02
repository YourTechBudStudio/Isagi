import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createFramePresenter } from './frame-presenter.js';

const real = {
  request: globalThis.requestAnimationFrame,
  cancel: globalThis.cancelAnimationFrame,
};
let pending: FrameRequestCallback | null = null;

const refresh = () => {
  const callback = pending;
  pending = null;
  callback?.(0);
};

const setup = () => {
  const shown: number[] = [];
  const discarded: number[] = [];
  const presenter = createFramePresenter<number>(
    (frame) => shown.push(frame),
    (frame) => discarded.push(frame),
  );
  return { shown, discarded, presenter };
};

describe('createFramePresenter', () => {
  beforeEach(() => {
    globalThis.requestAnimationFrame = (callback) => {
      pending = callback;
      return 1;
    };
    globalThis.cancelAnimationFrame = () => {
      pending = null;
    };
  });
  afterEach(() => {
    globalThis.requestAnimationFrame = real.request;
    globalThis.cancelAnimationFrame = real.cancel;
    pending = null;
  });

  it('spreads frames that arrive together over separate refreshes', () => {
    const { shown, discarded, presenter } = setup();
    presenter.push(1);
    presenter.push(2);
    assert.deepEqual(shown, []);
    refresh();
    assert.deepEqual(shown, [1]);
    refresh();
    assert.deepEqual(shown, [1, 2]);
    assert.deepEqual(discarded, []);
  });

  it('discards the oldest rather than fall further behind', () => {
    const { shown, discarded, presenter } = setup();
    for (const frame of [1, 2, 3, 4]) presenter.push(frame);
    refresh();
    refresh();
    assert.deepEqual(discarded, [1, 2]);
    assert.deepEqual(shown, [3, 4]);
  });

  it('gives back a wait that covers no gap', () => {
    const { shown, discarded, presenter } = setup();
    presenter.push(0);
    for (let frame = 1; frame <= 200; frame++) {
      presenter.push(frame);
      refresh();
    }
    assert.equal(discarded.length, 1);
    assert.equal(shown.at(-1), 200, 'the newest frame no longer waits');
  });

  it('asks for no refresh while nothing arrives', () => {
    const { shown, presenter } = setup();
    presenter.push(1);
    refresh();
    refresh();
    assert.equal(pending, null);
    presenter.push(2);
    refresh();
    assert.deepEqual(shown, [1, 2]);
  });

  it('discards what is left when it is disposed', () => {
    const { shown, discarded, presenter } = setup();
    presenter.push(1);
    presenter.dispose();
    assert.equal(pending, null);
    assert.deepEqual(discarded, [1]);
    assert.deepEqual(shown, []);
  });
});
