import assert from 'node:assert/strict';
import test from 'node:test';

import { ToolFault } from '@yourtechbudstudio/fluidcast-harness';
import { forwardAgentTool } from '@yourtechbudstudio/fluidcast-tool-agent';
import { InteractionError } from '@yourtechbudstudio/fluidcast-tool-agent/schema';
import { Deferred, Effect, Fiber, Queue, Stream, type Cause } from 'effect';
import { LanguageModel } from 'effect/ai';

import type {
  DriverCapabilities,
  InteractionResponse,
  LiveSdkEvent,
  LiveSdkSessionSource,
  LiveSdkSourceCommand,
  SessionSettings,
} from './contract.js';
import {
  asFluidcastWorker,
  projectEntryForFluidcast,
  projectInteractionForFluidcast,
} from './fluidcast-adapter.js';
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
          ready: Effect.void,
          respondToPrompt: () => Effect.void,
          revisePlan: () => Effect.succeed('opened_turn'),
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
            startedAt: undefined,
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

test('asFluidcastWorker forwards approval/question interactions, filters plans, and maps respondToPrompt errors', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const eventQueue = yield* Queue.unbounded<LiveSdkEvent, ToolFault | Cause.Done>();
        const responses: Array<{
          readonly requestId: string;
          readonly response: InteractionResponse;
        }> = [];
        let respondError: ToolFault | null = null;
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
          initialSessionId: 'native-fc-2',
          initialHistory: [],
          initialSpawns: [],
          handshake: Effect.succeed({ capabilities: caps, settings, context: null }),
          skillRefresh: 'pull',
          discoverSkills: Effect.succeed([]),
          ready: Effect.void,
          connect: () => Stream.fromQueue(eventQueue),
          interrupt: Effect.void,
          respondToPrompt: (requestId, response) =>
            respondError !== null
              ? Effect.fail(respondError)
              : Effect.sync(() => void responses.push({ requestId, response })),
          revisePlan: () => Effect.succeed('opened_turn'),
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
          executionId: 'sdk-fc-2',
          harness: 'claude',
          source,
        });
        const worker = asFluidcastWorker(session);
        assert.ok(worker.respondToPrompt);

        const approval = {
          kind: 'approval' as const,
          requestId: 'req-approve',
          toolName: 'Bash',
          title: 'Run tests',
          command: 'pnpm test',
          cwd: '/tmp/repo',
          detail: null,
          options: [
            {
              id: 'allow_once',
              label: 'Allow once',
              kind: 'allow_once' as const,
              shortcutDigit: 1 as const,
            },
            { id: 'deny', label: 'Deny', kind: 'deny' as const, shortcutDigit: 3 as const },
          ],
          requestedAt: 1000,
        };
        const question = {
          kind: 'question' as const,
          requestId: 'req-ask',
          toolUseId: 'tu-1',
          title: 'Pick a target',
          questions: [
            {
              id: 'q1',
              tabLabel: 'Target',
              question: 'Which environment?',
              multiSelect: false,
              allowCustomAnswer: false,
              isSecret: false,
              options: [
                { id: 'dev', label: 'Dev', description: null, recommended: true },
                { id: 'prod', label: 'Prod', description: null, recommended: false },
              ],
            },
          ],
          requestedAt: 1001,
        };

        // Plan interactions are dropped from Fluidcast projection.
        assert.equal(
          projectInteractionForFluidcast({
            kind: 'plan',
            requestId: 'req-plan',
            plan: { title: 'Plan', markdown: '# Plan', version: 1 },
            buildModes: ['ask'],
            requestedAt: 1002,
          }),
          null,
        );

        const subscribed = yield* Deferred.make<void>();
        const collector = yield* worker.observe.pipe(
          Stream.tap(() => Deferred.succeed(subscribed, undefined)),
          Stream.takeUntil((obs) => obs._tag === 'InteractionQueueChanged' && obs.waiting === 0),
          Stream.runCollect,
          Effect.forkScoped,
        );
        yield* Deferred.await(subscribed);

        yield* Queue.offer(eventQueue, { _tag: 'InteractionRequested', interaction: approval });
        yield* Queue.offer(eventQueue, { _tag: 'InteractionRequested', interaction: question });

        // Wait for the approval to become active and question to be queued.
        for (let i = 0; i < 50; i++) {
          const snap = yield* session.snapshot;
          if (snap.activeInteraction?.requestId === 'req-approve' && snap.waitingInteractions === 1)
            break;
          yield* Effect.sleep('5 millis');
        }

        // Snapshot carries activeInteraction and waitingInteractions.
        const snapItems = yield* worker.observe.pipe(Stream.take(1), Stream.runCollect);
        const snap = snapItems[0];
        assert.ok(snap && snap._tag === 'Snapshot');
        assert.deepEqual(snap.activeInteraction, approval);
        assert.equal(snap.waitingInteractions, 1);

        // Stale requestId -> InteractionError(StaleRequest)
        const stale = yield* worker
          .respondToPrompt('req-other', { kind: 'approval', optionId: 'allow_once' })
          .pipe(Effect.flip);
        assert.ok(stale instanceof InteractionError);
        assert.equal(stale.reason, 'StaleRequest');

        // Kind mismatch -> InteractionError(InvalidResponse)
        const mismatch = yield* worker
          .respondToPrompt('req-approve', { kind: 'question', cancelled: false, answers: {} })
          .pipe(Effect.flip);
        assert.ok(mismatch instanceof InteractionError);
        assert.equal(mismatch.reason, 'InvalidResponse');

        // Driver-side InvalidInteractionResponse -> InteractionError(InvalidResponse) without raw driver text
        respondError = new ToolFault({ reason: 'InvalidInteractionResponse: bad option' });
        const invalidFromDriver = yield* worker
          .respondToPrompt('req-approve', { kind: 'approval', optionId: 'allow_once' })
          .pipe(Effect.flip);
        assert.ok(invalidFromDriver instanceof InteractionError);
        assert.equal(invalidFromDriver.reason, 'InvalidResponse');
        assert.equal(invalidFromDriver.message, '');
        respondError = null;

        // Valid response forwards to session.respondToPrompt
        yield* worker.respondToPrompt('req-approve', { kind: 'approval', optionId: 'allow_once' });
        assert.deepEqual(responses, [
          { requestId: 'req-approve', response: { kind: 'approval', optionId: 'allow_once' } },
        ]);

        // Resolving approval promotes queued question and emits InteractionQueueChanged(0)
        yield* Queue.offer(eventQueue, {
          _tag: 'InteractionResolved',
          requestId: 'req-approve',
          kind: 'approval',
          outcome: 'approved',
        });

        const collected = yield* Fiber.join(collector);
        assert.deepEqual(
          collected.slice(1).map((obs) => {
            switch (obs._tag) {
              case 'InteractionRequested':
                return { _tag: obs._tag, requestId: obs.interaction.requestId };
              case 'InteractionResolved':
                return { _tag: obs._tag, requestId: obs.requestId };
              case 'InteractionQueueChanged':
                return { _tag: obs._tag, waiting: obs.waiting };
              default:
                return { _tag: obs._tag };
            }
          }),
          [
            { _tag: 'InteractionRequested', requestId: 'req-approve' },
            { _tag: 'InteractionQueueChanged', waiting: 1 },
            { _tag: 'InteractionResolved', requestId: 'req-approve' },
            { _tag: 'InteractionRequested', requestId: 'req-ask' },
            { _tag: 'InteractionQueueChanged', waiting: 0 },
          ],
        );
      }),
    ),
  );
});

test('non-fatal respondToPrompt ToolFault keeps the Fluidcast worker healthy and the prompt active', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const eventQueue = yield* Queue.unbounded<LiveSdkEvent, ToolFault | Cause.Done>();
        let failReply = true;
        const caps: DriverCapabilities = {
          harness: 'opencode',
          protocolLabel: 'OpenCode',
          models: [],
          optionGroups: [],
          plan: { supported: false, applies: 'now' },
          supportsSteer: false,
          supportsInterrupt: true,
          supportsImages: false,
          updatedAt: new Date(0).toISOString(),
        };
        const settings: SessionSettings = {
          model: 'model',
          effort: null,
          options: {},
          effectiveOptions: {},
          pendingOptions: {},
          plan: false,
          pendingPlan: null,
        };
        const source: LiveSdkSessionSource = {
          initialSessionId: 'native-fc-3',
          initialHistory: [],
          initialSpawns: [],
          handshake: Effect.succeed({ capabilities: caps, settings, context: null }),
          skillRefresh: 'pull',
          discoverSkills: Effect.succeed([]),
          ready: Effect.void,
          connect: () => Stream.fromQueue(eventQueue),
          interrupt: Effect.void,
          respondToPrompt: () =>
            failReply
              ? Effect.fail(
                  new ToolFault({ reason: 'OpenCodePermissionReplyFailed: fetch failed' }),
                )
              : Effect.void,
          revisePlan: () => Effect.succeed('opened_turn'),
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
          executionId: 'sdk-fc-3',
          harness: 'opencode',
          source,
        });
        const dummyModel = yield* LanguageModel.make({
          generateText: () => Effect.die('unused'),
          streamText: () => Stream.empty,
        });
        const { worker } = yield* forwardAgentTool({
          worker: asFluidcastWorker(session),
        }).pipe(Effect.provideService(LanguageModel.LanguageModel, dummyModel));

        const approval = {
          kind: 'approval' as const,
          requestId: 'req-perm',
          toolName: 'Bash',
          title: 'Run ls',
          command: 'ls',
          cwd: '/tmp',
          detail: null,
          options: [
            {
              id: 'allow_once',
              label: 'Allow once',
              kind: 'allow_once' as const,
              shortcutDigit: 1 as const,
            },
          ],
          requestedAt: 2000,
        };
        yield* Queue.offer(eventQueue, { _tag: 'InteractionRequested', interaction: approval });

        // Wait until WorkerHandle reports the active approval.
        for (let i = 0; i < 50; i++) {
          const head = yield* worker.status.pipe(Stream.take(1), Stream.runCollect);
          if (head[0]?.activeInteraction?.requestId === 'req-perm') break;
          yield* Effect.sleep('5 millis');
        }

        // Transient driver reply failure must NOT fault the worker, clear the prompt, or leak raw driver text.
        const err = yield* worker
          .respondToPrompt('req-perm', { kind: 'approval', optionId: 'allow_once' })
          .pipe(Effect.flip);
        assert.ok(err instanceof InteractionError);
        assert.equal(err.reason, 'InvalidResponse');
        assert.equal(err.message, '');

        const afterFail = yield* worker.status.pipe(Stream.take(1), Stream.runCollect);
        assert.notEqual(afterFail[0]?.status, 'failed');
        assert.equal(afterFail[0]?.activeInteraction?.requestId, 'req-perm');

        // Retrying succeeds once the transient failure clears.
        failReply = false;
        yield* worker.respondToPrompt('req-perm', { kind: 'approval', optionId: 'allow_once' });
      }),
    ),
  );
});

test('asFluidcastWorker masks waitingInteractions while a plan is active and restores the real count after plan resolves', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const eventQueue = yield* Queue.unbounded<LiveSdkEvent, ToolFault | Cause.Done>();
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
          initialSessionId: 'native-fc-4',
          initialHistory: [],
          initialSpawns: [],
          handshake: Effect.succeed({ capabilities: caps, settings, context: null }),
          skillRefresh: 'pull',
          discoverSkills: Effect.succeed([]),
          ready: Effect.void,
          connect: () => Stream.fromQueue(eventQueue),
          interrupt: Effect.void,
          respondToPrompt: () => Effect.void,
          revisePlan: () => Effect.succeed('opened_turn'),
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
          executionId: 'sdk-fc-4',
          harness: 'claude',
          source,
        });
        const worker = asFluidcastWorker(session);

        const plan = {
          kind: 'plan' as const,
          requestId: 'req-plan',
          plan: { title: 'Plan', markdown: '# Plan', version: 1 },
          buildModes: ['ask'],
          requestedAt: 3000,
        };
        const approval = {
          kind: 'approval' as const,
          requestId: 'req-approve-behind-plan',
          toolName: 'Bash',
          title: 'Run tests',
          command: 'pnpm test',
          cwd: '/tmp/repo',
          detail: null,
          options: [
            {
              id: 'allow_once',
              label: 'Allow once',
              kind: 'allow_once' as const,
              shortcutDigit: 1 as const,
            },
          ],
          requestedAt: 3001,
        };
        const question = {
          kind: 'question' as const,
          requestId: 'req-question-behind-plan',
          toolUseId: null,
          title: 'Follow-up',
          questions: [],
          requestedAt: 3002,
        };

        // Put a plan active with 1 approval queued behind it before Fluidcast attaches.
        yield* Queue.offer(eventQueue, { _tag: 'InteractionRequested', interaction: plan });
        yield* Queue.offer(eventQueue, { _tag: 'InteractionRequested', interaction: approval });
        for (let i = 0; i < 50; i++) {
          const snap = yield* session.snapshot;
          if (snap.activeInteraction?.requestId === 'req-plan' && snap.waitingInteractions === 1)
            break;
          yield* Effect.sleep('5 millis');
        }

        // Subscribe via worker.observe while plan is active with 1 queued prompt.
        const subscribed = yield* Deferred.make<void>();
        const collector = yield* worker.observe.pipe(
          Stream.tap(() => Deferred.succeed(subscribed, undefined)),
          Stream.takeUntil((obs) => obs._tag === 'InteractionQueueChanged' && obs.waiting === 1),
          Stream.runCollect,
          Effect.forkScoped,
        );
        yield* Deferred.await(subscribed);

        // Snapshot must mask both the plan and the waiting count (0, never >0 with null active).
        const initialSnap = (yield* worker.observe.pipe(Stream.take(1), Stream.runCollect))[0];
        assert.ok(initialSnap && initialSnap._tag === 'Snapshot');
        assert.equal(initialSnap.activeInteraction, null);
        assert.equal(initialSnap.waitingInteractions, 0);

        // Queue a second prompt while plan is still active: still suppressed (no waiting > 0).
        yield* Queue.offer(eventQueue, { _tag: 'InteractionRequested', interaction: question });
        for (let i = 0; i < 50; i++) {
          const snap = yield* session.snapshot;
          if (snap.waitingInteractions === 2) break;
          yield* Effect.sleep('5 millis');
        }

        // Resolving the plan promotes approval and restores the remaining waiting count (1).
        yield* Queue.offer(eventQueue, {
          _tag: 'InteractionResolved',
          requestId: 'req-plan',
          kind: 'plan',
          outcome: 'approved',
        });

        const observed = yield* Fiber.join(collector);
        assert.equal(observed[0]?._tag, 'Snapshot');
        if (observed[0]?._tag === 'Snapshot') {
          assert.equal(observed[0].activeInteraction, null);
          assert.equal(observed[0].waitingInteractions, 0);
        }
        assert.deepEqual(
          observed.slice(1).map((obs) => {
            switch (obs._tag) {
              case 'InteractionRequested':
                return { _tag: obs._tag, requestId: obs.interaction.requestId };
              case 'InteractionQueueChanged':
                return { _tag: obs._tag, waiting: obs.waiting };
              default:
                return { _tag: obs._tag };
            }
          }),
          [
            { _tag: 'InteractionRequested', requestId: 'req-approve-behind-plan' },
            { _tag: 'InteractionQueueChanged', waiting: 2 },
            { _tag: 'InteractionQueueChanged', waiting: 1 },
          ],
        );
      }),
    ),
  );
});
