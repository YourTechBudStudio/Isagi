import assert from 'node:assert/strict';
import test from 'node:test';

import { Schema } from 'effect';

import type { WireSchema } from '../api/types.js';
import { parsePositiveDurationMs } from '../scalars.js';
import {
  commandGracePeriodMaxMs,
  commandLogsDefaultTail,
  commandLogsOutputSchema,
  commandLogsTailMaximum,
  worktreeCommandLogsQuerySchema,
  worktreeCommandStopInputSchema,
} from './types.js';

const decode = <S extends WireSchema>(schema: S, value: unknown): S['Type'] =>
  Schema.decodeUnknownSync(schema)(value);

test('worktreeCommandLogsQuerySchema accepts string or numeric commandName and enforces tail bounds', () => {
  assert.equal(commandLogsDefaultTail, 200);
  assert.equal(commandLogsTailMaximum, 2_000);

  assert.deepEqual(decode(worktreeCommandLogsQuerySchema, { commandName: 'dev' }), {
    commandName: 'dev',
  });
  assert.deepEqual(decode(worktreeCommandLogsQuerySchema, { commandName: 8080, tail: 1 }), {
    commandName: '8080',
    tail: 1,
  });
  assert.deepEqual(
    decode(worktreeCommandLogsQuerySchema, { commandName: 'dev', tail: commandLogsTailMaximum }),
    { commandName: 'dev', tail: 2_000 },
  );

  for (const invalidTail of [0, -1, 1.5, commandLogsTailMaximum + 1]) {
    assert.throws(
      () => decode(worktreeCommandLogsQuerySchema, { commandName: 'dev', tail: invalidTail }),
      `tail ${invalidTail} should be rejected`,
    );
  }
});

test('commandLogsOutputSchema decodes idle and populated log responses', () => {
  const output = decode(commandLogsOutputSchema, {
    worktreeId: 3,
    commandName: 'dev',
    status: 'idle',
    latestRun: null,
    lines: [],
    truncated: false,
  });
  assert.equal(output.status, 'idle');
  assert.deepEqual(output.lines, []);
  assert.equal(output.truncated, false);
});

test('parsePositiveDurationMs parses positive ms/s/m/h values and rejects zero or malformed inputs', () => {
  assert.deepEqual(parsePositiveDurationMs('500ms'), { ok: true, ms: 500 });
  assert.deepEqual(parsePositiveDurationMs('10s'), { ok: true, ms: 10_000 });
  assert.deepEqual(parsePositiveDurationMs('2m'), { ok: true, ms: 120_000 });
  assert.deepEqual(parsePositiveDurationMs('1h'), { ok: true, ms: 3_600_000 });
  assert.deepEqual(parsePositiveDurationMs(' 15S '), { ok: true, ms: 15_000 });
  assert.deepEqual(parsePositiveDurationMs('00500MS'), { ok: true, ms: 500 });
  assert.deepEqual(
    parsePositiveDurationMs('4m', { maxMs: commandGracePeriodMaxMs, maxLabel: '4m' }),
    {
      ok: true,
      ms: 240_000,
    },
  );
  assert.equal(
    parsePositiveDurationMs('5m', { maxMs: commandGracePeriodMaxMs, maxLabel: '4m' }).ok,
    false,
  );

  for (const invalid of [
    '',
    '   ',
    '0ms',
    '0s',
    '00h',
    '-5s',
    '1.5s',
    '10',
    '10d',
    'abc',
    '99999999999999999h',
  ]) {
    const parsed = parsePositiveDurationMs(invalid);
    assert.equal(parsed.ok, false, `expected ${JSON.stringify(invalid)} to be rejected`);
  }
});

test('worktreeCommandStopInputSchema validates gracePeriodMs and rejects force: true combined with gracePeriodMs', () => {
  assert.deepEqual(decode(worktreeCommandStopInputSchema, { commandName: 'dev' }), {
    commandName: 'dev',
  });
  assert.deepEqual(
    decode(worktreeCommandStopInputSchema, { commandName: 'dev', gracePeriodMs: 30_000 }),
    { commandName: 'dev', gracePeriodMs: 30_000 },
  );
  assert.deepEqual(decode(worktreeCommandStopInputSchema, { commandName: 'dev', force: true }), {
    commandName: 'dev',
    force: true,
  });
  assert.deepEqual(
    decode(worktreeCommandStopInputSchema, {
      commandName: 'dev',
      force: false,
      gracePeriodMs: 5_000,
    }),
    { commandName: 'dev', force: false, gracePeriodMs: 5_000 },
  );

  assert.throws(() =>
    decode(worktreeCommandStopInputSchema, {
      commandName: 'dev',
      force: true,
      gracePeriodMs: 5_000,
    }),
  );
  assert.deepEqual(
    decode(worktreeCommandStopInputSchema, {
      commandName: 'dev',
      gracePeriodMs: commandGracePeriodMaxMs,
    }),
    { commandName: 'dev', gracePeriodMs: commandGracePeriodMaxMs },
  );
  for (const invalidGrace of [0, -1, 1.5, commandGracePeriodMaxMs + 1, '10s']) {
    assert.throws(
      () =>
        decode(worktreeCommandStopInputSchema, { commandName: 'dev', gracePeriodMs: invalidGrace }),
      `gracePeriodMs ${String(invalidGrace)} should be rejected`,
    );
  }
});
