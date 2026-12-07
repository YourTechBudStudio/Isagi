import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import type { WorkerEvent, WorkerObservation } from '@yourtechbudstudio/fluidcast-tool-agent';
import { Deferred, Effect, Fiber, Queue, Stream } from 'effect';

import type { InternalEvent } from '../../platform/events/index.js';
import type { SdkWorkerSource } from '../contract.js';
import { makeLiveWorker } from '../sdk/index.js';
import { decodeSdkEventLine } from './records.js';
import { recordSdkEvents } from './sdk-recorder.js';

const events: readonly WorkerEvent[] = [
  { _tag: 'SessionStarted', sessionId: 's-1' },
  { _tag: 'Consumed', ids: ['m1'] },
  { _tag: 'Settled' },
];

function fakeConnect(calls: string[]): SdkWorkerSource['connect'] {
  return () => {
    calls.push('connect');
    return Stream.fromIterable(events);
  };
}

function harness(append?: (path: string, line: string) => void) {
  const directory = mkdtempSync(join(tmpdir(), 'isagi-sdk-recorder-'));
  const recordPath = join(directory, 'sdk-events.jsonl');
  const published: InternalEvent[] = [];
  const calls: string[] = [];
  let tick = 0;
  const recorderInput = {
    agentSessionId: 7,
    sdkExecutionId: 'exec-1',
    recordPath,
    now: Effect.sync(() => new Date(Date.UTC(2026, 10, 29, 21, 0, (tick += 1))).toISOString()),
    publish: (event: InternalEvent) => Effect.sync(() => void published.push(event)),
    ...(append ? { append } : {}),
  };
  const connect = recordSdkEvents(fakeConnect(calls), recorderInput);
  const run = () => Effect.runPromise(Stream.runCollect(connect(Stream.empty)));
  const lines = () =>
    readFileSync(recordPath, 'utf8')
      .split('\n')
      .filter((line) => line.trim())
      .map((line) => decodeSdkEventLine(line));
  const cleanup = () => rmSync(directory, { recursive: true, force: true });
  return { connect, recorderInput, run, lines, published, calls, recordPath, cleanup };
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
    subject.connect(Stream.empty);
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

test('with makeLiveWorker, snapshot history and send-time prompt entries are never recorded', async () => {
  const subject = harness();
  try {
    const observed: WorkerObservation[] = [];
    await Effect.runPromise(
      Effect.gen(function* () {
        const source: SdkWorkerSource = {
          sessionId: 'resumed-1',
          history: [
            { _tag: 'prompt', parentToolUseId: null, text: 'earlier prompt', isMeta: false },
            { _tag: 'text', parentToolUseId: null, text: 'earlier answer' },
          ],
          composeMessage: (prompt) => prompt,
          connect: (input) =>
            Stream.unwrap(
              Effect.gen(function* () {
                const out = yield* Queue.unbounded<WorkerEvent>();
                yield* input.pipe(
                  Stream.runForEach((message) =>
                    Effect.gen(function* () {
                      yield* Queue.offer(out, { _tag: 'Consumed', ids: [message.id] });
                      yield* Queue.offer(out, {
                        _tag: 'Entry',
                        entry: { _tag: 'text', parentToolUseId: null, text: 'live reply' },
                      });
                      yield* Queue.offer(out, { _tag: 'Settled' });
                    }),
                  ),
                  Effect.forkScoped,
                );
                return Stream.fromQueue(out);
              }),
            ),
          skills: Effect.succeed([]),
        };
        const worker = yield* makeLiveWorker({
          ...source,
          connect: recordSdkEvents(source.connect, subject.recorderInput),
        });
        const settled = yield* Deferred.make<void>();
        const fiber = yield* worker.observe.pipe(
          Stream.runForEach((obs) =>
            Effect.sync(() => void observed.push(obs)).pipe(
              Effect.andThen(
                obs._tag === 'Settled' ? Deferred.succeed(settled, undefined) : Effect.void,
              ),
            ),
          ),
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        yield* worker.send({ id: 'm-live', prompt: 'hello live', modifiers: [] });
        yield* Deferred.await(settled).pipe(Effect.timeout('5 seconds'));
        yield* Fiber.interrupt(fiber);
      }).pipe(Effect.scoped),
    );
    // The observer saw the snapshot (with history) and the send-time prompt entry.
    assert.equal(observed[0]?._tag, 'Snapshot');
    assert.equal(
      observed.some((obs) => obs._tag === 'Entry' && obs.entry._tag === 'prompt'),
      true,
    );
    // The recorder wrote ONLY the events emitted by `connect`: no snapshot, no history, no send-time prompt.
    const recorded = subject
      .lines()
      .map((line) => (line?.line._tag === 'Event' ? line.line.event : null));
    assert.deepEqual(recorded, [
      { _tag: 'Consumed', ids: ['m-live'] },
      { _tag: 'Entry', entry: { _tag: 'text', parentToolUseId: null, text: 'live reply' } },
      { _tag: 'Settled' },
    ]);
  } finally {
    subject.cleanup();
  }
});
