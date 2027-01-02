import assert from 'node:assert/strict';
import test from 'node:test';

import type { BrowserStreamClientMessage } from '@isagi/shared/contracts';

import { mergeWaitingInput } from '../session/merge-input.js';

const wheel = (deltaY: number, modifiers = 0): BrowserStreamClientMessage => ({
  type: 'wheel',
  x: deltaY,
  y: 1,
  deltaX: 1,
  deltaY,
  modifiers,
});
const mouse = (
  action: 'move' | 'down' | 'up',
  x: number,
  buttons = 0,
): BrowserStreamClientMessage => ({
  type: 'mouse',
  action,
  x,
  y: 1,
  button: 'none',
  buttons,
  clickCount: 0,
  modifiers: 0,
});

test('waiting scrolls add up and waiting moves keep only where the pointer ended', () => {
  assert.deepEqual(mergeWaitingInput([wheel(10), wheel(-4), wheel(7)]), [
    { ...wheel(7), deltaX: 3, deltaY: 13 },
  ]);
  assert.deepEqual(mergeWaitingInput([mouse('move', 1), mouse('move', 2)]), [mouse('move', 2)]);
  assert.deepEqual(mergeWaitingInput([]), []);
});

test('nothing is merged across a click, a pressed button or a modifier', () => {
  for (const messages of [
    [mouse('move', 1), mouse('down', 1, 1), mouse('move', 5, 1), mouse('up', 5)],
    [mouse('move', 1), mouse('move', 2, 1)],
    [wheel(5), mouse('down', 1), wheel(5)],
    [wheel(5), wheel(5, 2)],
  ]) {
    assert.deepEqual(mergeWaitingInput(messages), messages);
  }
});
