import assert from 'node:assert/strict';
import test from 'node:test';

import { Effect } from 'effect';

import type { InternalEvent } from '../../platform/events/index.js';
import { maxContentLength } from '../drivers/sdk/index.js';
import { createSdkEventRecorder, sanitizeEventForRecording } from './sdk-recorder.js';

test('sanitizeEventForRecording keeps only bounded observation envelopes and strips deltas, heavy details, and secrets', () => {
  assert.equal(
    sanitizeEventForRecording({ _tag: 'TextDelta', parentToolUseId: null, delta: 'abc' }),
    null,
  );
  assert.equal(
    sanitizeEventForRecording({
      _tag: 'ToolOutputDelta',
      toolUseId: 't1',
      stream: 'stdout',
      delta: 'out',
    }),
    null,
  );
  assert.equal(
    sanitizeEventForRecording({ _tag: 'SessionFaulted', code: 'WorkerEnded', diagnostic: 'died' }),
    null,
  );

  const req = sanitizeEventForRecording({
    _tag: 'InteractionRequested',
    interaction: {
      kind: 'question',
      requestId: 'r1',
      title: 'Secret',
      questions: [
        {
          id: 'q1',
          tabLabel: 'Key',
          question: 'Enter key',
          multiSelect: false,
          allowCustomAnswer: true,
          isSecret: true,
          options: [],
        },
      ],
      requestedAt: 1,
    },
  });
  assert.deepEqual(req, { _tag: 'InteractionRequested', requestId: 'r1', kind: 'question' });

  const res = sanitizeEventForRecording({
    _tag: 'InteractionResolved',
    requestId: 'r1',
    kind: 'question',
    outcome: 'answered',
    summary: 'never-record-summary',
  });
  assert.deepEqual(res, {
    _tag: 'InteractionResolved',
    requestId: 'r1',
    kind: 'question',
    outcome: 'answered',
  });

  const tr = sanitizeEventForRecording({
    _tag: 'Entry',
    entry: {
      _tag: 'toolResult',
      parentToolUseId: null,
      toolUseId: 't1',
      content: 'x'.repeat(maxContentLength + 100),
      truncated: false,
      isError: false,
      finishedAt: undefined,
      durationMs: undefined,
      detail: { kind: 'output', label: 'heavy', text: 'very heavy' },
    },
  }) as { readonly _tag: string; readonly entry: Record<string, unknown> };
  assert.equal(tr._tag, 'Entry');
  assert.equal((tr.entry.content as string).length, maxContentLength);
  assert.equal(tr.entry.truncated, true);
  assert.equal('detail' in tr.entry, false);
});

test('createSdkEventRecorder writes bounded lines and emits gap lines on append failures', async () => {
  const written: string[] = [];
  const published: InternalEvent[] = [];
  let failNext = true;
  let tick = 1;

  const recorder = createSdkEventRecorder({
    agentSessionId: 42,
    sdkExecutionId: 'sdk-exec-1',
    recordPath: '/tmp/sdk-events.jsonl',
    now: Effect.sync(() => `2026-12-13T00:00:0${tick++}.000Z`),
    publish: (ev) => Effect.sync(() => void published.push(ev)),
    append: (_path, line) => {
      if (failNext) {
        failNext = false;
        throw new Error('disk full');
      }
      written.push(line);
    },
  });

  await Effect.runPromise(
    Effect.gen(function* () {
      yield* recorder.record({ _tag: 'Consumed', ids: ['m1'] });
      yield* recorder.record({ _tag: 'TextDelta', parentToolUseId: null, delta: 'ignored' });
      yield* recorder.record({ _tag: 'Settled' });
      yield* recorder.flushPendingGap;
    }),
  );

  assert.equal(written.length, 2);
  const gapLine = JSON.parse(written[0]!);
  assert.deepEqual(gapLine.gap, { lost: 1, reason: 'append_failed' });
  const settledLine = JSON.parse(written[1]!);
  assert.deepEqual(settledLine.event, { _tag: 'Settled' });
  assert.equal(published[0]?.type, 'agent_session_sdk_capture_failed');
  assert.equal(published[1]?.type, 'agent_session_sdk_event_recorded');
});
