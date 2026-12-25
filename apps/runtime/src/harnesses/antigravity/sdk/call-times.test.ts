import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgyTranscriptLine, type AgyTranscriptStep } from '../transcript.js';
import { replayCallTimes } from './call-times.js';

const iso = (at: number) => new Date(at).toISOString();
const step = (record: Record<string, unknown>): AgyTranscriptStep =>
  parseAgyTranscriptLine(JSON.stringify(record))!;
const calls = (at: number, ...names: readonly string[]) =>
  step({
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: iso(at),
    tool_calls: names.map((name) => ({ name, args: {} })),
  });
const ran = (startedAt: number, endedAt: number) =>
  step({
    type: 'GENERIC',
    status: 'DONE',
    created_at: iso(startedAt),
    content: `Created At: ${iso(startedAt)}\nCompleted At: ${iso(endedAt)}\nok`,
  });
const handedOver = (startedAt: number) =>
  step({
    type: 'GENERIC',
    status: 'RUNNING',
    created_at: iso(startedAt),
    content: 'Tool is running as a background task with task id: x/task-1',
  });

test('each replayed call takes the times of the transcript call in its place', () => {
  const times = replayCallTimes(
    [
      { id: 'a', name: 'run_command' },
      { id: 'b', name: 'view_file' },
      { id: 'c', name: 'run_command' },
    ],
    [
      calls(1_000, 'run_command', 'view_file'),
      ran(2_000, 97_000),
      ran(97_000, 98_000),
      calls(99_000, 'run_command'),
      handedOver(100_000),
    ],
  );
  assert.deepEqual(times.get('a'), { startedAt: 2_000, endedAt: 97_000 });
  assert.deepEqual(times.get('b'), { startedAt: 97_000, endedAt: 98_000 });
  assert.deepEqual(times.get('c'), { startedAt: 100_000, endedAt: null });
});

test('a tool replayed a different number of times than recorded gets no times', () => {
  const times = replayCallTimes(
    [
      { id: 'a', name: 'run_command' },
      { id: 'b', name: 'run_command' },
      { id: 'c', name: 'view_file' },
    ],
    [calls(1_000, 'run_command', 'view_file'), ran(2_000, 3_000), ran(3_000, 4_000)],
  );
  assert.deepEqual([...times.keys()], ['c']);
});
