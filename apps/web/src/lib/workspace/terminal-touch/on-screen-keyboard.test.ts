import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { SENTINEL, typedChange } from '../../touch/typing.js';
import { installOnScreenKeyboard } from './on-screen-keyboard.js';

/**
 * A text field and a program at the other end of it. The program applies what it is sent the way a
 * line editor does, so each test checks the text it ends up with, not the bytes on the way.
 */
function typing() {
  const listeners = new Map<string, ((event: unknown) => void)[]>();
  const host = {
    addEventListener: (type: string, listener: (event: unknown) => void) =>
      listeners.set(type, [...(listeners.get(type) ?? []), listener]),
    removeEventListener: (type: string) => listeners.delete(type),
  };
  const field = { value: '', setSelectionRange: () => undefined };
  const sent: string[] = [];
  let line: string[] = [];
  const program = { lines: [] as string[], pastes: [] as string[], ctrl: false, live: true };
  const keyboard = installOnScreenKeyboard({
    host: host as never,
    field: field as never,
    ctrlArmed: () => program.ctrl,
    send: (data) => {
      if (!program.live) return false;
      sent.push(data);
      program.ctrl = false;
      for (const { segment } of new Intl.Segmenter().segment(data)) {
        if (segment === '\x7f') line.pop();
        else if (segment === '\r') {
          program.lines.push(line.join(''));
          line = [];
        } else line.push(segment);
      }
      return true;
    },
    paste: (text) => {
      program.pastes.push(text);
      return true;
    },
  });
  const emit = (type: string, event: Record<string, unknown> = {}) => {
    let reachedXterm = true;
    for (const listener of listeners.get(type) ?? [])
      listener({ type, stopPropagation: () => (reachedXterm = false), ...event });
    return reachedXterm;
  };
  return {
    field,
    sent,
    program,
    keyboard,
    emit,
    line: () => line.join(''),
    typed: () => field.value.replaceAll(SENTINEL, ''),
    /** What a phone keyboard does: an anonymous key, then the field holds new text. */
    edit: (text: string, keepSentinel = true) => {
      assert.equal(emit('keydown', { keyCode: 229, key: 'Unidentified' }), false);
      field.value = (keepSentinel ? SENTINEL : '') + text;
      assert.equal(emit('input'), false, 'xterm never sees it, so nothing is sent twice');
      emit('keyup', { keyCode: 229 });
    },
  };
}

describe('typing on a phone keyboard', () => {
  it('sends every letter as it is composed, once', () => {
    const t = typing();
    t.emit('compositionstart');
    for (const text of ['/', '/m', '/mo', '/mod']) {
      t.edit(text);
      assert.equal(t.line(), text);
    }
    t.emit('compositionend');
    assert.deepEqual(t.sent, ['/', 'm', 'o', 'd']);
  });

  it('follows an autocorrection that replaces a word already sent', () => {
    const t = typing();
    for (const text of ['t', 'te', 'teh']) t.edit(text);
    t.edit('the ');
    assert.equal(t.line(), 'the ');
    t.edit('the quikc');
    t.edit('the quick ');
    assert.equal(t.line(), 'the quick ');
  });

  it('follows deletion, a whole word at a time too, and past what was typed here', () => {
    const t = typing();
    t.edit('one two');
    t.edit('one tw');
    assert.equal(t.line(), 'one tw');
    t.edit('one ');
    t.edit('');
    assert.equal(t.line(), '');
    const before = t.sent.length;
    t.edit('', false);
    assert.deepEqual(t.sent.slice(before), ['\x7f'], 'backspace in an empty field still counts');
    t.edit('', false);
    assert.deepEqual(t.sent.slice(before), ['\x7f', '\x7f']);
  });

  it('takes one backspace to remove one emoji', () => {
    assert.deepEqual(typedChange('a👍🏽', 'a'), { erase: 1, text: '' });
    assert.deepEqual(typedChange('👩‍👩‍👧', ''), { erase: 1, text: '' });
  });

  it('ends a Japanese composition of several steps with the chosen text', () => {
    const t = typing();
    t.emit('compositionstart');
    for (const text of ['k', 'か', 'かn', 'かん', 'かんj', 'かんじ', '漢字', '感じ', '漢字']) {
      t.emit('compositionupdate');
      t.edit(text);
      assert.equal(t.line(), text);
    }
    t.emit('compositionend');
    assert.equal(t.line(), '漢字');
    t.emit('compositionstart');
    t.edit('漢字w');
    t.edit('漢字を');
    t.emit('compositionend');
    assert.equal(t.line(), '漢字を');
  });

  it('handles a browser that reports the last input after the composition ends', () => {
    const t = typing();
    t.emit('compositionstart');
    t.edit('か');
    t.field.value = `${SENTINEL}蚊`;
    t.emit('compositionend');
    t.emit('input');
    assert.equal(t.line(), '蚊');
  });

  it('turns a line break into Enter and starts afresh', () => {
    const t = typing();
    t.edit('ls');
    t.edit('ls\n');
    assert.deepEqual(t.program.lines, ['ls']);
    assert.equal(t.typed(), '');
    t.edit('pwd');
    assert.equal(t.line(), 'pwd');
  });

  it('pastes several lines at once as a paste', () => {
    const t = typing();
    t.edit('one\ntwo');
    assert.deepEqual(t.program.pastes, ['one\ntwo']);
    assert.deepEqual(t.sent, []);
  });

  it('never edits across a held Ctrl, another key, or a send that was refused', () => {
    const t = typing();
    t.edit('ab');
    t.program.ctrl = true;
    t.edit('abc');
    assert.equal(t.sent.at(-1), 'c');
    assert.equal(t.typed(), '', 'the letter is not text in the program');

    t.edit('x');
    t.keyboard.reset();
    assert.equal(t.typed(), '');

    t.program.live = false;
    t.edit('lost');
    t.program.live = true;
    t.edit('k');
    assert.equal(t.sent.at(-1), 'k', 'refused text is not taken back later');
  });

  it('leaves keys with an identity to xterm', () => {
    const t = typing();
    assert.equal(t.emit('keydown', { keyCode: 65, key: 'A' }), true);
    t.field.value = `${SENTINEL}A`;
    assert.equal(t.emit('input'), true);
    assert.deepEqual(t.sent, [], 'xterm sent it');
    t.emit('keyup');
    t.edit('Ab');
    assert.deepEqual(t.sent, ['b']);
    assert.equal(t.emit('keydown', { keyCode: 13, key: 'Enter' }), true);
    assert.equal(t.typed(), '');
  });
});
