import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgyTranscriptLine } from '../transcript.js';
import {
  backgroundTaskRecords,
  backgroundTasksStoppedNotice,
  subagentStretches,
  type AgyAgentMessage,
  type AgyStepTime,
  type AgySubagentNativeStatus,
} from './brain-records.js';

const parent = '00000000-0000-4000-8000-000000000001';
const child = '00000000-0000-4000-8000-000000000002';
const hours = 3 * 3_600_000;

const message = (sender: string, timestamp: number, content = 'text'): AgyAgentMessage => ({
  id: `${sender}-${timestamp}`,
  sender,
  recipient: sender === parent ? child : parent,
  priority: null,
  timestamp,
  content,
  toolCall: null,
  isSystemStopNotice: sender === 'system',
  isForceCancelNotice: sender === 'system' && content.includes('force cancellation'),
});
const work = (at: number): AgyStepTime => ({ at, terminal: false });
const reply = (at: number): AgyStepTime => ({ at, terminal: true });

const stretches = (input: {
  readonly status: AgySubagentNativeStatus;
  readonly steps: readonly AgyStepTime[];
  readonly dispatches?: readonly number[];
  readonly parentInbox?: readonly AgyAgentMessage[];
}) =>
  subagentStretches({
    status: input.status,
    parentInbox: input.parentInbox ?? [],
    childInbox: (input.dispatches ?? [1_000]).map((at) => message(parent, at)),
    parentConversationId: parent,
    childConversationId: child,
    steps: input.steps,
  });

test('a finished subagent worked from its dispatch to its last step', () => {
  assert.deepEqual(stretches({ status: 'completed', steps: [work(2_000), reply(96_000)] }), [
    { state: 'ended', startedAt: 1_000, endedAt: 96_000 },
  ]);
});

test('a subagent cut off by a restart lasted until its last step, not until agy came back to say so', () => {
  const restarted = message('system', 60_000 + hours, 'stopped due to a restart');
  assert.deepEqual(
    stretches({ status: 'stopped', steps: [work(60_000)], parentInbox: [restarted] }),
    [{ state: 'endUnknown', startedAt: 1_000, lastSeenAt: 60_000 }],
  );
});

test('a force cancellation is a real end', () => {
  const cancelled = message('system', 65_000, 'stopped due to user force cancellation');
  assert.deepEqual(
    stretches({ status: 'stopped', steps: [work(60_000)], parentInbox: [cancelled] }),
    [{ state: 'ended', startedAt: 1_000, endedAt: 65_000 }],
  );
});

test('a revived subagent has a stretch for each time it worked, without the time between', () => {
  const back = 60_000 + hours;
  assert.deepEqual(
    stretches({
      status: 'completed',
      dispatches: [1_000, back + 1_000],
      steps: [work(60_000), work(back + 2_000), reply(back + 41_000)],
      parentInbox: [message('system', back, 'stopped due to a restart')],
    }),
    [
      { state: 'endUnknown', startedAt: 1_000, lastSeenAt: 60_000 },
      { state: 'ended', startedAt: back + 1_000, endedAt: back + 41_000 },
    ],
  );
});

test('a message to a subagent that is still working does not split its stretch', () => {
  assert.deepEqual(
    stretches({ status: 'running', dispatches: [1_000, 5_000], steps: [work(2_000)] }),
    [{ state: 'running', startedAt: 1_000 }],
  );
});

test('a subagent that left no times is of unknown length', () => {
  assert.deepEqual(stretches({ status: 'stopped', dispatches: [], steps: [] }), [
    { state: 'endUnknown', startedAt: null, lastSeenAt: null },
  ]);
});

test('only a force cancellation dates the end of the tasks a stop notice names', () => {
  const notice = (reason: string) =>
    parseAgyTranscriptLine(
      JSON.stringify({
        type: 'SYSTEM_MESSAGE',
        created_at: '2026-12-16T05:00:00Z',
        content: `[Message] timestamp=2026-12-16T04:59:00Z sender=system content=All your subagents and background tasks have been stopped due to ${reason}.`,
      }),
    )!;
  assert.deepEqual(backgroundTasksStoppedNotice(notice('a server restart')), {
    cancelledAt: null,
  });
  assert.deepEqual(backgroundTasksStoppedNotice(notice('user force cancellation')), {
    cancelledAt: Date.parse('2026-12-16T04:59:00Z'),
  });
});

test('a stop notice dates only the tasks still running when it came', () => {
  const iso = (at: number) => new Date(at).toISOString();
  const step = (record: Record<string, unknown>) => parseAgyTranscriptLine(JSON.stringify(record))!;
  const started = (id: string, at: number) =>
    step({
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: iso(at),
      content: `Tool is running as a background task with task id: ${id}`,
    });
  const said = (at: number, content: string) =>
    step({
      type: 'SYSTEM_MESSAGE',
      created_at: iso(at),
      content: `[Message] timestamp=${iso(at)} sender=system content=${content}`,
    });
  const stop = 'All your subagents and background tasks have been stopped due to ';
  const { stopped } = backgroundTaskRecords([
    started('done', 1_000),
    said(2_000, 'Task id "done" finished with result:\nok'),
    started('cancelled', 3_000),
    said(4_000, `${stop}user force cancellation.`),
    started('lost', 5_000),
    said(900_000, `${stop}a server restart.`),
    said(950_000, `${stop}user force cancellation.`),
  ]);
  assert.deepEqual(Object.fromEntries(stopped), { cancelled: 4_000, lost: null });
});
