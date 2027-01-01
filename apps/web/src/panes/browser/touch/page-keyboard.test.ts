import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { BrowserPageFocus, BrowserStreamClientMessage } from '@isagi/shared/contracts';

import { pageTypingSink, RECENT_TAP_MS, tapOpensKeyboard } from './page-keyboard.js';

const box = { x: 10, y: 10, width: 100, height: 20 };
const field: BrowserPageFocus = { kind: 'field', password: false, ...box };
const tap = { point: { x: 500, y: 500 }, at: 1_000 };
const inside = { point: { x: 20, y: 20 }, at: 1_000 };

describe('which tap opens the keyboard', () => {
  const ask = (input: Partial<Parameters<typeof tapOpensKeyboard>[0]>) =>
    tapOpensKeyboard({ tap, now: 1_100, before: null, focus: field, ...input });

  it('the one a field answered, even after a slow round trip', () => {
    assert.equal(ask({}), true);
    assert.equal(ask({ now: 1_000 + RECENT_TAP_MS }), true);
  });

  it('not a page that focuses a field by itself, or much later', () => {
    assert.equal(ask({ tap: null }), false);
    assert.equal(ask({ now: 1_001 + RECENT_TAP_MS }), false);
  });

  it('not a focused field that only moved, unless it was what was tapped', () => {
    assert.equal(ask({ before: field }), false);
    assert.equal(ask({ before: field, tap: inside }), true);
  });

  it("never another site's frame", () => {
    assert.equal(ask({ focus: { kind: 'frame', ...box }, tap: inside }), false);
  });
});

it('types as keys where a page may listen for them, and as text otherwise', () => {
  const sent: BrowserStreamClientMessage[] = [];
  const sink = pageTypingSink(
    (message) => sent.push(message),
    () => true,
  );
  sink.text('a');
  sink.text('word');
  sink.text('é');
  sink.erase(2);
  sink.enter();
  assert.deepEqual(
    sent.map((message) =>
      message.type === 'key'
        ? `${message.action} ${message.key} ${message.windowsVirtualKeyCode}`
        : message.type === 'insertText'
          ? message.text
          : message.type,
    ),
    [
      'down a 65',
      'up a 65',
      'word',
      'é',
      'down Backspace 8',
      'up Backspace 8',
      'down Backspace 8',
      'up Backspace 8',
      'down Enter 13',
      'up Enter 13',
    ],
  );
});
