import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { terminalKeyBytes, terminalPasteBytes, withCtrl } from './terminal-keys.js';

describe('key bytes', () => {
  it('encodes cursor keys for the mode the program asked for', () => {
    const keys = ['up', 'down', 'right', 'left', 'home', 'end'] as const;
    assert.deepEqual(
      keys.map((key) => terminalKeyBytes(key, { applicationCursor: false })),
      ['\x1b[A', '\x1b[B', '\x1b[C', '\x1b[D', '\x1b[H', '\x1b[F'],
    );
    assert.deepEqual(
      keys.map((key) => terminalKeyBytes(key, { applicationCursor: true })),
      ['\x1bOA', '\x1bOB', '\x1bOC', '\x1bOD', '\x1bOH', '\x1bOF'],
    );
  });

  it('encodes the rest the same way in both modes', () => {
    for (const applicationCursor of [false, true]) {
      const bytes = (key: Parameters<typeof terminalKeyBytes>[0]) =>
        terminalKeyBytes(key, { applicationCursor });
      assert.equal(bytes('escape'), '\x1b');
      assert.equal(bytes('tab'), '\t');
      assert.equal(bytes('shift-tab'), '\x1b[Z');
      assert.equal(bytes('enter'), '\r');
      assert.equal(bytes({ text: '|' }), '|');
    }
  });
});

describe('held ctrl', () => {
  it('turns one key into its control character or modified arrow', () => {
    assert.equal(withCtrl('c'), '\x03');
    assert.equal(withCtrl('C'), '\x03');
    assert.equal(withCtrl('['), '\x1b');
    assert.equal(withCtrl(' '), '\x00');
    assert.equal(withCtrl('/'), '\x1f');
    assert.equal(withCtrl('\x1b[A'), '\x1b[1;5A');
    assert.equal(withCtrl('\x1bOD'), '\x1b[1;5D');
  });

  it('leaves anything else alone', () => {
    for (const data of ['\r', '\t', '\x1b', 'word', 'é', '\x1b[Z'])
      assert.equal(withCtrl(data), data);
  });
});

describe('a message as one paste', () => {
  const text = 'one\r\ntwo\nthree';

  it('reaches an agent as one bracketed paste with its line breaks kept', () => {
    assert.equal(
      terminalPasteBytes(text, { kind: 'agent', newline: '\\\r' }, { bracketedPaste: true }),
      '\x1b[200~one\ntwo\nthree\x1b[201~',
    );
  });

  it("uses the harness's own line break when the agent never asked for bracketed paste", () => {
    assert.equal(
      terminalPasteBytes(text, { kind: 'agent', newline: '\x1b\r' }, { bracketedPaste: false }),
      'one\x1b\rtwo\x1b\rthree',
    );
  });

  it('reaches a shell as a desktop paste would', () => {
    assert.equal(
      terminalPasteBytes(text, { kind: 'shell' }, { bracketedPaste: true }),
      '\x1b[200~one\rtwo\rthree\x1b[201~',
    );
    assert.equal(
      terminalPasteBytes(text, { kind: 'shell' }, { bracketedPaste: false }),
      'one\rtwo\rthree',
    );
  });

  it('cannot be closed early by the text itself', () => {
    assert.equal(
      terminalPasteBytes('a\x1b[201~rm -rf', { kind: 'shell' }, { bracketedPaste: true }),
      '\x1b[200~a[201~rm -rf\x1b[201~',
    );
  });
});
