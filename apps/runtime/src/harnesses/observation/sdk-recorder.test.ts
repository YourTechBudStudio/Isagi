import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import type { WorkerEvent, WorkerType } from '@yourtechbudstudio/fluidcast-tool-agent';
import { Effect, Stream } from 'effect';

import type { InternalEvent } from '../../platform/events/index.js';
import { decodeSdkEventLine } from './records.js';
import { recordSdkEvents } from './sdk-recorder.js';

const events: readonly WorkerEvent[] = [
  { _tag: 'SessionStarted', sessionId: 's-1' },
  { _tag: 'Consumed', ids: ['m1'] },
  { _tag: 'Settled' },
];

function fakeWorker(calls: string[]): WorkerType {
  return {
    cwd: '/work',
    composeMessage: (prompt) => prompt,
    attach: (sessionId) =>
      Effect.sync(() => {
        calls.push(`attach:${sessionId}`);
        return { cwd: '/work', entries: [] } as never;
      }),
    connect: () => {
      calls.push('connect');
      return Stream.fromIterable(events);
    },
    listSkills: (cwd) =>
      Effect.sync(() => {
        calls.push(`listSkills:${cwd}`);
        return [];
      }),
  };
}

function harness(append?: (path: string, line: string) => void) {
  const directory = mkdtempSync(join(tmpdir(), 'isagi-sdk-recorder-'));
  const recordPath = join(directory, 'sdk-events.jsonl');
  const published: InternalEvent[] = [];
  const calls: string[] = [];
  let tick = 0;
  const worker = recordSdkEvents(fakeWorker(calls), {
    agentSessionId: 7,
    sdkExecutionId: 'exec-1',
    recordPath,
    now: Effect.sync(() => new Date(Date.UTC(2026, 10, 29, 21, 0, (tick += 1))).toISOString()),
    publish: (event) => Effect.sync(() => void published.push(event)),
    ...(append ? { append } : {}),
  });
  const run = () =>
    Effect.runPromise(
      Stream.runCollect(worker.connect({ cwd: '/work', resume: undefined }, Stream.empty)),
    );
  const lines = () =>
    readFileSync(recordPath, 'utf8')
      .split('\n')
      .filter((line) => line.trim())
      .map((line) => decodeSdkEventLine(line));
  const cleanup = () => rmSync(directory, { recursive: true, force: true });
  return { worker, run, lines, published, calls, recordPath, cleanup };
}

test('every event is appended raw, in order, and published, and still reaches the consumer', async () => {
  const subject = harness();
  try {
    const collected = await subject.run();
    assert.deepEqual([...collected], events);
    assert.deepEqual(
      subject.lines().map((line) => (line?.line._tag === 'Event' ? line.line.event : null)),
      events,
    );
    assert.deepEqual(
      subject.lines().map((line) => line?.incarnation),
      ['sdk:exec-1', 'sdk:exec-1', 'sdk:exec-1'],
    );
    assert.deepEqual(
      subject.published.map((event) => event.type),
      Array.from({ length: 3 }, () => 'agent_session_sdk_event_recorded'),
    );
  } finally {
    subject.cleanup();
  }
});

test('connect writes nothing before delegating', () => {
  const appended: string[] = [];
  const subject = harness((_path, line) => void appended.push(line));
  try {
    // Building the stream delegates at once and appends nothing until an event flows.
    subject.worker.connect({ cwd: '/work', resume: undefined }, Stream.empty);
    assert.deepEqual(subject.calls, ['connect']);
    assert.deepEqual(appended, []);
  } finally {
    subject.cleanup();
  }
});

test('an unwritable record path still starts the worker and never fails the stream', async () => {
  const subject = harness(() => {
    throw new Error('EACCES');
  });
  try {
    const collected = await subject.run();
    assert.deepEqual([...collected], events);
    assert.deepEqual(
      subject.published.map((event) => event.type),
      Array.from({ length: 3 }, () => 'agent_session_sdk_capture_failed'),
    );
    assert.deepEqual(subject.published[0], {
      type: 'agent_session_sdk_capture_failed',
      agentSessionId: 7,
      sdkExecutionId: 'exec-1',
      at: new Date(Date.UTC(2026, 10, 29, 21, 0, 1)).toISOString(),
    });
  } finally {
    subject.cleanup();
  }
});

test('a failed append writes one gap line before the next event', async () => {
  let calls = 0;
  const written: string[] = [];
  const subject = harness((_path, line) => {
    calls += 1;
    if (calls === 1) throw new Error('ENOSPC');
    written.push(line);
  });
  try {
    await subject.run();
    const decoded = written.map((line) => decodeSdkEventLine(line));
    assert.deepEqual(
      decoded.map((line) => line?.line._tag),
      ['Gap', 'Event', 'Event'],
    );
    assert.deepEqual(decoded[0]?.line, { _tag: 'Gap', lost: 1 });
    // The gap line carries the first loss's time.
    assert.equal(decoded[0]?.receivedAt, new Date(Date.UTC(2026, 10, 29, 21, 0, 1)).toISOString());
  } finally {
    subject.cleanup();
  }
});

test('a loss at the end of the stream writes its gap line when the connection ends', async () => {
  let calls = 0;
  const written: string[] = [];
  const subject = harness((_path, line) => {
    calls += 1;
    if (calls === 3) throw new Error('ENOSPC');
    written.push(line);
  });
  try {
    await subject.run();
    assert.deepEqual(
      written.map((line) => decodeSdkEventLine(line)?.line._tag),
      ['Event', 'Event', 'Gap'],
    );
  } finally {
    subject.cleanup();
  }
});

test('attach, listSkills, composeMessage and cwd pass through', async () => {
  const subject = harness();
  try {
    await Effect.runPromise(subject.worker.attach('s-1'));
    await Effect.runPromise(subject.worker.listSkills('/elsewhere'));
    assert.deepEqual(subject.calls, ['attach:s-1', 'listSkills:/elsewhere']);
    assert.equal(subject.worker.cwd, '/work');
    assert.equal(subject.worker.composeMessage('hi', []), 'hi');
  } finally {
    subject.cleanup();
  }
});
