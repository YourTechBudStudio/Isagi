import assert from 'node:assert/strict';
import test from 'node:test';

import { fixtureReports, linesThrough, replayTerminal } from '../capture-fixtures.js';
import { piTerminalDriver } from './terminal/terminal.js';

const session = { id: 1, harness: 'pi' as const, cwd: '/capture' };
const lines = () => fixtureReports('pi', 'answered');
const t = (clock: string) => `2026-11-29T21:${clock}Z`;

test('ready at the first report (after the handshake)', () => {
  assert.equal(
    replayTerminal(piTerminalDriver, lines(), { session }).state.readyAt,
    t('03:57.210'),
  );
});

test('a normal turn ends on done', () => {
  const turns = replayTerminal(piTerminalDriver, lines(), { session }).state.turns;
  assert.deepEqual(turns[0], {
    startedAt: t('04:05.301'),
    end: { at: t('04:06.826'), outcome: 'ended' },
    interrupted: false,
  });
});

test('/new after done reports idle, which opens no turn', () => {
  const afterNew = replayTerminal(piTerminalDriver, linesThrough(lines(), t('04:15.000')), {
    session,
  });
  assert.equal(afterNew.state.turns.length, 1);
  assert.equal(afterNew.state.activity, 'idle');
});

test('Esc gives idle, distinguishable from done: the turn is interrupted', () => {
  const escaped = replayTerminal(piTerminalDriver, linesThrough(lines(), t('04:30.000')), {
    session,
  });
  assert.equal(escaped.state.turns.length, 2);
  assert.deepEqual(escaped.state.turns[1], {
    startedAt: t('04:18.015'),
    end: null,
    interrupted: true,
  });
  assert.equal(escaped.state.attention, 'waiting');
});

test('/new while idle reports nothing, and exit clear gives nothing and no degradation', () => {
  const full = replayTerminal(piTerminalDriver, lines(), { session });
  assert.equal(full.state.turns.length, 2);
  assert.deepEqual(full.result.degraded, []);
  assert.equal(full.state.activity, 'interrupted');
});
