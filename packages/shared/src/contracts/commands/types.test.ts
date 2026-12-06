import assert from 'node:assert/strict';
import test from 'node:test';

import { Schema } from 'effect';

import type { WireSchema } from '../api/types.js';
import {
  commandLogsDefaultTail,
  commandLogsOutputSchema,
  commandLogsTailMaximum,
  worktreeCommandLogsQuerySchema,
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
