import assert from 'node:assert/strict';
import test from 'node:test';

import type { ToolFault } from '@yourtechbudstudio/fluidcast-harness';
import { Effect, Fiber, Queue, Stream, type Cause } from 'effect';

import type {
  DriverCapabilities,
  LiveSdkEvent,
  LiveSdkSessionSource,
  LiveSdkSourceCommand,
  SessionSettings,
} from './contract.js';
import { asFluidcastWorker, projectEntryForFluidcast } from './fluidcast-adapter.js';
import { makeLiveSdkSession } from './live-session.js';
import { maxContentLength } from './shared.js';

test('asFluidcastWorker narrows events strictly to the 5 Fluidcast tags, caps tool strings at 4000, and preserves in-flight prompt', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const eventQueue = yield* Queue.unbounded<LiveSdkEvent, ToolFault | Cause.Done>();
        const receivedCommands = yield* Queue.unbounded<LiveSdkSourceCommand>();
        const caps: DriverCapabilities = {
          harness: 'claude',
          protocolLabel: 'Claude Agent SDK',
          models: [],
          optionGroups: [],
          plan: { supported: true, applies: 'now' },
          supportsSteer: true,
          supportsInterrupt: true,
          supportsImages: true,
          updatedAt: new Date(0).toISOString(),
        };
        const settings: SessionSettings = {
          model: 'claude-sonnet',
          effort: 'medium',
          options: {},
          effectiveOptions: { approvalMode: 'ask' },
          pendingOptions: {},
          plan: false,
          pendingPlan: null,
        };
        const source: LiveSdkSessionSource = {
          initialSessionId: 'native-fc-1',
          initialHistory: [],
          initialSpawns: [],
          handshake: Effect.succeed({ capabilities: caps, settings, context: null }),
          skillRefresh: 'pull',
          discoverSkills: Effect.succeed([]),
          connect: (input) =>
            Stream.unwrap(
              Effect.gen(function* () {
                yield* input.pipe(
                  Stream.runForEach((cmd) =>
                    Queue.offer(receivedCommands, cmd).pipe(Effect.asVoid),
                  ),
                  Effect.forkScoped,
                );
                return Stream.fromQueue(eventQueue);
              }),
            ),
          interrupt: Effect.void,
          respondToPrompt: () => Effect.void,
          cancelActivePrompt: () => Effect.void,
          setModel: () => Effect.void,
          setEffort: () => Effect.void,
          setOption: () => Effect.void,
          setPlan: () => Effect.void,
          messageSubagent: () => Effect.void,
          stopSpawn: () => Effect.void,
          stopSwarm: Effect.void,
          readWorkflowAgentTranscript: () => Effect.succeed([]),
        };
        const session = yield* makeLiveSdkSession({
          executionId: 'sdk-fc-1',
          harness: 'claude',
          source,
        });
        const worker = asFluidcastWorker(session);

        // Subscribe to observe first so we synchronize deterministically on Settled.
        const liveStream = worker.observe;

        // Send a prompt via Fluidcast worker (idle -> 'send')
        yield* worker.send({ id: 'fc-1', prompt: 'Inspect repo', modifiers: [] });
        const cmd1 = yield* Queue.take(receivedCommands);
        assert.notEqual(cmd1.kind, 'compact');
        if (cmd1.kind !== 'compact') assert.equal(cmd1.delivery, 'send');

        // Send while busy -> 'steer' (since supportsSteer is true)
        yield* worker.send({ id: 'fc-2', prompt: 'Focus on src/', modifiers: [] });
        const cmd2 = yield* Queue.take(receivedCommands);
        assert.notEqual(cmd2.kind, 'compact');
        if (cmd2.kind !== 'compact') assert.equal(cmd2.delivery, 'steer');

        // Start a live observer to wait deterministically for Settled after emitting events.
        const settledWaiter = yield* liveStream.pipe(
          Stream.takeUntil((obs) => obs._tag === 'Settled'),
          Stream.runCollect,
          Effect.forkScoped,
        );

        // Emit additive Chat UI events + valid Fluidcast events
        const longInput = 'x'.repeat(maxContentLength + 500);
        yield* Queue.offer(eventQueue, {
          _tag: 'TextDelta',
          parentToolUseId: null,
          delta: 'hel',
        });
        yield* Queue.offer(eventQueue, {
          _tag: 'Notice',
          tone: 'info',
          code: 'note',
          text: 'ignored by fluidcast',
          at: Date.now(),
        });
        yield* Queue.offer(eventQueue, {
          _tag: 'Entry',
          entry: {
            _tag: 'toolCall',
            parentToolUseId: null,
            toolUseId: 't1',
            name: 'Read',
            input: longInput,
            truncated: false,
            category: 'explore',
            summary: 'README.md',
          },
        });
        yield* Queue.offer(eventQueue, {
          _tag: 'Entry',
          entry: {
            _tag: 'turnEnd',
            parentToolUseId: null,
            outcome: 'interrupted',
            message: 'dropped for fluidcast',
            resetsAt: null,
          },
        });
        yield* Queue.offer(eventQueue, { _tag: 'Settled' });

        // Wait deterministically until Settled has been processed and broadcast
        const observed = yield* Fiber.await(settledWaiter);
        assert.equal(observed._tag, 'Success');
        const observedTags = observed.value.map((o) => o._tag);
        assert.equal(observedTags.includes('TextDelta' as never), false);
        assert.equal(observedTags.includes('Notice' as never), false);
        assert.equal(observedTags.at(-1), 'Settled');

        const items = yield* worker.observe.pipe(Stream.take(1), Stream.runCollect);
        const snap = items[0];
        assert.ok(snap && snap._tag === 'Snapshot');
        assert.equal(snap.sessionId, 'native-fc-1');
        assert.equal(snap.busy, false);

        // Prompts preserved verbatim with id and isMeta
        const prompts = snap.history.filter((e) => e._tag === 'prompt');
        assert.equal(prompts.length, 2);
        assert.equal(prompts[0]?.id, 'fc-1');
        assert.equal(prompts[0]?.isMeta, false);
        assert.equal('delivery' in prompts[0]!, false);

        // ToolCall capped at 4000 and stripped of extra fields
        const tc = snap.history.find((e) => e._tag === 'toolCall');
        assert.ok(tc && tc._tag === 'toolCall');
        assert.equal(tc.input.length, maxContentLength);
        assert.equal(tc.truncated, true);
        assert.equal('category' in tc, false);

        // turnEnd preserves 'interrupted', drops message and null resetsAt
        const te = snap.history.find((e) => e._tag === 'turnEnd');
        assert.ok(te && te._tag === 'turnEnd');
        assert.equal(te.outcome, 'interrupted');
        assert.equal('message' in te, false);
        assert.equal('resetsAt' in te, false);
      }),
    ),
  );
});

test('projectEntryForFluidcast keeps numeric resetsAt on turnEnd', () => {
  const projected = projectEntryForFluidcast({
    _tag: 'turnEnd',
    parentToolUseId: null,
    outcome: 'usage_limit',
    message: 'limit hit',
    resetsAt: 1797212400,
  });
  assert.deepEqual(projected, {
    _tag: 'turnEnd',
    parentToolUseId: null,
    outcome: 'usage_limit',
    resetsAt: 1797212400,
  });
});
