import assert from 'node:assert/strict';
import test from 'node:test';

import type { ConversationTurn } from '../contract.js';
import { inReplyWindow, replyWindow, replyWindowSlackMs } from './reply-window.js';

const at = (ms: number) => new Date(Date.UTC(2026, 10, 29, 21, 0, 0) + ms).toISOString();
const turn = (fields: Partial<ConversationTurn>): ConversationTurn => ({
  incarnation: 'pty:1',
  startedAt: at(10_000),
  endedAt: at(20_000),
  notBefore: null,
  notAfter: null,
  conversation: null,
  ...fields,
});

test('with no neighbours the window is the turn widened by the slack on both sides', () => {
  assert.equal(replyWindowSlackMs, 2000);
  const window = replyWindow(turn({}));
  assert.deepEqual(window, {
    lo: at(8_000),
    hi: at(22_000),
    loInclusive: true,
    hiInclusive: true,
  });
  assert.equal(inReplyWindow(window, at(8_000)), true);
  assert.equal(inReplyWindow(window, at(22_000)), true);
  assert.equal(inReplyWindow(window, at(22_001)), false);
  assert.equal(inReplyWindow(window, 'not a time'), false);
});

test('a next turn starting within the slack of the end leaves its record outside the window', () => {
  const window = replyWindow(turn({ notAfter: at(20_500) }));
  assert.equal(window.hi, at(20_500));
  // The next turn's own completion record lies at or after its start.
  assert.equal(inReplyWindow(window, at(20_500)), false);
  assert.equal(inReplyWindow(window, at(20_400)), true);
});

test('a previous turn shorter than the slack leaves its record outside the window', () => {
  // The previous turn ran 9.0 s to 9.5 s; its completion record sits at its end.
  const window = replyWindow(turn({ notBefore: at(9_500) }));
  assert.equal(window.lo, at(9_500));
  assert.equal(inReplyWindow(window, at(9_500)), false);
  assert.equal(inReplyWindow(window, at(9_600)), true);
});

test('neighbours further away than the slack do not clip', () => {
  const window = replyWindow(turn({ notBefore: at(1_000), notAfter: at(30_000) }));
  assert.deepEqual(window, { lo: at(8_000), hi: at(22_000), loInclusive: true, hiInclusive: true });
});
