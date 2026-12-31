import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { ToolFault } from '@yourtechbudstudio/fluidcast-harness';
import { type Skill, SkillsUnavailable } from '@yourtechbudstudio/fluidcast-tool-agent/schema';
import {
  Deferred,
  Effect,
  Exit,
  Fiber,
  Queue,
  Result,
  Scope,
  Stream,
  type Cause,
  type Duration,
} from 'effect';

import { launchSettings, readChosenSettings } from './chosen-settings.js';
import type {
  ApprovedPlan,
  DriverCapabilities,
  LiveSdkEntry,
  LiveSdkEvent,
  LiveSdkObservation,
  LiveSdkSessionSource,
  LiveSdkSourceCommand,
  LiveSdkSourceEvent,
  SessionSettings,
} from './contract.js';
import { makeLiveSdkSession, resolveHandshakeOptions } from './live-session.js';

function baseCaps(): DriverCapabilities {
  return {
    harness: 'claude',
    protocolLabel: 'Claude Agent SDK',
    models: [
      {
        id: 'claude-sonnet',
        displayName: 'Claude Sonnet',
        supportedEfforts: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
        supportsImages: true,
      },
    ],
    optionGroups: [
      {
        key: 'approvalMode',
        widget: 'picker',
        label: 'Approval Mode',
        applies: 'now',
        rememberLastUsed: true,
        options: [
          {
            id: 'ask',
            label: 'Ask',
            description: 'Ask before running tools',
            tone: 'safe',
            applies: 'now',
            isHarnessDefault: true,
            available: true,
            disabledReason: null,
          },
        ],
      },
    ],
    plan: { supported: true, applies: 'now' },
    supportsSteer: true,
    supportsInterrupt: true,
    supportsImages: true,
    updatedAt: '2026-12-13T00:00:00.000Z',
  };
}

function baseSettings(): SessionSettings {
  return {
    model: 'claude-sonnet',
    effort: 'medium',
    options: {},
    effectiveOptions: { approvalMode: 'ask' },
    pendingOptions: {},
    plan: false,
    pendingPlan: null,
  };
}

function stubSource(
  overrides: Partial<LiveSdkSessionSource> & {
    readonly connect: LiveSdkSessionSource['connect'];
  },
): LiveSdkSessionSource {
  return {
    initialSessionId: null,
    initialHistory: [],
    initialSpawns: [],
    handshake: Effect.succeed({
      capabilities: baseCaps(),
      settings: baseSettings(),
      context: null,
    }),
    skillRefresh: 'pull',
    discoverSkills: Effect.succeed([]),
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
    ...overrides,
  };
}

test('Phase 1 eager handshake hydrates capabilities with zero SessionStarted, stages pre-connect setters without calling source, and deduplicates send by id', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        let connectCalls = 0;
        let preConnectSetModelCalls = 0;
        const handshakeDone = yield* Deferred.make<void>();
        const connectSettings = yield* Deferred.make<SessionSettings>();
        const recordedEvents: LiveSdkEvent[] = [];
        const eventQueue = yield* Queue.unbounded<LiveSdkEvent, ToolFault | Cause.Done>();

        const source = stubSource({
          connect: (_input, initialSettings) => {
            connectCalls++;
            void Effect.runSync(Deferred.succeed(connectSettings, initialSettings));
            return Stream.fromQueue(eventQueue);
          },
          setModel: () =>
            Effect.sync(() => {
              preConnectSetModelCalls++;
            }),
        });

        const session = yield* makeLiveSdkSession({
          executionId: 'sdk-1',
          harness: 'claude',
          source,
          initialSettings: { options: { approvalMode: 'auto-edit' } },
          onEvent: (ev) =>
            Effect.gen(function* () {
              recordedEvents.push(ev);
              if (ev._tag === 'SettingsChanged' && ev.capabilities !== undefined) {
                yield* Deferred.succeed(handshakeDone, undefined);
              }
            }),
        });

        yield* Deferred.await(handshakeDone);
        const snap = yield* session.snapshot;
        assert.equal(connectCalls, 0);
        assert.equal(snap.sessionId, null);
        assert.equal(snap.settings.options.approvalMode, 'auto-edit');
        assert.equal(snap.capabilities.protocolLabel, 'Claude Agent SDK');
        assert.equal(
          recordedEvents.some((e) => e._tag === 'SessionStarted'),
          false,
        );

        // Pre-first-prompt setting change is staged locally without calling source.setModel
        yield* session.setModel('claude-opus');
        assert.equal(preConnectSetModelCalls, 0);

        const r1 = yield* session.send({
          id: 'p-1',
          prompt: 'Hello',
          modifiers: [],
          delivery: 'send',
        });
        assert.equal(connectCalls, 1);
        const captured = yield* Deferred.await(connectSettings);
        assert.equal(captured.model, 'claude-opus');
        assert.equal(captured.options.approvalMode, 'auto-edit');

        // Idempotent send with same id returns original acceptedAt and does not double-deliver
        const r2 = yield* session.send({
          id: 'p-1',
          prompt: 'Hello',
          modifiers: [],
          delivery: 'send',
        });
        assert.deepEqual(r2, r1);
        const afterSnap = yield* session.snapshot;
        assert.equal(afterSnap.history.filter((e) => e._tag === 'prompt').length, 1);
      }),
    ),
  );
});

test('late Phase 1 handshake does not overwrite live source SettingsChanged on Resume', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const releaseHandshake = yield* Deferred.make<void>();
        const handshakeApplied = yield* Deferred.make<void>();
        const liveSettingsApplied = yield* Deferred.make<void>();
        const eventQueue = yield* Queue.unbounded<LiveSdkEvent, ToolFault | Cause.Done>();

        const source = stubSource({
          initialSessionId: 'native-agy-1',
          handshake: Deferred.await(releaseHandshake).pipe(
            Effect.as({
              capabilities: baseCaps(),
              settings: { ...baseSettings(), effectiveOptions: { approvalMode: 'ask' } },
              context: null,
            }),
          ),
          connect: () => Stream.fromQueue(eventQueue),
        });

        const session = yield* makeLiveSdkSession({
          executionId: 'sdk-race',
          harness: 'antigravity',
          source,
          onEvent: (ev) =>
            Effect.gen(function* () {
              if (
                ev._tag === 'SettingsChanged' &&
                ev.settings.effectiveOptions.approvalMode === 'bypass'
              ) {
                yield* Deferred.succeed(liveSettingsApplied, undefined);
              }
              if (ev._tag === 'SettingsChanged' && ev.capabilities !== undefined) {
                yield* Deferred.succeed(handshakeApplied, undefined);
              }
            }),
        });

        // Live source reports bypass BEFORE delayed handshake finishes
        yield* Queue.offer(eventQueue, {
          _tag: 'SettingsChanged',
          settings: { ...baseSettings(), effectiveOptions: { approvalMode: 'bypass' } },
        });
        yield* Deferred.await(liveSettingsApplied);
        assert.equal((yield* session.snapshot).settings.effectiveOptions.approvalMode, 'bypass');

        // Now let the slower handshake resolve with 'ask'
        yield* Deferred.succeed(releaseHandshake, undefined);
        yield* Deferred.await(handshakeApplied);

        // Live source's 'bypass' must NOT be clobbered by the slower handshake
        assert.equal((yield* session.snapshot).settings.effectiveOptions.approvalMode, 'bypass');
      }),
    ),
  );
});

test('connected setter failure leaves local state unchanged without emitting SettingsChanged', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const eventQueue = yield* Queue.unbounded<LiveSdkEvent, ToolFault | Cause.Done>();
        const emitted: LiveSdkEvent[] = [];

        const source = stubSource({
          initialSessionId: 'native-setter',
          connect: () => Stream.fromQueue(eventQueue),
          setOption: () => Effect.fail(new ToolFault({ reason: 'PermissionModeRefused' })),
        });

        const session = yield* makeLiveSdkSession({
          executionId: 'sdk-setter',
          harness: 'claude',
          source,
          onEvent: (ev) => Effect.sync(() => void emitted.push(ev)),
        });

        const before = (yield* session.snapshot).settings;
        const result = yield* session.setOption('approvalMode', 'bypass').pipe(Effect.result);
        assert.ok(Result.isFailure(result));
        assert.deepEqual((yield* session.snapshot).settings, before);
        assert.equal(
          emitted.some(
            (e) => e._tag === 'SettingsChanged' && e.settings.options.approvalMode === 'bypass',
          ),
          false,
        );
      }),
    ),
  );
});

test('atomic Skip & Send cancels active interaction and emits InteractionResolved(skipped) before next prompt', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const eventQueue = yield* Queue.unbounded<LiveSdkEvent, ToolFault | Cause.Done>();
        const commands = yield* Queue.unbounded<LiveSdkSourceCommand>();
        const interactionSeen = yield* Deferred.make<void>();
        const cancelled: string[] = [];
        const recorded: LiveSdkEvent[] = [];

        const source = stubSource({
          initialSessionId: 'native-1',
          connect: (input) =>
            Stream.unwrap(
              Effect.gen(function* () {
                yield* input.pipe(
                  Stream.runForEach((cmd) => Queue.offer(commands, cmd).pipe(Effect.asVoid)),
                  Effect.forkScoped,
                );
                return Stream.fromQueue(eventQueue);
              }),
            ),
          cancelActivePrompt: (reqId) => Effect.sync(() => void cancelled.push(reqId)),
        });

        const session = yield* makeLiveSdkSession({
          executionId: 'sdk-2',
          harness: 'claude',
          source,
          onEvent: (ev) =>
            Effect.sync(() => void recorded.push(ev)).pipe(
              Effect.andThen(
                ev._tag === 'InteractionRequested'
                  ? Deferred.succeed(interactionSeen, undefined).pipe(Effect.asVoid)
                  : Effect.void,
              ),
            ),
        });

        yield* Queue.offer(eventQueue, {
          _tag: 'InteractionRequested',
          interaction: {
            kind: 'approval',
            requestId: 'req-1',
            toolName: 'Bash',
            title: 'Run command',
            command: 'rm -rf tmp',
            cwd: '/repo',
            detail: null,
            options: [{ id: 'allow_once', label: 'Allow', kind: 'allow_once', shortcutDigit: 1 }],
            requestedAt: Date.now(),
          },
        });
        yield* Deferred.await(interactionSeen);
        assert.equal((yield* session.snapshot).activeInteraction?.requestId, 'req-1');

        yield* session.send({
          id: 'p-skip',
          prompt: 'Do something else',
          modifiers: [],
          delivery: 'send',
          skipActivePrompt: true,
        });
        const forwarded = yield* Queue.take(commands);
        assert.equal(forwarded.id, 'p-skip');

        assert.deepEqual(cancelled, ['req-1']);
        assert.equal((yield* session.snapshot).activeInteraction, null);
        const resolvedIdx = recorded.findIndex(
          (e) => e._tag === 'InteractionResolved' && e.outcome === 'skipped',
        );
        const promptIdx = recorded.findIndex(
          (e) => e._tag === 'Entry' && e.entry._tag === 'prompt' && e.entry.id === 'p-skip',
        );
        assert.ok(resolvedIdx >= 0 && promptIdx > resolvedIdx);
      }),
    ),
  );
});

test('isSecret answers redact echoed toolResult content/detail and InteractionResolved summary', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const eventQueue = yield* Queue.unbounded<LiveSdkEvent, ToolFault | Cause.Done>();
        const interactionSeen = yield* Deferred.make<void>();
        const toolResultSeen = yield* Deferred.make<void>();
        const recorded: LiveSdkEvent[] = [];
        let receivedRawSecret: string | undefined;

        const source = stubSource({
          initialSessionId: 'native-sec',
          connect: () => Stream.fromQueue(eventQueue),
          respondToPrompt: (_reqId, response) =>
            Effect.sync(() => {
              if (response.kind === 'question') {
                receivedRawSecret = response.answers.q1?.[0];
              }
            }),
        });

        const session = yield* makeLiveSdkSession({
          executionId: 'sdk-sec',
          harness: 'claude',
          source,
          onEvent: (ev) =>
            Effect.sync(() => void recorded.push(ev)).pipe(
              Effect.andThen(
                ev._tag === 'InteractionRequested'
                  ? Deferred.succeed(interactionSeen, undefined).pipe(Effect.asVoid)
                  : ev._tag === 'Entry' && ev.entry._tag === 'toolResult'
                    ? Deferred.succeed(toolResultSeen, undefined).pipe(Effect.asVoid)
                    : Effect.void,
              ),
            ),
        });

        yield* Queue.offer(eventQueue, {
          _tag: 'InteractionRequested',
          interaction: {
            kind: 'question',
            requestId: 'q-req-1',
            toolUseId: 'tu-secret-1',
            title: 'API Token',
            questions: [
              {
                id: 'q1',
                tabLabel: 'Token',
                question: 'Enter secret token',
                multiSelect: false,
                allowCustomAnswer: true,
                isSecret: true,
                options: [],
              },
            ],
            requestedAt: Date.now(),
          },
        });
        yield* Deferred.await(interactionSeen);

        yield* session.respondToPrompt('q-req-1', {
          kind: 'question',
          cancelled: false,
          answers: { q1: ['super-secret-value'] },
        });
        assert.equal(receivedRawSecret, 'super-secret-value');

        yield* Queue.offer(eventQueue, {
          _tag: 'InteractionResolved',
          requestId: 'q-req-1',
          kind: 'question',
          outcome: 'answered',
          summary: 'super-secret-value',
        });
        yield* Queue.offer(eventQueue, {
          _tag: 'Entry',
          entry: {
            _tag: 'toolResult',
            parentToolUseId: null,
            toolUseId: 'tu-secret-1',
            content: 'User answered: super-secret-value',
            truncated: false,
            isError: false,
            finishedAt: undefined,
            durationMs: 1_200,
            detail: { kind: 'output', label: 'AskUserQuestion', text: 'super-secret-value' },
          },
        });
        yield* Deferred.await(toolResultSeen);

        const snap = yield* session.snapshot;
        const serializedSnap = JSON.stringify(snap);
        const serializedRecorded = JSON.stringify(recorded);
        assert.equal(serializedSnap.includes('super-secret-value'), false);
        assert.equal(serializedRecorded.includes('super-secret-value'), false);
        const tr = snap.history.find((e) => e._tag === 'toolResult');
        assert.ok(tr && tr._tag === 'toolResult');
        assert.equal(tr.content, '••••••••');
        assert.equal(tr.detail, undefined);
        assert.equal(tr.durationMs, 1_200);
      }),
    ),
  );
});

test('ApprovedPlan persists to approved-plan.json and resets when native session ID changes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'isagi-plan-'));
  const planPath = join(dir, 'approved-plan.json');
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const eventQueue = yield* Queue.unbounded<LiveSdkEvent, ToolFault | Cause.Done>();
          const planApprovedSeen = yield* Deferred.make<void>();
          const sessionSwitched = yield* Deferred.make<void>();

          const source = stubSource({
            initialSessionId: 'native-A',
            connect: () => Stream.fromQueue(eventQueue),
          });

          const session = yield* makeLiveSdkSession({
            executionId: 'sdk-plan',
            harness: 'claude',
            source,
            approvedPlanPath: planPath,
            onEvent: (ev) =>
              ev._tag === 'PlanApproved'
                ? Deferred.succeed(planApprovedSeen, undefined).pipe(Effect.asVoid)
                : ev._tag === 'SessionStarted' && ev.sessionId === 'native-B'
                  ? Deferred.succeed(sessionSwitched, undefined).pipe(Effect.asVoid)
                  : Effect.void,
          });

          const plan: ApprovedPlan = {
            title: 'My Plan',
            markdown: '# My Plan\n1. Do work',
            version: 1,
            nativeSessionId: 'native-A',
            buildMode: 'auto-edit',
            approvedAt: 1700000000000,
          };
          yield* Queue.offer(eventQueue, { _tag: 'PlanApproved', plan });
          yield* Deferred.await(planApprovedSeen);

          assert.deepEqual((yield* session.snapshot).approvedPlan, plan);
          const onDisk = JSON.parse(readFileSync(planPath, 'utf8'));
          assert.equal(onDisk.nativeSessionId, 'native-A');

          yield* Queue.offer(eventQueue, { _tag: 'SessionStarted', sessionId: 'native-B' });
          yield* Deferred.await(sessionSwitched);
          assert.equal((yield* session.snapshot).approvedPlan, null);
        }),
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('unexpected stream end faults with WorkerEnded, emits SessionFaulted, and fails subsequent observe', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const endGate = yield* Deferred.make<void>();
        const source = stubSource({
          initialSessionId: 'native-fault-1',
          connect: () => Stream.fromEffect(Deferred.await(endGate)).pipe(Stream.drain),
        });

        const session = yield* makeLiveSdkSession({
          executionId: 'sdk-fault-1',
          harness: 'claude',
          source,
        });

        const received: LiveSdkObservation[] = [];
        const subSubscribed = yield* Deferred.make<void>();
        const subFiber = yield* session.observe.pipe(
          Stream.runForEach((obs) =>
            Effect.sync(() => void received.push(obs)).pipe(
              Effect.andThen(
                obs._tag === 'Snapshot'
                  ? Deferred.succeed(subSubscribed, undefined).pipe(Effect.asVoid)
                  : Effect.void,
              ),
            ),
          ),
          Effect.result,
          Effect.forkScoped,
        );

        // Wait deterministically until subFiber itself has received its initial Snapshot
        yield* Deferred.await(subSubscribed);
        yield* Deferred.succeed(endGate, undefined);

        const fault = yield* session.fault;
        assert.equal(fault.reason, 'WorkerEnded');

        const subResult = yield* Fiber.join(subFiber);
        assert.ok(Result.isFailure(subResult));
        assert.equal(subResult.failure.reason, 'WorkerEnded');
        assert.equal(received.at(-1)?._tag, 'SessionFaulted');

        // Observing after a fault fails immediately with the same ToolFault
        const afterFault = yield* session.observe.pipe(Stream.runDrain, Effect.result);
        assert.ok(Result.isFailure(afterFault));
        assert.equal(afterFault.failure.reason, 'WorkerEnded');
      }),
    ),
  );
});

test('stream defect maps to WorkerDefect on session.fault', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const source = stubSource({
          initialSessionId: 'native-defect',
          connect: () => Stream.fromEffect(Effect.die(new Error('boom'))),
        });

        const session = yield* makeLiveSdkSession({
          executionId: 'sdk-defect',
          harness: 'claude',
          source,
        });

        const fault = yield* session.fault;
        assert.equal(fault.reason, 'WorkerDefect');
      }),
    ),
  );
});

test('graceful scope close on Resume never resolves session.fault even when source ends on input EOF', async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const source = stubSource({
        initialSessionId: 'native-close',
        // A source whose stream completes cleanly as soon as `input` ends
        connect: (input) => input.pipe(Stream.drain),
      });

      const session = yield* makeLiveSdkSession({
        executionId: 'sdk-close',
        harness: 'claude',
        source,
      }).pipe(Scope.provide(scope));

      const faultFiber = yield* session.fault.pipe(Effect.forkDetach);
      yield* Scope.close(scope, Exit.void);

      // Give microtasks a turn; faultFiber must still be pending (not resolved)
      const polled = yield* Fiber.await(faultFiber).pipe(Effect.timeoutOption('30 millis'));
      assert.equal(polled._tag, 'None');
      yield* Fiber.interrupt(faultFiber);
    }),
  );
});

test('connected setters commit authoritative LiveSdkSettingsUpdate without flicker and persist refreshed capabilities', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const eventQueue = yield* Queue.unbounded<LiveSdkEvent, ToolFault | Cause.Done>();
        const refreshedCaps: DriverCapabilities[] = [];
        const updatedCaps: DriverCapabilities = {
          ...baseCaps(),
          optionGroups: [
            {
              key: 'approvalMode',
              widget: 'picker',
              label: 'Approval Mode',
              applies: 'now',
              rememberLastUsed: true,
              options: [
                {
                  id: 'ask',
                  label: 'Ask',
                  description: 'Ask before running tools',
                  tone: 'safe',
                  applies: 'now',
                  isHarnessDefault: true,
                  available: true,
                  disabledReason: null,
                },
                {
                  id: 'bypass',
                  label: 'Bypass',
                  description: 'Bypass all approvals',
                  tone: 'danger',
                  applies: 'now',
                  isHarnessDefault: false,
                  available: false,
                  disabledReason: 'Disabled by policy',
                },
              ],
            },
          ],
        };

        const source = stubSource({
          initialSessionId: 'native-setters',
          connect: () => Stream.fromQueue(eventQueue),
          setOption: () =>
            Effect.succeed({
              settings: {
                ...baseSettings(),
                options: { approvalMode: 'ask' },
                effectiveOptions: { approvalMode: 'ask' },
                pendingOptions: {},
              },
              capabilities: updatedCaps,
            }),
          setPlan: (on) =>
            Effect.succeed({
              settings: {
                ...baseSettings(),
                options: { approvalMode: 'ask' },
                effectiveOptions: { approvalMode: 'ask' },
                plan: false,
                pendingPlan: on,
              },
            }),
        });

        const session = yield* makeLiveSdkSession({
          executionId: 'sdk-setters',
          harness: 'claude',
          source,
          onEvent: (ev) =>
            ev._tag === 'SettingsChanged' && ev.capabilities !== undefined
              ? Effect.sync(() => {
                  refreshedCaps.push(ev.capabilities!);
                })
              : Effect.void,
        });

        yield* session.setOption('approvalMode', 'bypass');
        const snap1 = yield* session.snapshot;
        assert.equal(snap1.settings.options.approvalMode, 'ask');
        assert.equal(snap1.settings.effectiveOptions.approvalMode, 'ask');
        assert.equal(
          snap1.capabilities.optionGroups[0]?.options[1]?.disabledReason,
          'Disabled by policy',
        );
        assert.ok(refreshedCaps.some((c) => c.optionGroups[0]?.options.length === 2));

        yield* session.setPlan(true);
        const snap2 = yield* session.snapshot;
        assert.equal(snap2.settings.plan, false);
        assert.equal(snap2.settings.pendingPlan, true);
      }),
    ),
  );
});

test('send while a plan waits routes to revise regardless of skipActivePrompt and PlanApproved increments version across restarts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'isagi-plan-revise-'));
  const planPath = join(dir, 'approved-plan.json');
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const eventQueue = yield* Queue.unbounded<LiveSdkEvent, ToolFault | Cause.Done>();
          const receivedCommands: LiveSdkSourceCommand[] = [];
          const responses: Array<{ requestId: string; response: unknown }> = [];

          const source = stubSource({
            initialSessionId: 'native-plan',
            connect: (input) => {
              void Effect.runFork(
                input.pipe(
                  Stream.runForEach((cmd) =>
                    Effect.sync(() => {
                      receivedCommands.push(cmd);
                    }),
                  ),
                ),
              );
              return Stream.fromQueue(eventQueue);
            },
            revisePlan: (requestId, response) =>
              Effect.sync(() => {
                responses.push({ requestId, response });
                return 'opened_turn' as const;
              }),
          });

          const session = yield* makeLiveSdkSession({
            executionId: 'sdk-plan',
            harness: 'claude',
            source,
            approvedPlanPath: planPath,
          });

          yield* Queue.offer(eventQueue, {
            _tag: 'InteractionRequested',
            interaction: {
              kind: 'plan',
              requestId: 'plan-req-1',
              plan: { title: 'My Plan', markdown: '# Step 1', version: 1 },
              buildModes: ['ask'],
              requestedAt: 100,
            },
          });
          yield* Effect.sleep('20 millis');

          // Sending a composer message (even with skipActivePrompt: true) routes to revise
          const receipt = yield* session.send({
            id: 'revise-msg-1',
            prompt: 'Please add rollback steps',
            modifiers: [],
            delivery: 'send',
            skipActivePrompt: true,
          });
          assert.equal(receipt.id, 'revise-msg-1');
          assert.equal(receivedCommands.length, 0);
          assert.deepEqual(responses, [
            {
              requestId: 'plan-req-1',
              response: {
                id: 'revise-msg-1',
                prompt: 'Please add rollback steps',
                modifiers: [],
                attachments: [],
                delivery: 'send',
              },
            },
          ]);

          const snapAfterRevise = yield* session.snapshot;
          assert.ok(
            snapAfterRevise.history.some(
              (e) => e._tag === 'prompt' && e.text === 'Please add rollback steps',
            ),
          );

          // Approve v1 then v2 (even if adapter emits version: 1 again, live-session increments)
          yield* Queue.offer(eventQueue, {
            _tag: 'PlanApproved',
            plan: {
              title: 'My Plan',
              markdown: '# Step 1',
              version: 1,
              nativeSessionId: 'native-plan',
              buildMode: 'ask',
              approvedAt: 200,
            },
          });
          yield* Queue.offer(eventQueue, {
            _tag: 'PlanApproved',
            plan: {
              title: 'My Plan v2',
              markdown: '# Step 1 + 2',
              version: 1,
              nativeSessionId: 'native-plan',
              buildMode: 'ask',
              approvedAt: 300,
            },
          });
          yield* Effect.sleep('30 millis');

          const snapAfterApprove = yield* session.snapshot;
          assert.equal(snapAfterApprove.approvedPlan?.version, 2);
          const persisted = JSON.parse(readFileSync(planPath, 'utf8')) as ApprovedPlan;
          assert.equal(persisted.version, 2);
        }),
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Runs one live session over `history`, feeding `events` once connected; `drive` acts on it after they land. */
const runMarkerSession = (input: {
  readonly history: readonly LiveSdkEntry[];
  readonly marksPath: string;
  readonly events?: readonly LiveSdkEvent[];
  readonly drive?: (
    session: Effect.Success<ReturnType<typeof makeLiveSdkSession>>,
  ) => Effect.Effect<void, ToolFault>;
}) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const eventQueue = yield* Queue.unbounded<LiveSdkEvent, ToolFault | Cause.Done>();
        const commands = yield* Queue.unbounded<LiveSdkSourceCommand>();
        const drained = yield* Deferred.make<void>();
        const source = stubSource({
          initialSessionId: 'native-1',
          initialHistory: input.history,
          connect: (commandStream) =>
            Stream.unwrap(
              Effect.gen(function* () {
                yield* commandStream.pipe(
                  Stream.runForEach((cmd) => Queue.offer(commands, cmd).pipe(Effect.asVoid)),
                  Effect.forkScoped,
                );
                return Stream.fromQueue(eventQueue);
              }),
            ),
        });
        const session = yield* makeLiveSdkSession({
          executionId: 'sdk-markers',
          harness: 'claude',
          source,
          transcriptMarksPath: input.marksPath,
          onEvent: (ev) =>
            ev._tag === 'Notice' && ev.code === 'drained'
              ? Deferred.succeed(drained, undefined).pipe(Effect.asVoid)
              : Effect.void,
        });
        for (const event of input.events ?? []) yield* Queue.offer(eventQueue, event);
        yield* Queue.offer(eventQueue, {
          _tag: 'Notice',
          tone: 'info',
          code: 'drained',
          text: '',
          at: 0,
        });
        yield* Deferred.await(drained);
        if (input.drive) yield* input.drive(session);
        return yield* session.snapshot;
      }),
    ),
  );

const approvalRequest = (requestId: string): LiveSdkEvent => ({
  _tag: 'InteractionRequested',
  interaction: {
    kind: 'approval',
    requestId,
    toolName: 'Bash',
    title: 'Run command',
    command: 'ls',
    cwd: '/repo',
    detail: null,
    options: [{ id: 'allow_once', label: 'Allow', kind: 'allow_once', shortcutDigit: 1 }],
    requestedAt: 1,
  },
});

test('resolved interactions, skips, approved plans and prompt tags survive a fresh snapshot and a resumed session', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'isagi-markers-'));
  const marksPath = join(dir, 'transcript-markers.jsonl');
  const plan: ApprovedPlan = {
    title: 'Plan',
    markdown: '# Plan',
    version: 1,
    nativeSessionId: 'native-1',
    buildMode: 'auto-edit',
    approvedAt: 2,
  };
  const prompt = (text: string): LiveSdkEntry => ({
    _tag: 'prompt',
    parentToolUseId: null,
    text,
    isMeta: false,
  });
  const call = (toolUseId: string): LiveSdkEntry => ({
    _tag: 'toolCall',
    parentToolUseId: null,
    toolUseId,
    name: 'Bash',
    input: '{}',
    truncated: false,
    startedAt: undefined,
  });
  const result = (toolUseId: string): LiveSdkEntry => ({
    _tag: 'toolResult',
    parentToolUseId: null,
    toolUseId,
    content: 'ok',
    truncated: false,
    isError: false,
    finishedAt: undefined,
    durationMs: undefined,
  });
  try {
    const live = await runMarkerSession({
      history: [prompt('Run ls')],
      marksPath,
      events: [
        { _tag: 'Entry', entry: call('tool-1') },
        approvalRequest('req-1'),
        {
          _tag: 'InteractionResolved',
          requestId: 'req-1',
          kind: 'approval',
          outcome: 'approved',
        },
        { _tag: 'Entry', entry: result('tool-1') },
        {
          _tag: 'InteractionResolved',
          requestId: 'req-2',
          kind: 'question',
          outcome: 'answered',
          summary: 'Bash, Howdy',
        },
        { _tag: 'PlanApproved', plan },
        approvalRequest('req-3'),
      ],
      drive: (session) =>
        Effect.gen(function* () {
          yield* session.send({
            id: 'p-2',
            prompt: 'Do this instead',
            modifiers: [],
            delivery: 'steer',
            skipActivePrompt: true,
          });
        }),
    });
    // A reconnect's snapshot carries every marker at the history position it arrived at.
    assert.deepEqual(
      live.markers.map((marker) => [
        marker.kind,
        marker.anchor,
        marker.kind === 'interactionResolved' ? `${marker.outcome}:${marker.summary}` : null,
      ]),
      [
        ['interactionResolved', 2, 'approved:null'],
        ['interactionResolved', 3, 'answered:Bash, Howdy'],
        ['planApproved', 3, null],
        ['interactionResolved', 3, 'skipped:null'],
      ],
    );
    const livePrompt = live.history.at(-1);
    assert.equal(livePrompt?._tag === 'prompt' && livePrompt.delivery, 'steer');

    // The relaunched session's native history has other entries around the same calls and prompts.
    const thinking: LiveSdkEntry = { _tag: 'thinking', parentToolUseId: null, summary: '' };
    const restored = await runMarkerSession({
      history: [
        prompt('Run ls'),
        thinking,
        call('tool-1'),
        result('tool-1'),
        { _tag: 'text', parentToolUseId: null, text: 'Done.' },
        prompt('Do this instead'),
      ],
      marksPath,
    });
    assert.deepEqual(
      restored.markers.map((marker) => [marker.kind, marker.anchor]),
      [
        ['interactionResolved', 3],
        ['interactionResolved', 4],
        ['planApproved', 4],
        ['interactionResolved', 4],
      ],
    );
    const restoredPrompt = restored.history.at(-1);
    assert.equal(restoredPrompt?._tag === 'prompt' && restoredPrompt.delivery, 'steer');
    assert.equal(restoredPrompt?._tag === 'prompt' && restoredPrompt.skippedPrompt, true);
    const answered = restored.markers[1];
    assert.equal(answered?.kind === 'interactionResolved' && answered.summary, 'Bash, Howdy');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('model, effort, approval mode and a plan build mode are kept in gui-settings.json; plan mode is not', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'isagi-chosen-'));
  const settingsPath = join(dir, 'gui-settings.json');
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const session = yield* makeLiveSdkSession({
            executionId: 'sdk-chosen',
            harness: 'antigravity',
            source: stubSource({ connect: () => Stream.never }),
            chosenSettingsPath: settingsPath,
            chosenSettings: { model: 'claude-sonnet' },
          });
          yield* session.setOption('approvalMode', 'auto');
          yield* session.setEffort('medium');
          yield* session.setPlan(true);
          assert.deepEqual(readChosenSettings(settingsPath), {
            model: 'claude-sonnet',
            effort: 'medium',
            options: { approvalMode: 'auto' },
          });
          yield* session.respondToPrompt('plan-1', {
            kind: 'plan',
            decision: 'build',
            buildMode: 'auto-edit',
          });
          assert.equal(readChosenSettings(settingsPath).options?.approvalMode, 'auto-edit');
        }),
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a launch starts with the chosen settings: explicit options win, the config default options do not', () => {
  assert.deepEqual(
    launchSettings(
      { configOptions: { approvalMode: 'ask' } },
      { model: 'm-1', effort: 'medium', options: { approvalMode: 'auto' } },
    ),
    {
      model: 'm-1',
      effort: 'medium',
      options: { approvalMode: 'auto' },
      optionSources: { approvalMode: 'chosen' },
    },
  );
  assert.deepEqual(
    launchSettings(
      { model: 'explicit', explicitOptions: { agent: 'plan' }, configOptions: { agent: 'build' } },
      { model: 'm-1', effort: null, options: { agent: 'code' } },
    ),
    {
      model: 'explicit',
      options: { agent: 'plan' },
      optionSources: { agent: 'explicit' },
    },
  );
  assert.deepEqual(launchSettings({ configOptions: { approvalMode: 'ask' } }, {}), {
    options: { approvalMode: 'ask' },
    optionSources: { approvalMode: 'config' },
  });
  assert.deepEqual(readChosenSettings(join(tmpdir(), 'isagi-missing', 'gui-settings.json')), {});
});

test('thinkingStartedAt persists across steer prompts and status entries, and clears on stretch-ending events', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'isagi-thinking-'));
  const marksPath = join(dir, 'transcript-markers.jsonl');
  try {
    const afterSteerAndStatus = await runMarkerSession({
      history: [],
      marksPath,
      events: [
        {
          _tag: 'Entry',
          entry: { _tag: 'thinking', parentToolUseId: null, summary: '', startedAt: 42 },
        },
        {
          _tag: 'Entry',
          entry: { _tag: 'status', parentToolUseId: null, text: 'Background task running' },
        },
      ],
      drive: (session) =>
        session
          .send({
            id: 'steer-1',
            prompt: 'Focus on tests',
            modifiers: [],
            delivery: 'steer',
            skipActivePrompt: false,
          })
          .pipe(Effect.asVoid),
    });
    assert.equal(afterSteerAndStatus.thinkingStartedAt, 42);

    const afterChecklist = await runMarkerSession({
      history: [],
      marksPath,
      events: [
        {
          _tag: 'Entry',
          entry: { _tag: 'thinking', parentToolUseId: null, summary: '', startedAt: 42 },
        },
        {
          _tag: 'Entry',
          entry: {
            _tag: 'checklist',
            parentToolUseId: null,
            steps: [{ state: 'in_progress', title: 'Run tests' }],
          },
        },
      ],
    });
    assert.equal(afterChecklist.thinkingStartedAt, null);

    const afterInteraction = await runMarkerSession({
      history: [],
      marksPath,
      events: [
        {
          _tag: 'Entry',
          entry: { _tag: 'thinking', parentToolUseId: null, summary: '', startedAt: 42 },
        },
        approvalRequest('req-think'),
      ],
    });
    assert.equal(afterInteraction.thinkingStartedAt, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 1 discoverSkills broadcasts SettingsChanged even when connect() already reported settings, and partial SettingsChanged never wipes skills', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const allowDiscovery = yield* Deferred.make<void>();
        const eventsQueue = yield* Queue.unbounded<LiveSdkSourceEvent, ToolFault | Cause.Done>();
        const recorded: LiveSdkEvent[] = [];

        const source = stubSource({
          initialSessionId: 'resume-1',
          skillRefresh: 'pull',
          discoverSkills: Deferred.await(allowDiscovery).pipe(
            Effect.as([
              { name: 'worktree-skill', description: 'Scoped to cwd' },
            ] as readonly Skill[]),
          ),
          connect: () => Stream.fromQueue(eventsQueue),
        });

        const session = yield* makeLiveSdkSession({
          executionId: 'sdk-skills-race',
          harness: 'codex',
          source,
          onEvent: (event) =>
            Effect.sync(() => {
              recorded.push(event);
            }),
        });

        // Connect emits SettingsChanged BEFORE discoverSkills resolves (setting sourceReportedSettings = true)
        yield* Queue.offer(eventsQueue, {
          _tag: 'SettingsChanged',
          settings: { ...baseSettings(), effectiveOptions: { approvalMode: 'auto' } },
          capabilities: baseCaps(),
        });
        yield* Effect.sleep('20 millis');

        // Now allow Phase 1 discoverSkills to resolve
        yield* Deferred.succeed(allowDiscovery, undefined);
        yield* Effect.sleep('30 millis');

        // Skills must have been broadcast despite sourceReportedSettings === true
        assert.ok(
          recorded.some(
            (e) =>
              e._tag === 'SettingsChanged' &&
              e.capabilities?.skills.some((s) => s.name === 'worktree-skill'),
          ),
        );

        // A subsequent partial SettingsChanged with DriverCapabilities must NEVER wipe skills
        yield* Queue.offer(eventsQueue, {
          _tag: 'SettingsChanged',
          settings: { ...baseSettings(), effectiveOptions: { approvalMode: 'ask' } },
          capabilities: baseCaps(),
        });
        yield* Effect.sleep('20 millis');
        const caps = yield* session.capabilities;
        assert.deepEqual(caps.skills, [{ name: 'worktree-skill', description: 'Scoped to cwd' }]);
      }),
    ),
  );
});

test('Pull-based skillRefresh re-discovers after Settled (emitting only on diff), while push-based handles SkillsUpdated without polling', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        // 1. Pull-based harness (e.g. Codex / Claude)
        let pullCalls = 0;
        let currentPullSkills: readonly Skill[] = [{ name: 'initial', description: 'First' }];
        const pullQueue = yield* Queue.unbounded<LiveSdkSourceEvent, ToolFault | Cause.Done>();
        const pullRecorded: LiveSdkEvent[] = [];

        const pullSession = yield* makeLiveSdkSession({
          executionId: 'sdk-pull-refresh',
          harness: 'codex',
          source: stubSource({
            initialSessionId: 'pull-1',
            skillRefresh: 'pull',
            discoverSkills: Effect.sync(() => {
              pullCalls += 1;
              return currentPullSkills;
            }),
            connect: () => Stream.fromQueue(pullQueue),
          }),
          onEvent: (event) =>
            Effect.sync(() => {
              pullRecorded.push(event);
            }),
        });

        yield* Effect.sleep('30 millis');
        assert.equal(pullCalls, 1);
        const settingsBeforeFirstSettled = pullRecorded.filter(
          (e) => e._tag === 'SettingsChanged',
        ).length;

        // Settled with unchanged skills -> re-runs discoverSkills, but emits NO extra SettingsChanged
        yield* Queue.offer(pullQueue, { _tag: 'Settled' });
        yield* Effect.sleep('30 millis');
        assert.equal(pullCalls, 2);
        assert.equal(
          pullRecorded.filter((e) => e._tag === 'SettingsChanged').length,
          settingsBeforeFirstSettled,
        );

        // New skill appears on disk -> Settled re-runs discoverSkills and emits SettingsChanged
        currentPullSkills = [
          { name: 'initial', description: 'First' },
          { name: 'added-mid-turn', description: 'Second' },
        ];
        yield* Queue.offer(pullQueue, { _tag: 'Settled' });
        yield* Effect.sleep('30 millis');
        assert.equal(pullCalls, 3);
        const pullCaps = yield* pullSession.capabilities;
        assert.equal(pullCaps.skills.length, 2);
        assert.equal(pullCaps.skills[1]?.name, 'added-mid-turn');
        assert.equal(
          pullRecorded.filter((e) => e._tag === 'SettingsChanged').length,
          settingsBeforeFirstSettled + 1,
        );

        // 2. Push-based harness (e.g. Antigravity)
        let pushDiscoverCalls = 0;
        const pushQueue = yield* Queue.unbounded<LiveSdkSourceEvent, ToolFault | Cause.Done>();
        const pushSession = yield* makeLiveSdkSession({
          executionId: 'sdk-push-refresh',
          harness: 'antigravity',
          source: stubSource({
            initialSessionId: 'push-1',
            skillRefresh: 'push',
            discoverSkills: Effect.sync(() => {
              pushDiscoverCalls += 1;
              return [{ name: 'initial', description: 'First' }];
            }),
            connect: () => Stream.fromQueue(pushQueue),
          }),
        });

        yield* Effect.sleep('30 millis');
        assert.equal(pushDiscoverCalls, 1);

        // Settled must NOT poll discoverSkills for push-based harnesses
        yield* Queue.offer(pushQueue, { _tag: 'Settled' });
        yield* Effect.sleep('30 millis');
        assert.equal(pushDiscoverCalls, 1);

        // SkillsUpdated pushes new skills directly into session capabilities
        yield* Queue.offer(pushQueue, {
          _tag: 'SkillsUpdated',
          skills: [{ name: 'pushed-skill', description: 'From ACP' }],
        });
        yield* Effect.sleep('20 millis');
        const pushCaps = yield* pushSession.capabilities;
        assert.deepEqual(pushCaps.skills, [{ name: 'pushed-skill', description: 'From ACP' }]);
      }),
    ),
  );
});

test('Transient Phase 1 discoverSkills failure retries and populates session.skills cleanly', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        let attempts = 0;
        const session = yield* makeLiveSdkSession({
          executionId: 'sdk-retry-skills',
          harness: 'claude',
          source: stubSource({
            skillRefresh: 'pull',
            discoverSkills: Effect.suspend(() => {
              attempts += 1;
              if (attempts === 1) {
                return Effect.fail(new SkillsUnavailable({ reason: 'Failed' }));
              }
              return Effect.succeed([{ name: 'recovered', description: 'After retry' }]);
            }),
            connect: () => Stream.empty,
          }),
        });

        const skills = yield* session.skills;
        assert.equal(attempts, 2);
        assert.deepEqual(skills, [{ name: 'recovered', description: 'After retry' }]);
      }),
    ),
  );
});

test('Push SkillsUpdated landing while discoverSkills is in flight is not overwritten by stale discovery result', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const discoveryStarted = yield* Deferred.make<void>();
        const releaseDiscovery = yield* Deferred.make<readonly Skill[]>();
        const eventsQueue = yield* Queue.unbounded<LiveSdkSourceEvent, ToolFault | Cause.Done>();

        const session = yield* makeLiveSdkSession({
          executionId: 'sdk-push-vs-discovery',
          harness: 'antigravity',
          source: stubSource({
            initialSessionId: 'resume-push-1',
            skillRefresh: 'push',
            discoverSkills: Deferred.succeed(discoveryStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseDiscovery)),
            ),
            connect: () => Stream.fromQueue(eventsQueue),
          }),
        });

        // Wait for Phase 1 discoverSkills to be in flight
        yield* Deferred.await(discoveryStarted);

        // Newer push arrives while discovery is still in flight
        const pushed: readonly Skill[] = [{ name: 'newer-push', description: 'Fresh from ACP' }];
        yield* Queue.offer(eventsQueue, { _tag: 'SkillsUpdated', skills: pushed });
        yield* Effect.sleep('20 millis');

        // Stale discovery finishes afterwards -> must NOT overwrite the newer pushed list
        yield* Deferred.succeed(releaseDiscovery, [
          { name: 'stale-discovery', description: 'Older' },
        ]);
        yield* Effect.sleep('20 millis');

        const caps = yield* session.capabilities;
        assert.deepEqual(caps.skills, pushed);
      }),
    ),
  );
});

test('pre-connect settings update effectiveApprovalMode/plan/model cleanly and survive late Phase 1 handshake', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const releaseHandshake = yield* Deferred.make<void>();
        const caps: DriverCapabilities = {
          ...baseCaps(),
          models: [
            {
              id: 'model-a',
              displayName: 'Model A',
              supportedEfforts: ['low', 'medium'],
              defaultEffort: 'medium',
              supportsImages: true,
            },
            {
              id: 'model-b',
              displayName: 'Model B',
              supportedEfforts: ['high', 'max'],
              defaultEffort: 'high',
              supportsImages: true,
            },
          ],
        };
        const source = stubSource({
          connect: () => Stream.never,
          handshake: Deferred.await(releaseHandshake).pipe(
            Effect.as({
              capabilities: caps,
              settings: {
                model: 'model-a',
                effort: 'medium',
                options: {},
                effectiveOptions: { approvalMode: 'ask' },
                pendingOptions: { approvalMode: 'bypass' },
                plan: false,
                pendingPlan: true,
              },
              context: null,
            }),
          ),
        });

        const session = yield* makeLiveSdkSession({
          executionId: 'sdk-preconnect-settings',
          harness: 'claude',
          source,
        });

        // Pick mode and plan while Phase 1 handshake is still in flight
        yield* session.setOption('approvalMode', 'auto');
        yield* session.setPlan(true);
        const beforeHandshake = yield* session.snapshot;
        assert.equal(beforeHandshake.settings.options.approvalMode, 'auto');
        assert.equal(beforeHandshake.settings.effectiveOptions.approvalMode, 'auto');
        assert.equal(beforeHandshake.settings.pendingOptions.approvalMode, undefined);
        assert.equal(beforeHandshake.settings.plan, true);
        assert.equal(beforeHandshake.settings.pendingPlan, null);

        // Late handshake must not clobber user-touched mode/plan or leak pre-connect pending fields
        yield* Deferred.succeed(releaseHandshake, undefined);
        for (let i = 0; i < 40; i++) {
          if ((yield* session.snapshot).capabilities.models.length > 0) break;
          yield* Effect.sleep('10 millis');
        }
        const afterHandshake = yield* session.snapshot;
        assert.equal(afterHandshake.settings.options.approvalMode, 'auto');
        assert.equal(afterHandshake.settings.effectiveOptions.approvalMode, 'auto');
        assert.equal(afterHandshake.settings.pendingOptions.approvalMode, undefined);
        assert.equal(afterHandshake.settings.plan, true);
        assert.equal(afterHandshake.settings.pendingPlan, null);
        assert.equal(afterHandshake.settings.model, 'model-a');
        assert.equal(afterHandshake.settings.effort, 'medium');

        // Switching model pre-connect reconciles effort to the new model's default
        yield* session.setModel('model-b');
        const afterModel = yield* session.snapshot;
        assert.equal(afterModel.settings.model, 'model-b');
        assert.equal(afterModel.settings.effort, 'high');

        // Changing approval mode after handshake still moves effectiveOptions.approvalMode
        yield* session.setOption('approvalMode', 'ask');
        const afterMode = yield* session.snapshot;
        assert.equal(afterMode.settings.options.approvalMode, 'ask');
        assert.equal(afterMode.settings.effectiveOptions.approvalMode, 'ask');
        assert.equal(afterMode.settings.pendingOptions.approvalMode, undefined);
      }),
    ),
  );
});

test('Phase 1 handshake retries transient failures and recovers on connect', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        let attempts = 0;
        const source = stubSource({
          connect: () => Stream.never,
          handshake: Effect.suspend(() => {
            attempts += 1;
            if (attempts < 2) {
              return Effect.fail(new ToolFault({ reason: 'TransientStartupFailure' }));
            }
            return Effect.succeed({
              capabilities: baseCaps(),
              settings: {
                ...baseSettings(),
                model: 'claude-sonnet',
                effort: 'medium',
                effectiveOptions: { approvalMode: 'ask' },
              },
              context: null,
            });
          }),
        });

        const session = yield* makeLiveSdkSession({
          executionId: 'sdk-handshake-retry',
          harness: 'claude',
          source,
        });

        for (let i = 0; i < 50; i++) {
          if ((yield* session.snapshot).settings.model === 'claude-sonnet') break;
          yield* Effect.sleep('20 millis');
        }
        assert.equal(attempts, 2);
        const snap = yield* session.snapshot;
        assert.equal(snap.settings.model, 'claude-sonnet');
        assert.equal(snap.settings.effort, 'medium');
        assert.equal(snap.settings.effectiveOptions.approvalMode, 'ask');
      }),
    ),
  );
});

test('recovery handshake after connect is not overwritten by placeholder capabilities when source emits SettingsChanged without capabilities', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        let attempts = 0;
        const initialFailed = yield* Deferred.make<void>();
        const releaseRecoveryHandshake = yield* Deferred.make<void>();
        const liveSettingsApplied = yield* Deferred.make<void>();
        const recoveryApplied = yield* Deferred.make<void>();
        const eventQueue = yield* Queue.unbounded<LiveSdkSourceEvent, ToolFault | Cause.Done>();

        const source = stubSource({
          handshake: Effect.suspend(() => {
            attempts += 1;
            if (attempts <= 3) {
              // Initial attempt + 2 retries all fail -> handshakeState becomes Failed
              if (attempts === 3) {
                return Deferred.succeed(initialFailed, undefined).pipe(
                  Effect.andThen(Effect.fail(new ToolFault({ reason: 'TransientStartupFailure' }))),
                );
              }
              return Effect.fail(new ToolFault({ reason: 'TransientStartupFailure' }));
            }
            // Recovery attempt triggered by ensureConnected
            return Deferred.await(releaseRecoveryHandshake).pipe(
              Effect.as({
                capabilities: {
                  ...baseCaps(),
                  plan: { supported: true, applies: 'now' as const },
                  supportsSteer: true,
                  supportsImages: true,
                },
                settings: {
                  ...baseSettings(),
                  model: 'codex-default',
                  effort: 'medium',
                  effectiveApprovalMode: 'ask' as const,
                },
                context: null,
              }),
            );
          }),
          connect: () => Stream.fromQueue(eventQueue),
        });

        const session = yield* makeLiveSdkSession({
          executionId: 'sdk-recovery-placeholder',
          harness: 'codex',
          source,
          supportsResume: true,
          onEvent: (ev) =>
            Effect.gen(function* () {
              if (
                ev._tag === 'SettingsChanged' &&
                ev.settings.effectiveOptions.approvalMode === 'auto'
              ) {
                yield* Deferred.succeed(liveSettingsApplied, undefined);
              }
              if (ev._tag === 'SettingsChanged' && ev.capabilities !== undefined) {
                yield* Deferred.succeed(recoveryApplied, undefined);
              }
            }),
        });

        // Wait for initial handshake + retries to exhaust and fail
        yield* Deferred.await(initialFailed);
        yield* Effect.sleep('20 millis');

        // supportsResume is already true from the driver even while handshake failed
        assert.equal((yield* session.capabilities).supportsResume, true);

        // Sending a prompt triggers ensureConnected -> forks recovery handshake alongside connect()
        yield* session.send({ id: 'p-1', prompt: 'hi', modifiers: [], delivery: 'send' });

        // Source emits capability-less SettingsChanged BEFORE recovery handshake resolves
        yield* Queue.offer(eventQueue, {
          _tag: 'SettingsChanged',
          settings: { ...baseSettings(), effectiveOptions: { approvalMode: 'auto' } },
        });
        yield* Deferred.await(liveSettingsApplied);

        // Release recovery handshake -> must replace placeholder capabilities (not keep false flags)
        yield* Deferred.succeed(releaseRecoveryHandshake, undefined);
        yield* Deferred.await(recoveryApplied);

        const caps = yield* session.capabilities;
        assert.equal(caps.supportsSteer, true);
        assert.equal(caps.supportsImages, true);
        assert.equal(caps.plan.supported, true);
        assert.equal(caps.supportsResume, true);
        // Live source's effectiveApprovalMode must still be preserved
        assert.equal((yield* session.snapshot).settings.effectiveOptions.approvalMode, 'auto');
      }),
    ),
  );
});

test('driver-owned supportsResume is present before handshake and preserved across source SettingsChanged with capabilities', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const releaseHandshake = yield* Deferred.make<void>();
        const capsUpdated = yield* Deferred.make<void>();
        const eventQueue = yield* Queue.unbounded<LiveSdkSourceEvent, ToolFault | Cause.Done>();

        const source = stubSource({
          initialSessionId: 'native-1',
          handshake: Deferred.await(releaseHandshake).pipe(
            Effect.as({
              capabilities: baseCaps(),
              settings: baseSettings(),
              context: null,
            }),
          ),
          connect: () => Stream.fromQueue(eventQueue),
        });

        const session = yield* makeLiveSdkSession({
          executionId: 'sdk-resume-flag',
          harness: 'claude',
          source,
          supportsResume: true,
          onEvent: (ev) =>
            ev._tag === 'SettingsChanged' && ev.capabilities !== undefined
              ? Deferred.succeed(capsUpdated, undefined).pipe(Effect.asVoid)
              : Effect.void,
        });

        // Immediately true on open before handshake resolves
        assert.equal((yield* session.capabilities).supportsResume, true);

        // Source emits SettingsChanged carrying capabilities -> supportsResume stays true
        yield* Queue.offer(eventQueue, {
          _tag: 'SettingsChanged',
          settings: baseSettings(),
          capabilities: { ...baseCaps(), protocolLabel: 'Updated Protocol' },
        });
        yield* Deferred.await(capsUpdated);

        const caps = yield* session.capabilities;
        assert.equal(caps.protocolLabel, 'Updated Protocol');
        assert.equal(caps.supportsResume, true);

        yield* Deferred.succeed(releaseHandshake, undefined);
      }),
    ),
  );
});

test('rewind trims history, broadcasts a fresh Snapshot, and refuses unsupported or busy sessions', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const eventQueue = yield* Queue.unbounded<LiveSdkSourceEvent, ToolFault | Cause.Done>();
        const initialHistory = [
          {
            _tag: 'prompt' as const,
            parentToolUseId: null,
            id: 'p-1',
            text: 'first',
            isMeta: false,
          },
          { _tag: 'text' as const, parentToolUseId: null, text: 'reply 1' },
          {
            _tag: 'prompt' as const,
            parentToolUseId: null,
            id: 'p-2',
            text: 'second',
            isMeta: false,
          },
          { _tag: 'text' as const, parentToolUseId: null, text: 'reply 2' },
        ];
        const source = stubSource({
          initialSessionId: 'native-rewind',
          initialHistory,
          handshake: Effect.succeed({
            capabilities: { ...baseCaps(), rewind: { conversation: true, files: true } },
            settings: baseSettings(),
            context: null,
          }),
          connect: () => Stream.fromQueue(eventQueue),
          previewRewind: (targetPromptId) =>
            Effect.succeed({
              canRewind: targetPromptId === 'p-2',
              filesStatus: 'checked' as const,
              files: { count: 2, insertions: 10, deletions: 3 },
            }),
          rewind: ({ targetPromptId, revertFiles }) =>
            Effect.succeed({
              sessionId: targetPromptId === 'p-1' ? null : 'native-rewind',
              history: targetPromptId === 'p-2' ? initialHistory.slice(0, 2) : [],
              spawns: [],
              filesReverted: revertFiles ? 2 : 0,
            }),
        });

        let resetCount = 0;
        const session = yield* makeLiveSdkSession({
          executionId: 'sdk-rewind-1',
          harness: 'claude',
          source,
          onConversationReset: () =>
            Effect.sync(() => {
              resetCount += 1;
            }),
        });

        // Wait for handshake capabilities to load.
        yield* Effect.sleep('20 millis');

        // Busy / background tasks refuse rewind with `busy` (R1).
        yield* Queue.offer(eventQueue, { _tag: 'BackgroundTasks', count: 1 });
        yield* Effect.sleep('15 millis');
        const busyRefusal = yield* session
          .rewind({ targetPromptId: 'p-2', revertFiles: false })
          .pipe(Effect.flip);
        assert.equal(busyRefusal._tag, 'RewindRefused');
        if (busyRefusal._tag === 'RewindRefused') assert.equal(busyRefusal.reason, 'busy');
        yield* Queue.offer(eventQueue, { _tag: 'BackgroundTasks', count: 0 });
        yield* Effect.sleep('15 millis');

        const preview = yield* session.previewRewind('p-2');
        assert.equal(preview.canRewind, true);
        assert.equal(preview.firstRemovedPromptId, 'p-2');
        assert.equal(preview.filesStatus, 'checked');
        assert.deepEqual(preview.files, { count: 2, insertions: 10, deletions: 3 });

        const observed: LiveSdkObservation[] = [];
        const collector = yield* session.observe.pipe(
          Stream.take(2),
          Stream.runForEach((obs) =>
            Effect.sync(() => {
              observed.push(obs);
            }),
          ),
          Effect.forkScoped,
        );
        yield* Effect.sleep('15 millis');

        const result = yield* session.rewind({ targetPromptId: 'p-2', revertFiles: true });
        assert.equal(result.filesReverted, 2);
        assert.equal(resetCount, 0);

        yield* Fiber.join(collector);
        assert.equal(observed.length, 2);
        assert.equal(observed[0]?._tag, 'Snapshot');
        assert.equal(observed[1]?._tag, 'Snapshot');
        if (observed[1]?._tag === 'Snapshot') {
          assert.equal(observed[1].history.length, 2);
        }

        // Rewinding turn 1 (sessionId === null) invokes onConversationReset.
        yield* session.rewind({ targetPromptId: 'p-1', revertFiles: false });
        assert.equal(resetCount, 1);

        // Unsupported file rewind refuses cleanly on conversation-only harness.
        const codexSource = stubSource({
          initialSessionId: 'codex-1',
          handshake: Effect.succeed({
            capabilities: { ...baseCaps(), rewind: { conversation: true, files: false } },
            settings: baseSettings(),
            context: null,
          }),
          connect: () => Stream.never,
          rewind: () => Effect.fail(new ToolFault({ reason: 'CodexRewindResyncFailed' })),
        });
        const codexSession = yield* makeLiveSdkSession({
          executionId: 'sdk-rewind-2',
          harness: 'codex',
          source: codexSource,
        });
        yield* Effect.sleep('20 millis');
        const refusal = yield* codexSession
          .rewind({ targetPromptId: 't-1', revertFiles: true })
          .pipe(Effect.flip);
        assert.equal(refusal._tag, 'RewindRefused');
        if (refusal._tag === 'RewindRefused') {
          assert.equal(refusal.reason, 'files_unsupported');
        }

        // A post-commit ToolFault from source.rewind faults the session honestly (B3/B4).
        const faulted = yield* codexSession
          .rewind({ targetPromptId: 't-1', revertFiles: false })
          .pipe(Effect.flip);
        assert.equal(faulted._tag, 'ToolFault');
        const sessionFault = yield* codexSession.fault;
        assert.equal(sessionFault.reason, 'CodexRewindResyncFailed');

        // A failing onConversationReset on turn-1 reset faults the session instead of swallowing.
        const resetFailSource = stubSource({
          initialSessionId: 'reset-1',
          handshake: Effect.succeed({
            capabilities: { ...baseCaps(), rewind: { conversation: true, files: false } },
            settings: baseSettings(),
            context: null,
          }),
          connect: () => Stream.never,
          rewind: () =>
            Effect.succeed({ sessionId: null, history: [], spawns: [], filesReverted: 0 }),
        });
        const resetFailSession = yield* makeLiveSdkSession({
          executionId: 'sdk-rewind-reset-fail',
          harness: 'claude',
          source: resetFailSource,
          onConversationReset: () =>
            Effect.fail(new ToolFault({ reason: 'RewindResetRecordFailed' })),
        });
        yield* Effect.sleep('20 millis');
        const resetErr = yield* resetFailSession
          .rewind({ targetPromptId: 'p-1', revertFiles: false })
          .pipe(Effect.flip);
        assert.equal(resetErr._tag, 'ToolFault');
        assert.equal((yield* resetFailSession.fault).reason, 'RewindResetRecordFailed');
      }),
    ),
  );
});

test('previewRewind names the first prompt that will go which this history shows', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const prompt = (id: string, extra: object = {}): LiveSdkEntry => ({
          _tag: 'prompt',
          parentToolUseId: null,
          id,
          text: id,
          isMeta: false,
          ...extra,
        });
        let alsoRemovedPromptIds: readonly string[] = [];
        const source = stubSource({
          initialSessionId: 'native-preview',
          initialHistory: [
            prompt('answered'),
            { _tag: 'text', parentToolUseId: null, text: 'reply' },
            prompt('meta', { isMeta: true }),
            prompt('steered', { delivery: 'steer' }),
            prompt('unanswered'),
            prompt('target'),
          ],
          handshake: Effect.succeed({
            capabilities: { ...baseCaps(), rewind: { conversation: true, files: false } },
            settings: baseSettings(),
            context: null,
          }),
          connect: () => Stream.never,
          previewRewind: () =>
            Effect.succeed({
              canRewind: true,
              alsoRemovedPromptIds,
              filesStatus: 'unsupported',
              files: null,
            }),
        });
        const session = yield* makeLiveSdkSession({
          executionId: 'sdk-preview-shown',
          harness: 'antigravity',
          source,
        });
        yield* Effect.sleep('20 millis');

        const cases: ReadonlyArray<readonly [readonly string[], string]> = [
          [[], 'target'],
          [['unanswered'], 'unanswered'],
          [['steered', 'unanswered'], 'steered'],
          // Prompts the driver sent on its own, or that this history hides, are passed over.
          [['plan-build-1', 'meta', 'unanswered'], 'unanswered'],
          [['plan-build-1'], 'target'],
        ];
        for (const [also, expected] of cases) {
          alsoRemovedPromptIds = also;
          assert.deepEqual(yield* session.previewRewind('target'), {
            canRewind: true,
            firstRemovedPromptId: expected,
            filesStatus: 'unsupported',
            files: null,
          });
        }
      }),
    ),
  );
});

test('LiveSdkSession.rewind supports fork-style sessionId replacement, remaps markers/plan, and calls onSessionReplaced', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'isagi-live-sdk-fork-rewind-'));
  const marksPath = join(dir, 'transcript-markers.jsonl');
  const approvedPlanPath = join(dir, 'approved-plan.json');
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const eventQueue = yield* Queue.unbounded<LiveSdkSourceEvent, ToolFault | Cause.Done>();
          const replacedIds: string[] = [];
          let resetCount = 0;

          const source = stubSource({
            initialSessionId: 'native-orig',
            handshake: Effect.succeed({
              capabilities: { ...baseCaps(), rewind: { conversation: true, files: false } },
              settings: baseSettings(),
              context: null,
            }),
            connect: () => Stream.fromQueue(eventQueue),
            previewRewind: () =>
              Effect.succeed({
                canRewind: true,
                filesStatus: 'unsupported',
                files: null,
              }),
            rewind: () =>
              Effect.succeed({
                sessionId: 'native-forked',
                history: [
                  { _tag: 'prompt', id: 'p-1', parentToolUseId: null, isMeta: false, text: 'one' },
                  { _tag: 'text', parentToolUseId: null, text: 'reply one' },
                ],
                spawns: [],
                filesReverted: 0,
              }),
          });

          const session = yield* makeLiveSdkSession({
            executionId: 'sdk-fork-rewind-1',
            harness: 'antigravity',
            source,
            transcriptMarksPath: marksPath,
            approvedPlanPath,
            onConversationReset: () =>
              Effect.sync(() => {
                resetCount += 1;
              }),
            onSessionReplaced: (sessionId) =>
              Effect.sync(() => {
                replacedIds.push(sessionId);
              }),
          });

          yield* session.send({ id: 'p-1', prompt: 'one', modifiers: [], delivery: 'send' });
          yield* Queue.offer(eventQueue, {
            _tag: 'Entry',
            entry: { _tag: 'text', parentToolUseId: null, text: 'reply one' },
          });
          yield* Queue.offer(eventQueue, {
            _tag: 'PlanApproved',
            plan: {
              title: 'Surviving plan',
              markdown: '# Plan',
              version: 1,
              nativeSessionId: 'native-orig',
              buildMode: 'ask',
              approvedAt: 1000,
            },
          });
          yield* Queue.offer(eventQueue, { _tag: 'Settled' });
          yield* Effect.sleep('20 millis');

          yield* session.send({ id: 'p-2', prompt: 'two', modifiers: [], delivery: 'send' });
          yield* Queue.offer(eventQueue, {
            _tag: 'Entry',
            entry: { _tag: 'text', parentToolUseId: null, text: 'reply two' },
          });
          yield* Queue.offer(eventQueue, { _tag: 'Settled' });
          yield* Effect.sleep('20 millis');

          yield* session.rewind({ targetPromptId: 'p-2', revertFiles: false });

          assert.equal(resetCount, 0);
          assert.deepEqual(replacedIds, ['native-forked']);
          const snap = yield* session.snapshot;
          assert.equal(snap.history.length, 2);
          assert.equal(snap.markers.length, 1);
          assert.equal(snap.markers[0]?.kind, 'planApproved');
          assert.equal(snap.approvedPlan?.title, 'Surviving plan');
          assert.equal(snap.approvedPlan?.nativeSessionId, 'native-forked');

          // A failing onSessionReplaced faults the session instead of silently losing identity.
          const failSource = stubSource({
            initialSessionId: 'native-a',
            handshake: Effect.succeed({
              capabilities: { ...baseCaps(), rewind: { conversation: true, files: false } },
              settings: baseSettings(),
              context: null,
            }),
            connect: () => Stream.never,
            rewind: () =>
              Effect.succeed({
                sessionId: 'native-b',
                history: [],
                spawns: [],
                filesReverted: 0,
              }),
          });
          const failSession = yield* makeLiveSdkSession({
            executionId: 'sdk-fork-rewind-fail',
            harness: 'antigravity',
            source: failSource,
            onSessionReplaced: () =>
              Effect.fail(new ToolFault({ reason: 'RewindSessionRecordFailed' })),
          });
          yield* Effect.sleep('20 millis');
          const err = yield* failSession
            .rewind({ targetPromptId: 'p-2', revertFiles: false })
            .pipe(Effect.flip);
          assert.equal(err._tag, 'ToolFault');
          assert.equal((yield* failSession.fault).reason, 'RewindSessionRecordFailed');
        }),
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('threadThinkingStartedAt clears by linked toolCall.toolUseId, spawn.toolUseId, and child TextDelta', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const eventQueue = yield* Queue.unbounded<LiveSdkSourceEvent, ToolFault | Cause.Done>();
        const source = stubSource({
          initialSessionId: 'native-think',
          connect: () => Stream.fromQueue(eventQueue),
        });
        const session = yield* makeLiveSdkSession({
          executionId: 'sdk-thread-thinking',
          harness: 'codex',
          source,
        });

        // 1. Linked toolCall.toolUseId differs from spawn.id (Codex)
        yield* Queue.offer(eventQueue, {
          _tag: 'Entry',
          entry: {
            _tag: 'toolCall',
            parentToolUseId: null,
            toolUseId: 'call-codex-1',
            name: 'collabAgentToolCall',
            input: '{}',
            truncated: false,
            startedAt: undefined,
            spawnId: 'codex:t1:turn1:0',
          },
        });
        yield* Queue.offer(eventQueue, {
          _tag: 'Entry',
          entry: {
            _tag: 'thinking',
            parentToolUseId: 'call-codex-1',
            summary: 'Inspecting',
            startedAt: 100,
          },
        });
        yield* Queue.offer(eventQueue, {
          _tag: 'Entry',
          entry: {
            _tag: 'thinking',
            parentToolUseId: 'call-promoted-1',
            summary: 'Running',
            startedAt: 200,
          },
        });
        yield* Effect.sleep('20 millis');
        assert.deepEqual((yield* session.snapshot).threadThinkingStartedAt, {
          'call-codex-1': 100,
          'call-promoted-1': 200,
        });

        // Settling Codex spawn clears call-codex-1 via history toolCall.spawnId
        yield* Queue.offer(eventQueue, {
          _tag: 'SpawnUpserted',
          spawn: {
            id: 'codex:t1:turn1:0',
            kind: 'subagent',
            title: 'Sub-agent',
            subtitle: null,
            status: 'failed',
            parentToolUseId: null,
            stretches: [{ state: 'ended', startedAt: 50, endedAt: 150 }],
            canReply: false,
            canStop: false,
          },
        });
        // Settling spawn with toolUseId clears call-promoted-1 via spawn.toolUseId
        yield* Queue.offer(eventQueue, {
          _tag: 'SpawnUpserted',
          spawn: {
            id: 'promoted-spawn',
            toolUseId: 'call-promoted-1',
            kind: 'subagent',
            title: 'Promoted',
            subtitle: null,
            status: 'completed',
            parentToolUseId: null,
            stretches: [{ state: 'ended', startedAt: 50, endedAt: 250 }],
            canReply: false,
            canStop: false,
          },
        });
        yield* Effect.sleep('20 millis');
        assert.deepEqual((yield* session.snapshot).threadThinkingStartedAt, {});

        // TextDelta for a child thread clears only that thread's thinking stamp
        yield* Queue.offer(eventQueue, {
          _tag: 'Entry',
          entry: {
            _tag: 'thinking',
            parentToolUseId: 'call-live-1',
            summary: 'Thinking',
            startedAt: 300,
          },
        });
        yield* Effect.sleep('20 millis');
        assert.deepEqual((yield* session.snapshot).threadThinkingStartedAt, { 'call-live-1': 300 });
        yield* Queue.offer(eventQueue, {
          _tag: 'TextDelta',
          parentToolUseId: 'call-live-1',
          delta: 'hello',
        });
        yield* Effect.sleep('20 millis');
        assert.deepEqual((yield* session.snapshot).threadThinkingStartedAt, {});
      }),
    ),
  );
});

test('rewind preserves surviving promptTag markers, re-anchors via restoreTranscriptMarks when live and projected histories differ, and syncs approved-plan.json (R6/R7/R12)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'isagi-rewind-persist-'));
  const marksPath = join(dir, 'transcript-markers.jsonl');
  const planPath = join(dir, 'approved-plan.json');
  const plan1: ApprovedPlan = {
    title: 'Plan v1',
    markdown: '# v1',
    version: 1,
    nativeSessionId: 'native-p',
    buildMode: 'ask',
    approvedAt: 100,
  };
  const plan2: ApprovedPlan = {
    title: 'Plan v2',
    markdown: '# v2',
    version: 2,
    nativeSessionId: 'native-p',
    buildMode: 'auto-edit',
    approvedAt: 200,
  };
  const p1: LiveSdkEntry = {
    _tag: 'prompt',
    parentToolUseId: null,
    id: 'p-1',
    text: 'Turn 1',
    isMeta: false,
  };
  const thinking1: LiveSdkEntry = {
    _tag: 'thinking',
    parentToolUseId: null,
    summary: 'Thinking...',
  };
  const steer1Projected: LiveSdkEntry = {
    _tag: 'prompt',
    parentToolUseId: null,
    // Leading/trailing whitespace and native prefix differ from typed prompt text (R12).
    text: '  <ctx>ok</ctx>\nSteer during turn 1  ',
    isMeta: false,
  };
  const r1: LiveSdkEntry = { _tag: 'text', parentToolUseId: null, text: 'Reply 1' };
  const p2: LiveSdkEntry = {
    _tag: 'prompt',
    parentToolUseId: null,
    id: 'p-2',
    text: 'Turn 2',
    isMeta: false,
  };
  const r2: LiveSdkEntry = { _tag: 'text', parentToolUseId: null, text: 'Reply 2' };
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const eventQueue = yield* Queue.unbounded<LiveSdkSourceEvent, ToolFault | Cause.Done>();
          const source = stubSource({
            initialSessionId: 'native-p',
            initialHistory: [p1],
            handshake: Effect.succeed({
              capabilities: { ...baseCaps(), rewind: { conversation: true, files: false } },
              settings: baseSettings(),
              context: null,
            }),
            connect: () => Stream.fromQueue(eventQueue),
            rewind: ({ targetPromptId }) =>
              Effect.succeed({
                sessionId: targetPromptId === 'p-1' ? null : 'native-p',
                // Projected history has an extra thinking entry so indexes differ from live history.
                history: targetPromptId === 'p-2' ? [p1, thinking1, steer1Projected, r1] : [],
                spawns: [],
                filesReverted: 0,
              }),
          });
          const session = yield* makeLiveSdkSession({
            executionId: 'sdk-rewind-persist',
            harness: 'claude',
            source,
            approvedPlanPath: planPath,
            transcriptMarksPath: marksPath,
          });
          yield* Effect.sleep('20 millis');

          // Record a pending approval, then a steer promptTag that skips it (with leading/trailing spaces),
          // then Plan v1, then turn 2 + Plan v2.
          yield* Queue.offer(eventQueue, approvalRequest('req-skip'));
          yield* Effect.sleep('10 millis');
          yield* session.send({
            id: 's-1',
            prompt: '  Steer during turn 1  ',
            modifiers: [],
            delivery: 'steer',
            skipActivePrompt: true,
          });
          yield* Queue.offer(eventQueue, { _tag: 'Entry', entry: r1 });
          yield* Queue.offer(eventQueue, { _tag: 'PlanApproved', plan: plan1 });
          yield* Queue.offer(eventQueue, { _tag: 'Entry', entry: p2 });
          yield* Queue.offer(eventQueue, { _tag: 'Entry', entry: r2 });
          yield* Queue.offer(eventQueue, { _tag: 'PlanApproved', plan: plan2 });
          yield* Queue.offer(eventQueue, { _tag: 'Settled' });
          yield* Effect.sleep('25 millis');

          assert.equal(
            (JSON.parse(readFileSync(planPath, 'utf8')) as ApprovedPlan).title,
            'Plan v2',
          );

          // Rewind to p-2: Plan v1 survives in memory & on disk, markers re-anchor to the new
          // projected index (index 3, after steer1Projected at index 2), and the live snapshot
          // immediately restores `delivery: 'steer'` + `skippedPrompt: true` on steer1Projected.
          yield* session.rewind({ targetPromptId: 'p-2', revertFiles: false });
          const afterRewind2 = yield* session.snapshot;
          assert.equal(afterRewind2.approvedPlan?.title, 'Plan v1');
          assert.equal(
            (JSON.parse(readFileSync(planPath, 'utf8')) as ApprovedPlan).title,
            'Plan v1',
          );
          const restoredSteer = afterRewind2.history[2];
          assert.equal(restoredSteer?._tag, 'prompt');
          if (restoredSteer?._tag === 'prompt') {
            assert.equal(restoredSteer.delivery, 'steer');
            assert.equal(restoredSteer.skippedPrompt, true);
          }
          assert.deepEqual(
            afterRewind2.markers.map((m) => [m.kind, m.anchor]),
            [
              ['interactionResolved', 1],
              ['planApproved', 3],
            ],
          );
          const marksAfter2 = readFileSync(marksPath, 'utf8');
          assert.ok(marksAfter2.includes('"kind":"promptTag"'));
          assert.ok(marksAfter2.includes('"delivery":"steer"'));
          assert.ok(marksAfter2.includes('Plan v1'));
          assert.equal(marksAfter2.includes('Plan v2'), false);

          // Rewind to p-1 (turn 1): approved-plan.json is removed from disk.
          yield* session.rewind({ targetPromptId: 'p-1', revertFiles: false });
          const afterRewind1 = yield* session.snapshot;
          assert.equal(afterRewind1.approvedPlan, null);
          assert.equal(existsSync(planPath), false);
        }),
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('live Entry, ToolCallDelta, and BackgroundTasks broadcasts carry runtime-stamped timestamps matching snapshot', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const eventsQueue = yield* Queue.unbounded<LiveSdkSourceEvent, ToolFault | Cause.Done>();
        const recorded: LiveSdkEvent[] = [];

        const source = stubSource({
          initialSessionId: 'stamp-1',
          connect: () => Stream.fromQueue(eventsQueue),
        });

        const session = yield* makeLiveSdkSession({
          executionId: 'sdk-stamps',
          harness: 'claude',
          source,
          onEvent: (event) =>
            Effect.sync(() => {
              recorded.push(event);
            }),
        });

        yield* Queue.offer(eventsQueue, {
          _tag: 'Entry',
          entry: { _tag: 'thinking', parentToolUseId: null, summary: 'planning' },
        });
        yield* Queue.offer(eventsQueue, {
          _tag: 'ToolCallDelta',
          parentToolUseId: null,
          toolUseId: 'tc-1',
          name: 'Bash',
          inputDelta: '{"command":"ls"}',
        });
        yield* Queue.offer(eventsQueue, {
          _tag: 'Entry',
          entry: {
            _tag: 'toolCall',
            parentToolUseId: null,
            toolUseId: 'tc-1',
            name: 'Bash',
            input: '{"command":"ls"}',
            truncated: false,
            startedAt: undefined,
          },
        });
        yield* Queue.offer(eventsQueue, {
          _tag: 'Entry',
          entry: {
            _tag: 'toolResult',
            parentToolUseId: null,
            toolUseId: 'tc-1',
            content: 'ok',
            truncated: false,
            isError: false,
            finishedAt: undefined,
            durationMs: undefined,
          },
        });
        yield* Queue.offer(eventsQueue, {
          _tag: 'Entry',
          entry: { _tag: 'status', parentToolUseId: null, text: 'Compacted' },
        });
        yield* Queue.offer(eventsQueue, {
          _tag: 'Entry',
          entry: {
            _tag: 'checklist',
            parentToolUseId: null,
            steps: [{ state: 'in_progress', title: 'Verify' }],
          },
        });
        yield* Queue.offer(eventsQueue, {
          _tag: 'Entry',
          entry: { _tag: 'text', parentToolUseId: null, text: 'Done' },
        });
        yield* Queue.offer(eventsQueue, {
          _tag: 'BackgroundTasks',
          count: 1,
        });
        yield* Queue.offer(eventsQueue, {
          _tag: 'Entry',
          entry: { _tag: 'turnEnd', parentToolUseId: null, outcome: 'success' },
        });
        yield* Effect.sleep('40 millis');

        const snap = yield* session.snapshot;

        const thinkingEvent = recorded.find(
          (e): e is Extract<LiveSdkEvent, { _tag: 'Entry' }> =>
            e._tag === 'Entry' && e.entry._tag === 'thinking',
        );
        assert.ok(thinkingEvent && thinkingEvent.entry._tag === 'thinking');
        assert.equal(typeof thinkingEvent.entry.startedAt, 'number');

        const deltaEvent = recorded.find(
          (e): e is Extract<LiveSdkEvent, { _tag: 'ToolCallDelta' }> => e._tag === 'ToolCallDelta',
        );
        assert.ok(deltaEvent);
        assert.equal(typeof deltaEvent.startedAt, 'number');

        const toolCallEvent = recorded.find(
          (e): e is Extract<LiveSdkEvent, { _tag: 'Entry' }> =>
            e._tag === 'Entry' && e.entry._tag === 'toolCall',
        );
        assert.ok(toolCallEvent && toolCallEvent.entry._tag === 'toolCall');
        assert.equal(typeof toolCallEvent.entry.startedAt, 'number');

        const toolResultEvent = recorded.find(
          (e): e is Extract<LiveSdkEvent, { _tag: 'Entry' }> =>
            e._tag === 'Entry' && e.entry._tag === 'toolResult',
        );
        assert.ok(toolResultEvent && toolResultEvent.entry._tag === 'toolResult');
        assert.equal(typeof toolResultEvent.entry.finishedAt, 'number');

        const statusEvent = recorded.find(
          (e): e is Extract<LiveSdkEvent, { _tag: 'Entry' }> =>
            e._tag === 'Entry' && e.entry._tag === 'status',
        );
        assert.ok(statusEvent && statusEvent.entry._tag === 'status');
        assert.equal(typeof statusEvent.entry.createdAt, 'number');

        const checklistEvent = recorded.find(
          (e): e is Extract<LiveSdkEvent, { _tag: 'Entry' }> =>
            e._tag === 'Entry' && e.entry._tag === 'checklist',
        );
        assert.ok(checklistEvent && checklistEvent.entry._tag === 'checklist');
        assert.equal(typeof checklistEvent.entry.createdAt, 'number');

        const textEvent = recorded.find(
          (e): e is Extract<LiveSdkEvent, { _tag: 'Entry' }> =>
            e._tag === 'Entry' && e.entry._tag === 'text',
        );
        assert.ok(textEvent && textEvent.entry._tag === 'text');
        assert.equal(typeof textEvent.entry.createdAt, 'number');

        const turnEndEvent = recorded.find(
          (e): e is Extract<LiveSdkEvent, { _tag: 'Entry' }> =>
            e._tag === 'Entry' && e.entry._tag === 'turnEnd',
        );
        assert.ok(turnEndEvent && turnEndEvent.entry._tag === 'turnEnd');
        assert.equal(typeof turnEndEvent.entry.createdAt, 'number');

        const bgEvent = recorded.find(
          (e): e is Extract<LiveSdkEvent, { _tag: 'BackgroundTasks' }> =>
            e._tag === 'BackgroundTasks',
        );
        assert.ok(bgEvent);
        assert.equal(typeof bgEvent.startedAt, 'number');
        assert.equal(snap.backgroundTasksStartedAt, bgEvent.startedAt);
      }),
    ),
  );
});

test('BackgroundTasks startedAt only stays anchored for 0 -> 1 and clears across 1 -> 2 -> 1 -> 0', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const eventsQueue = yield* Queue.unbounded<LiveSdkSourceEvent, ToolFault | Cause.Done>();
        const bgEvents: Array<Extract<LiveSdkEvent, { _tag: 'BackgroundTasks' }>> = [];

        const source = stubSource({
          initialSessionId: 'bg-transitions',
          connect: () => Stream.fromQueue(eventsQueue),
        });

        const session = yield* makeLiveSdkSession({
          executionId: 'sdk-bg-transitions',
          harness: 'claude',
          source,
          onEvent: (event) =>
            Effect.sync(() => {
              if (event._tag === 'BackgroundTasks') bgEvents.push(event);
            }),
        });

        // 0 -> 1 stamps startedAt.
        yield* Queue.offer(eventsQueue, { _tag: 'BackgroundTasks', count: 1 });
        yield* Effect.sleep('20 millis');
        const snap1 = yield* session.snapshot;
        assert.equal(typeof snap1.backgroundTasksStartedAt, 'number');
        const t1 = snap1.backgroundTasksStartedAt!;
        assert.equal(bgEvents.at(-1)?.startedAt, t1);

        // 1 -> 1 preserves t1 and broadcasts t1 even if the source sends another startedAt.
        yield* Queue.offer(eventsQueue, { _tag: 'BackgroundTasks', count: 1, startedAt: t1 + 999 });
        yield* Effect.sleep('20 millis');
        const snap1Again = yield* session.snapshot;
        assert.equal(snap1Again.backgroundTasksStartedAt, t1);
        assert.equal(bgEvents.at(-1)?.startedAt, t1);

        // 1 -> 2 clears startedAt.
        yield* Queue.offer(eventsQueue, { _tag: 'BackgroundTasks', count: 2 });
        yield* Effect.sleep('20 millis');
        const snap2 = yield* session.snapshot;
        assert.equal(snap2.backgroundTasksStartedAt, null);
        assert.equal(bgEvents.at(-1)?.startedAt, undefined);

        // 2 -> 1 keeps startedAt null so task B never inherits finished task A's start time.
        yield* Queue.offer(eventsQueue, { _tag: 'BackgroundTasks', count: 1 });
        yield* Effect.sleep('20 millis');
        const snapBackTo1 = yield* session.snapshot;
        assert.equal(snapBackTo1.backgroundTasksStartedAt, null);
        assert.equal(bgEvents.at(-1)?.startedAt, undefined);

        // 1 -> 0 clears startedAt, and a fresh 0 -> 1 stamps a new time.
        yield* Queue.offer(eventsQueue, { _tag: 'BackgroundTasks', count: 0 });
        yield* Queue.offer(eventsQueue, { _tag: 'BackgroundTasks', count: 1 });
        yield* Effect.sleep('20 millis');
        const snapFresh1 = yield* session.snapshot;
        assert.equal(typeof snapFresh1.backgroundTasksStartedAt, 'number');
        assert.equal(bgEvents.at(-1)?.startedAt, snapFresh1.backgroundTasksStartedAt);
      }),
    ),
  );
});

test('runtime-owned queued prompts stay out of history until Settled, support edit/delete, and pause on interrupt', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const eventsQueue = yield* Queue.unbounded<LiveSdkSourceEvent, ToolFault | Cause.Done>();
        const sentCommands: LiveSdkSourceCommand[] = [];
        const recordedQueueSnapshots: { id: string; prompt: string }[][] = [];

        const source = stubSource({
          connect: (input) =>
            Stream.unwrap(
              Effect.gen(function* () {
                yield* input.pipe(
                  Stream.runForEach((cmd) =>
                    Effect.sync(() => {
                      sentCommands.push(cmd);
                    }),
                  ),
                  Effect.forkScoped,
                );
                return Stream.fromQueue(eventsQueue);
              }),
            ),
        });

        const session = yield* makeLiveSdkSession({
          executionId: 'exec-queue',
          harness: 'claude',
          source,
          onEvent: (event) =>
            Effect.sync(() => {
              if (event._tag === 'QueuedPromptsChanged') {
                recordedQueueSnapshots.push(
                  event.queuedPrompts.map((q) => ({ id: q.id, prompt: q.prompt })),
                );
              }
            }),
        });

        // Start turn 1 so the session is busy.
        yield* session.send({ id: 'p-1', prompt: 'First turn', modifiers: [], delivery: 'send' });
        yield* Effect.sleep('15 millis');
        assert.equal(sentCommands.length, 1);

        // Queue two follow-ups while busy: neither enters history or inbox yet.
        yield* session.send({
          id: 'q-1',
          prompt: 'Second draft',
          modifiers: [],
          delivery: 'queue',
        });
        yield* session.send({ id: 'q-2', prompt: 'Third draft', modifiers: [], delivery: 'queue' });
        yield* Effect.sleep('15 millis');

        const snapQueued = yield* session.snapshot;
        assert.equal(sentCommands.length, 1);
        assert.equal(snapQueued.history.length, 1);
        assert.deepEqual(
          snapQueued.queuedPrompts?.map((q) => [q.id, q.prompt]),
          [
            ['q-1', 'Second draft'],
            ['q-2', 'Third draft'],
          ],
        );

        // Edit q-1 and delete q-2.
        yield* session.updateQueuedPrompt('q-1', 'Second edited');
        yield* session.deleteQueuedPrompt('q-2');
        const snapEdited = yield* session.snapshot;
        assert.deepEqual(
          snapEdited.queuedPrompts?.map((q) => [q.id, q.prompt]),
          [['q-1', 'Second edited']],
        );

        // Updating or deleting an unknown id fails with QueuedPromptNotFound.
        const missing = yield* Effect.flip(session.deleteQueuedPrompt('q-missing'));
        assert.equal(missing._tag, 'QueuedPromptNotFound');

        // Settling turn 1 automatically pops q-1 and dispatches it as a normal 'send' prompt.
        yield* Queue.offer(eventsQueue, { _tag: 'Settled' });
        yield* Effect.sleep('25 millis');

        const snapAfterSettle = yield* session.snapshot;
        assert.equal(snapAfterSettle.queuedPrompts?.length, 0);
        assert.equal(snapAfterSettle.busy, true);
        assert.equal(sentCommands.length, 2);
        const secondCmd = sentCommands[1];
        assert.equal(secondCmd?.id, 'q-1');
        assert.ok(secondCmd && secondCmd.kind !== 'compact');
        assert.equal(secondCmd.prompt, 'Second edited');
        assert.equal(secondCmd.delivery, 'send');
        assert.equal(snapAfterSettle.history.length, 2);

        // Queue q-3, then end turn 2 with 'interrupted': q-3 stays queued instead of auto-firing.
        yield* session.send({
          id: 'q-3',
          prompt: 'Wait on interrupt',
          modifiers: [],
          delivery: 'queue',
        });
        yield* Queue.offer(eventsQueue, {
          _tag: 'Entry',
          entry: { _tag: 'turnEnd', parentToolUseId: null, outcome: 'interrupted' },
        });
        yield* Queue.offer(eventsQueue, { _tag: 'Settled' });
        yield* Effect.sleep('25 millis');

        const snapInterrupted = yield* session.snapshot;
        assert.equal(snapInterrupted.busy, false);
        assert.equal(sentCommands.length, 2);
        assert.deepEqual(
          snapInterrupted.queuedPrompts?.map((q) => q.id),
          ['q-3'],
        );

        // Explicit sendNextQueuedPrompt resumes a paused queue cleanly.
        const dispatched = yield* session.sendNextQueuedPrompt;
        yield* Effect.sleep('20 millis');
        assert.equal(dispatched.id, 'q-3');
        const snapResumed = yield* session.snapshot;
        assert.equal(snapResumed.busy, true);
        assert.equal(snapResumed.queuedPrompts?.length, 0);
        assert.equal(sentCommands.length, 3);
        const thirdCmd = sentCommands[2];
        assert.equal(thirdCmd?.id, 'q-3');
        assert.ok(thirdCmd && thirdCmd.kind !== 'compact');
        assert.equal(thirdCmd.delivery, 'send');
        assert.ok(recordedQueueSnapshots.length >= 5);
      }),
    ),
  );
});

test('readChosenSettings decodes model, effort, and each options entry independently (F2)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'isagi-chosen-f2-'));
  try {
    const path = join(dir, 'gui-settings.json');
    writeFileSync(
      path,
      JSON.stringify({
        schemaVersion: 1,
        model: 'claude-opus',
        effort: 'high',
        options: {
          approvalMode: 'auto',
          bad_key: 'ignored',
          emptyVal: '',
        },
      }),
      'utf8',
    );
    assert.deepEqual(readChosenSettings(path), {
      model: 'claude-opus',
      effort: 'high',
      options: { approvalMode: 'auto' },
    });

    // Legacy file without `options` (and stale `approvalMode`) still preserves model/effort.
    const legacyPath = join(dir, 'legacy.json');
    writeFileSync(
      legacyPath,
      JSON.stringify({
        schemaVersion: 1,
        model: 'claude-sonnet',
        effort: null,
        approvalMode: 'auto',
      }),
      'utf8',
    );
    assert.deepEqual(readChosenSettings(legacyPath), {
      model: 'claude-sonnet',
      effort: null,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('handshake drops unavailable config/chosen options with option_fallback notice, gates onChosenOption by rememberLastUsed, and isolates driver-reported SettingsChanged (F3)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'isagi-option-groups-'));
  const settingsPath = join(dir, 'gui-settings.json');
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const eventQueue = yield* Queue.unbounded<LiveSdkSourceEvent, ToolFault | Cause.Done>();
          const emitted: LiveSdkEvent[] = [];
          const recordedSettings: Array<{ readonly field: string; readonly value: string | null }> =
            [];
          const recordedOptions: Array<{ readonly key: string; readonly id: string }> = [];
          const capturedConnect: SessionSettings[] = [];

          const caps: DriverCapabilities = {
            ...baseCaps(),
            optionGroups: [
              {
                key: 'approvalMode',
                widget: 'picker',
                label: 'Approval Mode',
                applies: 'now',
                rememberLastUsed: true,
                options: [
                  {
                    id: 'ask',
                    label: 'Ask',
                    description: 'Ask',
                    tone: 'safe',
                    applies: 'now',
                    isHarnessDefault: true,
                    available: true,
                    disabledReason: null,
                  },
                ],
              },
              {
                key: 'agent',
                widget: 'picker',
                label: 'Agent',
                applies: 'now',
                rememberLastUsed: false,
                options: [
                  {
                    id: 'build',
                    label: 'Build',
                    description: 'Default agent',
                    tone: 'neutral',
                    applies: 'now',
                    isHarnessDefault: true,
                    available: true,
                    disabledReason: null,
                  },
                  {
                    id: 'plan',
                    label: 'Plan',
                    description: 'Plan agent',
                    tone: 'neutral',
                    applies: 'now',
                    isHarnessDefault: false,
                    available: true,
                    disabledReason: null,
                  },
                ],
              },
            ],
          };

          const source = stubSource({
            handshake: Effect.succeed({
              capabilities: caps,
              settings: {
                ...baseSettings(),
                options: { approvalMode: 'ask', agent: 'build' },
                effectiveOptions: { approvalMode: 'ask', agent: 'build' },
              },
              context: null,
            }),
            connect: (_input, initial) => {
              capturedConnect.push(initial);
              return Stream.fromQueue(eventQueue);
            },
            setOption: (key, id) =>
              Effect.succeed({
                settings: {
                  ...baseSettings(),
                  // Simulate OpenCode pinned-model switch on agent change
                  model: key === 'agent' && id === 'plan' ? 'pinned-model' : 'claude-sonnet',
                  options: { approvalMode: 'ask', [key]: id },
                  effectiveOptions: { approvalMode: 'ask', [key]: id },
                },
              }),
          });

          const session = yield* makeLiveSdkSession({
            executionId: 'sdk-option-fallback',
            harness: 'opencode',
            source,
            configPath: '/tmp/config.yaml',
            chosenSettingsPath: settingsPath,
            initialSettings: {
              options: { approvalMode: 'nonexistent', undeclared: 'foo' },
              optionSources: { approvalMode: 'config', undeclared: 'config' },
            },
            onChosenSetting: (field, value) =>
              Effect.sync(() => {
                recordedSettings.push({ field, value });
              }),
            onChosenOption: (key, id) =>
              Effect.sync(() => {
                recordedOptions.push({ key, id });
              }),
            onEvent: (ev) =>
              Effect.sync(() => {
                emitted.push(ev);
              }),
          });

          for (let i = 0; i < 40; i++) {
            if (
              emitted.filter((e) => e._tag === 'Notice' && e.code === 'option_fallback').length >= 2
            ) {
              break;
            }
            yield* Effect.sleep('10 millis');
          }

          const fallbacks = emitted.filter(
            (e) => e._tag === 'Notice' && e.code === 'option_fallback',
          );
          assert.equal(fallbacks.length, 2);

          const snapAfterHandshake = yield* session.snapshot;
          assert.equal(snapAfterHandshake.settings.options.approvalMode, 'ask');
          assert.equal(snapAfterHandshake.settings.options.undeclared, undefined);

          // Trigger connect and confirm invalid options are never forwarded.
          yield* session.send({
            id: 'p1',
            prompt: 'hi',
            modifiers: [],
            delivery: 'send',
          });
          yield* Effect.sleep('20 millis');
          assert.equal(capturedConnect[0]?.options.approvalMode, 'ask');
          assert.equal(capturedConnect[0]?.options.undeclared, undefined);

          // Picking a rememberLastUsed:false option with a pinned model does NOT record last-used
          // option and does NOT overwrite persisted model in gui-settings.json (F3).
          yield* session.setOption('agent', 'plan');
          assert.deepEqual(recordedOptions, []);
          assert.deepEqual(recordedSettings, []);
          assert.equal(readChosenSettings(settingsPath).model, 'claude-sonnet');
          assert.equal(readChosenSettings(settingsPath).options?.agent, 'plan');

          // Picking a rememberLastUsed:true option DOES record last-used.
          yield* session.setOption('approvalMode', 'ask');
          assert.deepEqual(recordedOptions, [{ key: 'approvalMode', id: 'ask' }]);

          // Driver-reported SettingsChanged must never record last-used or overwrite gui-settings.json.
          yield* Queue.offer(eventQueue, {
            _tag: 'SettingsChanged',
            settings: {
              ...baseSettings(),
              model: 'driver-pushed-model',
              options: { approvalMode: 'ask', agent: 'build' },
              effectiveOptions: { approvalMode: 'ask', agent: 'build' },
            },
          });
          yield* Effect.sleep('20 millis');
          assert.deepEqual(recordedSettings, []);
          assert.equal(readChosenSettings(settingsPath).model, 'claude-sonnet');
        }),
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveHandshakeOptions falls back to group default even when a driver echoes back an unavailable config or chosen option', () => {
  const optionGroups: DriverCapabilities['optionGroups'] = [
    {
      key: 'approvalMode',
      widget: 'picker',
      label: 'Approval Mode',
      applies: 'next-turn',
      rememberLastUsed: true,
      options: [
        {
          id: 'ask',
          label: 'Ask',
          description: 'Ask',
          tone: 'safe',
          applies: 'next-turn',
          isHarnessDefault: false,
          available: true,
          disabledReason: null,
        },
        {
          id: 'auto',
          label: 'Auto',
          description: 'Auto',
          tone: 'caution',
          applies: 'next-turn',
          isHarnessDefault: true,
          available: true,
          disabledReason: null,
        },
        {
          id: 'bypass',
          label: 'Full access',
          description: 'Bypass',
          tone: 'danger',
          applies: 'next-turn',
          isHarnessDefault: false,
          available: false,
          disabledReason: 'Disallowed by organization config requirements.',
        },
      ],
    },
  ];

  for (const source of ['config', 'chosen'] as const) {
    const resolved = resolveHandshakeOptions({
      harness: 'codex',
      optionGroups,
      initialOptions: { approvalMode: 'bypass' },
      optionSources: { approvalMode: source },
      currentSettings: {
        options: { approvalMode: 'bypass' },
        effectiveOptions: { approvalMode: 'bypass' },
        pendingOptions: {},
      },
      // Simulate Codex/Claude/Antigravity echoing fixedApprovalMode='bypass' back in handshake.
      handshakeSettings: {
        options: { approvalMode: 'bypass' },
        effectiveOptions: { approvalMode: 'bypass' },
        pendingOptions: {},
      },
      userTouchedOptions: new Set(),
      liveSourceReported: false,
      connected: false,
    });

    assert.equal(resolved.options.approvalMode, 'auto');
    assert.equal(resolved.effectiveOptions.approvalMode, 'auto');
    assert.equal(resolved.invalidInitialKeys.has('approvalMode'), true);
    assert.equal(resolved.fallbackNotices.length, 1);
    assert.equal(resolved.fallbackNotices[0]?.source, source);
  }
});

test('makeLiveSdkSession overrides an echoed unavailable config option in snapshot, gui-settings.json, and connect', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'isagi-echo-unavailable-'));
  const settingsPath = join(dir, 'gui-settings.json');
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const eventQueue = yield* Queue.unbounded<LiveSdkSourceEvent, ToolFault | Cause.Done>();
          const emitted: LiveSdkEvent[] = [];
          const capturedConnect: SessionSettings[] = [];

          const caps: DriverCapabilities = {
            ...baseCaps(),
            harness: 'codex',
            optionGroups: [
              {
                key: 'approvalMode',
                widget: 'picker',
                label: 'Approval Mode',
                applies: 'next-turn',
                rememberLastUsed: true,
                options: [
                  {
                    id: 'auto',
                    label: 'Auto',
                    description: 'Auto',
                    tone: 'caution',
                    applies: 'next-turn',
                    isHarnessDefault: true,
                    available: true,
                    disabledReason: null,
                  },
                  {
                    id: 'bypass',
                    label: 'Full access',
                    description: 'Bypass',
                    tone: 'danger',
                    applies: 'next-turn',
                    isHarnessDefault: false,
                    available: false,
                    disabledReason: 'Disallowed by organization config requirements.',
                  },
                ],
              },
            ],
          };

          const source = stubSource({
            handshake: Effect.succeed({
              capabilities: caps,
              // Driver echoes back the unavailable 'bypass' from fixedApprovalMode.
              settings: {
                ...baseSettings(),
                options: { approvalMode: 'bypass' },
                effectiveOptions: { approvalMode: 'bypass' },
              },
              context: null,
            }),
            connect: (_input, initial) => {
              capturedConnect.push(initial);
              return Stream.fromQueue(eventQueue);
            },
          });

          const session = yield* makeLiveSdkSession({
            executionId: 'sdk-echo-unavailable',
            harness: 'codex',
            source,
            configPath: '/tmp/config.yaml',
            chosenSettingsPath: settingsPath,
            initialSettings: {
              options: { approvalMode: 'bypass' },
              optionSources: { approvalMode: 'config' },
            },
            onEvent: (ev) =>
              Effect.sync(() => {
                emitted.push(ev);
              }),
          });

          for (let i = 0; i < 40; i++) {
            if (emitted.some((e) => e._tag === 'Notice' && e.code === 'option_fallback')) break;
            yield* Effect.sleep('10 millis');
          }

          const snap = yield* session.snapshot;
          assert.equal(snap.settings.options.approvalMode, 'auto');
          assert.equal(snap.settings.effectiveOptions.approvalMode, 'auto');
          assert.equal(readChosenSettings(settingsPath).options?.approvalMode, 'auto');

          yield* session.send({
            id: 'p1',
            prompt: 'hi',
            modifiers: [],
            delivery: 'send',
          });
          yield* Effect.sleep('20 millis');
          assert.equal(capturedConnect[0]?.options.approvalMode, 'auto');
          assert.equal(capturedConnect[0]?.effectiveOptions.approvalMode, 'auto');
        }),
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('OpenCode held-turn queue waiting, Escape hold-release pausing across unsolicited wake until send-next (F4), and agent pinned-model SettingsChanged not overwriting gui-settings.json (F3)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'isagi-live-opencode-f3-f4-'));
  const settingsPath = join(dir, 'gui-settings.json');
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const eventQueue = yield* Queue.unbounded<LiveSdkSourceEvent, ToolFault | Cause.Done>();
          const receivedCommands: LiveSdkSourceCommand[] = [];
          const openCodeCaps: DriverCapabilities = {
            ...baseCaps(),
            harness: 'opencode',
            protocolLabel: 'OpenCode Server',
            models: [
              {
                id: 'mock/m1',
                displayName: 'Mock 1',
                supportedEfforts: [],
                defaultEffort: null,
                supportsImages: false,
              },
              {
                id: 'mock/m2',
                displayName: 'Mock 2',
                supportedEfforts: [],
                defaultEffort: null,
                supportsImages: false,
              },
            ],
            optionGroups: [
              {
                key: 'agent',
                widget: 'picker',
                label: 'Agent',
                applies: 'now',
                rememberLastUsed: false,
                options: [
                  {
                    id: 'build',
                    label: 'Build',
                    description: 'Default',
                    tone: 'neutral',
                    applies: 'now',
                    isHarnessDefault: true,
                    available: true,
                    disabledReason: null,
                  },
                  {
                    id: 'reviewer',
                    label: 'Reviewer',
                    description: 'Pinned m2',
                    tone: 'neutral',
                    applies: 'now',
                    isHarnessDefault: false,
                    available: true,
                    disabledReason: null,
                  },
                ],
              },
            ],
            plan: { supported: false, applies: 'now' },
          };
          const openCodeSettings: SessionSettings = {
            model: 'mock/m1',
            effort: null,
            options: { agent: 'build' },
            effectiveOptions: { agent: 'build' },
            pendingOptions: {},
            plan: false,
            pendingPlan: null,
          };

          const source = stubSource({
            handshake: Effect.succeed({
              capabilities: openCodeCaps,
              settings: openCodeSettings,
              context: null,
            }),
            connect: (input) =>
              Stream.unwrap(
                Effect.gen(function* () {
                  yield* input.pipe(
                    Stream.runForEach((cmd) =>
                      Effect.sync(() => {
                        receivedCommands.push(cmd);
                      }),
                    ),
                    Effect.forkScoped,
                  );
                  return Stream.fromQueue(eventQueue);
                }),
              ),
            interrupt: Effect.gen(function* () {
              // Simulate OpenCode held-turn Escape releasing hold locally
              yield* Queue.offer(eventQueue, {
                _tag: 'Entry',
                entry: { _tag: 'turnEnd', parentToolUseId: null, outcome: 'interrupted' },
              });
              yield* Queue.offer(eventQueue, { _tag: 'Settled' });
            }),
            setOption: (key, id) =>
              Effect.succeed({
                settings: {
                  ...openCodeSettings,
                  model: id === 'reviewer' ? 'mock/m2' : 'mock/m1',
                  options: { [key]: id },
                  effectiveOptions: { [key]: id },
                },
              }),
          });

          const recordedLastUsedOptions: Array<readonly [string, string]> = [];
          const session = yield* makeLiveSdkSession({
            executionId: 'sdk-opencode-f3-f4',
            harness: 'opencode',
            source,
            chosenSettingsPath: settingsPath,
            onChosenOption: (k, v) =>
              Effect.sync(() => {
                recordedLastUsedOptions.push([k, v]);
              }),
          });

          yield* Effect.sleep('30 millis');
          assert.equal(readChosenSettings(settingsPath).model, 'mock/m1');

          // Turn 1 starts and holds for background work
          yield* session.send({ id: 'p1', prompt: 'run bg', modifiers: [], delivery: 'send' });
          yield* Effect.sleep('20 millis');
          assert.equal(receivedCommands.length, 1);

          // Queue p2 while held turn is busy -> must NOT dispatch yet
          yield* session.send({ id: 'p2', prompt: 'queued', modifiers: [], delivery: 'queue' });
          yield* Effect.sleep('20 millis');
          assert.equal(receivedCommands.length, 1);
          assert.equal((yield* session.snapshot).queuedPrompts?.length, 1);

          // Escape releases held turn with turnEnd('interrupted') + Settled -> queue stays paused
          yield* session.interrupt;
          yield* Effect.sleep('30 millis');
          assert.equal((yield* session.snapshot).busy, false);
          assert.equal(receivedCommands.length, 1);
          assert.equal((yield* session.snapshot).queuedPrompts?.length, 1);

          // Unsolicited wake turn settles with no success turnEnd -> queue STILL stays paused (F4)
          yield* Queue.offer(eventQueue, {
            _tag: 'Entry',
            entry: { _tag: 'text', parentToolUseId: null, text: 'Background job finished.' },
          });
          yield* Queue.offer(eventQueue, { _tag: 'Settled' });
          yield* Effect.sleep('30 millis');
          assert.equal(receivedCommands.length, 1);
          assert.equal((yield* session.snapshot).queuedPrompts?.length, 1);

          // Explicit send-next dispatches p2
          yield* session.sendNextQueuedPrompt;
          yield* Effect.sleep('30 millis');
          assert.equal(receivedCommands.length, 2);
          assert.equal(receivedCommands[1]?.id, 'p2');
          assert.equal((yield* session.snapshot).queuedPrompts?.length, 0);

          // F3: switching to pinned-model agent `reviewer` updates live model to mock/m2
          // WITHOUT overwriting `gui-settings.json` model (`mock/m1`) or recording last-used option
          yield* session.setOption('agent', 'reviewer');
          yield* Effect.sleep('20 millis');
          assert.equal((yield* session.snapshot).settings.model, 'mock/m2');
          assert.equal((yield* session.snapshot).settings.options.agent, 'reviewer');
          assert.equal(readChosenSettings(settingsPath).model, 'mock/m1');
          assert.deepEqual(recordedLastUsedOptions, []);
        }),
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Pi host-queue interplay: held pi-subagents turn withholds release and Escape keeps queue paused across unsolicited wake until send-next', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const eventQueue = yield* Queue.unbounded<LiveSdkSourceEvent, ToolFault | Cause.Done>();
        const receivedCommands: LiveSdkSourceCommand[] = [];
        let turnHeld = false;

        const source = stubSource({
          handshake: Effect.succeed({
            capabilities: {
              ...baseCaps(),
              harness: 'pi',
              protocolLabel: 'Pi RPC',
              optionGroups: [],
              plan: { supported: false, applies: 'now' },
              rewind: { conversation: true, files: false },
              supportsSteer: true,
              supportsInterrupt: true,
            },
            settings: {
              model: 'p/m1',
              effort: null,
              options: {},
              effectiveOptions: {},
              pendingOptions: {},
              plan: false,
              pendingPlan: null,
            },
            context: null,
          }),
          connect: (input) =>
            Stream.unwrap(
              Effect.gen(function* () {
                yield* input.pipe(
                  Stream.runForEach((cmd) =>
                    Effect.sync(() => {
                      receivedCommands.push(cmd);
                      if (cmd.id === 'pi-p1') {
                        turnHeld = true;
                        Queue.offerUnsafe(eventQueue, { _tag: 'Consumed', ids: [cmd.id] });
                        Queue.offerUnsafe(eventQueue, {
                          _tag: 'Entry',
                          entry: {
                            _tag: 'text',
                            parentToolUseId: null,
                            text: 'Spawned async sub-agent.',
                          },
                        });
                      }
                    }),
                  ),
                  Effect.forkScoped,
                );
                return Stream.fromQueue(eventQueue);
              }),
            ),
          interrupt: Effect.sync(() => {
            if (turnHeld) {
              turnHeld = false;
              Queue.offerUnsafe(eventQueue, {
                _tag: 'Entry',
                entry: { _tag: 'turnEnd', parentToolUseId: null, outcome: 'interrupted' },
              });
              Queue.offerUnsafe(eventQueue, { _tag: 'Settled' });
            }
          }),
        });

        const session = yield* makeLiveSdkSession({
          executionId: 'sdk-pi-queue-interplay',
          harness: 'pi',
          source,
        });

        for (let i = 0; i < 40; i++) {
          if ((yield* session.snapshot).settings.model === 'p/m1') break;
          yield* Effect.sleep('10 millis');
        }

        // Send p1 -> held turn (no Settled yet)
        yield* session.send({
          id: 'pi-p1',
          prompt: 'run workflow',
          modifiers: [],
          delivery: 'send',
        });
        yield* Effect.sleep('20 millis');
        assert.equal((yield* session.snapshot).busy, true);

        // Queue p2 while held -> stays queued
        yield* session.send({
          id: 'pi-p2',
          prompt: 'afterwards',
          modifiers: [],
          delivery: 'queue',
        });
        yield* Effect.sleep('20 millis');
        assert.equal(receivedCommands.length, 1);
        assert.equal((yield* session.snapshot).queuedPrompts?.length, 1);

        // Escape releases held turn with turnEnd('interrupted') + Settled -> queue stays paused
        yield* session.interrupt;
        yield* Effect.sleep('30 millis');
        assert.equal((yield* session.snapshot).busy, false);
        assert.equal(receivedCommands.length, 1);
        assert.equal((yield* session.snapshot).queuedPrompts?.length, 1);

        // Unsolicited completion wake settles with no success turnEnd -> queue STILL stays paused
        yield* Queue.offer(eventQueue, {
          _tag: 'Entry',
          entry: { _tag: 'text', parentToolUseId: null, text: 'Async workflow finished.' },
        });
        yield* Queue.offer(eventQueue, { _tag: 'Settled' });
        yield* Effect.sleep('30 millis');
        assert.equal(receivedCommands.length, 1);
        assert.equal((yield* session.snapshot).queuedPrompts?.length, 1);

        // Explicit send-next dispatches pi-p2
        yield* session.sendNextQueuedPrompt;
        yield* Effect.sleep('30 millis');
        assert.equal(receivedCommands.length, 2);
        assert.equal(receivedCommands[1]?.id, 'pi-p2');
        assert.equal((yield* session.snapshot).queuedPrompts?.length, 0);
      }),
    ),
  );
});

test('Fresh immediate send awaits Phase 1 handshake so connect receives last-used settings without overwriting them, and keeps explicit model/effort pinned', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const releaseHandshake = yield* Deferred.make<void>();
        const connectedWith: SessionSettings[] = [];
        const chosenSettingCalls: Array<readonly [string, string | null]> = [];
        const chosenOptionCalls: Array<readonly [string, string]> = [];

        const source = stubSource({
          handshake: Effect.gen(function* () {
            yield* Deferred.await(releaseHandshake);
            return {
              capabilities: {
                ...baseCaps(),
                models: [
                  {
                    id: 'claude-sonnet-4-6',
                    displayName: 'Sonnet',
                    supportedEfforts: ['low', 'medium', 'high'],
                    defaultEffort: 'medium',
                    supportsImages: true,
                  },
                  {
                    id: 'claude-opus-4-6',
                    displayName: 'Opus',
                    supportedEfforts: ['low', 'medium', 'high'],
                    defaultEffort: 'high',
                    supportsImages: true,
                  },
                ],
                optionGroups: [
                  {
                    ...baseCaps().optionGroups[0]!,
                    options: [
                      ...baseCaps().optionGroups[0]!.options,
                      {
                        id: 'bypass',
                        label: 'Bypass',
                        description: 'Bypass permissions',
                        tone: 'danger',
                        applies: 'now',
                        isHarnessDefault: false,
                        available: true,
                        disabledReason: null,
                      },
                    ],
                  },
                ],
              },
              settings: {
                model: 'claude-opus-4-6',
                effort: 'high',
                options: { approvalMode: 'bypass' },
                effectiveOptions: { approvalMode: 'bypass' },
                pendingOptions: {},
                plan: false,
                pendingPlan: null,
              },
              context: null,
            };
          }),
          connect: (_input, initial) => {
            connectedWith.push(initial);
            return Stream.never;
          },
        });

        const session = yield* makeLiveSdkSession({
          executionId: 'sdk-fresh-await-handshake',
          harness: 'claude',
          source,
          initialSettings: {
            model: 'claude-sonnet-4-6',
            effort: 'low',
          },
          onChosenSetting: (field, value) =>
            Effect.sync(() => {
              chosenSettingCalls.push([field, value]);
            }),
          onChosenOption: (key, id) =>
            Effect.sync(() => {
              chosenOptionCalls.push([key, id]);
            }),
        });

        // Start immediate send while handshake is still pending.
        const sendFiber = yield* session
          .send({
            id: 'p-immediate',
            prompt: 'seed prompt',
            modifiers: [],
            delivery: 'send',
          })
          .pipe(Effect.forkChild);

        yield* Effect.sleep('20 millis');
        // connect() must not have started before handshake completes, and snapshot stays unblocked.
        assert.equal(connectedWith.length, 0);
        const midSnap = yield* session.snapshot;
        assert.equal(midSnap.busy, false);

        // Complete handshake -> send unblocks and connects with pinned model/effort + last-used approvalMode.
        yield* Deferred.succeed(releaseHandshake, undefined);
        yield* Fiber.join(sendFiber);

        assert.equal(connectedWith.length, 1);
        assert.equal(connectedWith[0]?.model, 'claude-sonnet-4-6');
        assert.equal(connectedWith[0]?.effort, 'low');
        assert.equal(connectedWith[0]?.options.approvalMode, 'bypass');
        assert.deepEqual(chosenSettingCalls, []);
        assert.deepEqual(chosenOptionCalls, []);
      }),
    ),
  );
});

test('Fresh send degrades cleanly when handshake exceeds handshakeWaitTimeout without aborting handshake, and caller interruption leaves handshake running', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const releaseHandshake = yield* Deferred.make<void>();
        const handshakeCompleted = yield* Deferred.make<void>();
        const connectedWith: SessionSettings[] = [];

        const source = stubSource({
          handshake: Effect.gen(function* () {
            yield* Deferred.await(releaseHandshake);
            yield* Deferred.succeed(handshakeCompleted, undefined);
            return {
              capabilities: {
                ...baseCaps(),
                models: [
                  {
                    id: 'm-late',
                    displayName: 'Late',
                    supportedEfforts: [],
                    defaultEffort: null,
                    supportsImages: false,
                  },
                ],
                optionGroups: [
                  {
                    ...baseCaps().optionGroups[0]!,
                    options: [
                      ...baseCaps().optionGroups[0]!.options,
                      {
                        id: 'bypass',
                        label: 'Bypass',
                        description: 'Bypass permissions',
                        tone: 'danger',
                        applies: 'now',
                        isHarnessDefault: false,
                        available: true,
                        disabledReason: null,
                      },
                    ],
                  },
                ],
              },
              settings: {
                model: 'm-late',
                effort: null,
                options: { approvalMode: 'bypass' },
                effectiveOptions: { approvalMode: 'bypass' },
                pendingOptions: {},
                plan: false,
                pendingPlan: null,
              },
              context: null,
            };
          }),
          connect: (_input, initial) => {
            connectedWith.push(initial);
            return Stream.never;
          },
        });

        const session = yield* makeLiveSdkSession({
          executionId: 'sdk-fresh-timeout-and-interrupt',
          harness: 'claude',
          source,
          handshakeWaitTimeout: '40 millis',
          initialSettings: {
            options: { approvalMode: 'ask' },
            optionSources: { approvalMode: 'config' },
          },
        });

        // 1. Interrupting a waiting send does not cancel the background Phase 1 handshake.
        const cancelledSend = yield* session
          .send({ id: 'p-cancelled', prompt: 'cancel me', modifiers: [], delivery: 'send' })
          .pipe(Effect.forkChild);
        yield* Effect.sleep('10 millis');
        yield* Fiber.interrupt(cancelledSend);
        assert.equal(connectedWith.length, 0);

        // 2. A send that hits handshakeWaitTimeout proceeds with fallback settings without aborting handshake.
        yield* session.send({
          id: 'p-timeout',
          prompt: 'proceed on timeout',
          modifiers: [],
          delivery: 'send',
        });
        assert.equal(connectedWith.length, 1);
        assert.equal(connectedWith[0]?.options.approvalMode, 'ask');

        // 3. Releasing handshake still completes normally (was never interrupted).
        yield* Deferred.succeed(releaseHandshake, undefined);
        const finished = yield* Deferred.await(handshakeCompleted).pipe(
          Effect.as(true),
          Effect.timeoutOrElse({ duration: '500 millis', orElse: () => Effect.succeed(false) }),
        );
        assert.equal(finished, true);
      }),
    ),
  );
});

test('Timed-out fresh connect gate wakes all waiting sends together so prompts stay in arrival order (A, B, C)', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const releaseHandshake = yield* Deferred.make<void>();
        const deliveredIds: string[] = [];
        const allDelivered = yield* Deferred.make<void>();

        const source = stubSource({
          handshake: Effect.gen(function* () {
            yield* Deferred.await(releaseHandshake);
            return {
              capabilities: baseCaps(),
              settings: {
                model: 'claude-sonnet',
                effort: 'medium',
                options: { approvalMode: 'ask' },
                effectiveOptions: { approvalMode: 'ask' },
                pendingOptions: {},
                plan: false,
                pendingPlan: null,
              },
              context: null,
            };
          }),
          connect: (input) =>
            Stream.unwrap(
              Effect.gen(function* () {
                yield* input.pipe(
                  Stream.runForEach((cmd) =>
                    Effect.sync(() => {
                      deliveredIds.push(cmd.id);
                      if (deliveredIds.length === 3) {
                        Deferred.doneUnsafe(allDelivered, Exit.void);
                      }
                    }),
                  ),
                  Effect.forkScoped,
                );
                return Stream.never;
              }),
            ),
        });

        const session = yield* makeLiveSdkSession({
          executionId: 'sdk-fresh-gate-order',
          harness: 'claude',
          source,
          handshakeWaitTimeout: '50 millis',
        });

        // A arrives at t0, B arrives at t0+25ms while handshake is stalled.
        const sendA = yield* session
          .send({ id: 'p-A', prompt: 'first', modifiers: [], delivery: 'send' })
          .pipe(Effect.forkChild);
        yield* Effect.sleep('25 millis');
        const sendB = yield* session
          .send({ id: 'p-B', prompt: 'second', modifiers: [], delivery: 'send' })
          .pipe(Effect.forkChild);

        // Wait for A to time out at t0+50ms and connect; B must wake with A rather than sleeping until t0+75ms.
        yield* Fiber.join(sendA);
        // C arrives immediately after A connects (well before B's independent timeout would have fired).
        yield* session.send({ id: 'p-C', prompt: 'third', modifiers: [], delivery: 'send' });
        yield* Fiber.join(sendB);

        const done = yield* Deferred.await(allDelivered).pipe(
          Effect.as(true),
          Effect.timeoutOrElse({ duration: '500 millis', orElse: () => Effect.succeed(false) }),
        );
        assert.equal(done, true);
        assert.deepEqual(deliveredIds, ['p-A', 'p-B', 'p-C']);
      }),
    ),
  );
});

test('compacts via command stream, queues in runtime when busy, and refuses invalid compact requests', () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const eventQueue = yield* Queue.unbounded<LiveSdkSourceEvent, Cause.Done>();
        const compactCalls: Array<{ readonly id: string; readonly instructions?: string }> = [];

        const source = stubSource({
          handshake: Effect.succeed({
            capabilities: {
              ...baseCaps(),
              compact: { supported: true, supportsInstructions: false },
              supportsSteer: true,
            },
            settings: {
              model: 'm1',
              effort: null,
              options: {},
              effectiveOptions: {},
              pendingOptions: {},
              plan: false,
              pendingPlan: null,
            },
            context: null,
          }),
          connect: (input) =>
            Stream.unwrap(
              Effect.gen(function* () {
                yield* input.pipe(
                  Stream.runForEach((cmd) =>
                    Effect.sync(() => {
                      if (cmd.kind === 'compact') {
                        compactCalls.push({
                          id: cmd.id,
                          ...(cmd.instructions !== undefined
                            ? { instructions: cmd.instructions }
                            : {}),
                        });
                        return;
                      }
                      Queue.offerUnsafe(eventQueue, { _tag: 'Consumed', ids: [cmd.id] });
                    }),
                  ),
                  Effect.forkScoped,
                );
                return Stream.fromQueue(eventQueue);
              }),
            ),
        });

        const session = yield* makeLiveSdkSession({
          executionId: 'sdk-compact-queue',
          harness: 'codex',
          source,
        });

        for (let i = 0; i < 40; i++) {
          if ((yield* session.snapshot).capabilities.compact?.supported) break;
          yield* Effect.sleep('10 millis');
        }

        // Refuses on an empty session.
        const emptyRes = yield* session.compact().pipe(Effect.result);
        assert.equal(emptyRes._tag, 'Failure');
        assert.equal(emptyRes.failure._tag, 'CompactRefused');
        if (emptyRes.failure._tag === 'CompactRefused') {
          assert.equal(emptyRes.failure.reason, 'empty_session');
        }

        // Refuses instructions when harness does not support them.
        const instrRes = yield* session
          .compact({ instructions: 'keep auth details' })
          .pipe(Effect.result);
        assert.equal(instrRes._tag, 'Failure');
        assert.equal(instrRes.failure._tag, 'CompactRefused');
        if (instrRes.failure._tag === 'CompactRefused') {
          assert.equal(instrRes.failure.reason, 'instructions_unsupported');
        }

        // Start a turn -> busy.
        yield* session.send({ id: 'turn-1', prompt: 'hello', modifiers: [], delivery: 'send' });
        assert.equal((yield* session.snapshot).busy, true);

        // Compact while busy -> queued in runtime!
        const queuedReceipt = yield* session.compact({ id: 'cmp-1' });
        assert.equal(queuedReceipt.queued, true);
        assert.equal(compactCalls.length, 0);
        assert.equal((yield* session.snapshot).queuedPrompts?.length, 1);
        assert.equal((yield* session.snapshot).queuedPrompts?.[0]?.kind, 'compact');

        // Settling the turn drains the queued compact automatically via the command stream.
        Queue.offerUnsafe(eventQueue, { _tag: 'Settled' });
        for (let i = 0; i < 40; i++) {
          if (compactCalls.length > 0) break;
          yield* Effect.sleep('10 millis');
        }
        assert.equal(compactCalls.length, 1);
        assert.equal(compactCalls[0]?.id, 'cmp-1');
        assert.equal((yield* session.snapshot).compactingStartedAt !== null, true);

        // Sending a steer prompt while compacting queues instead of steering.
        yield* session.send({
          id: 'after-compact',
          prompt: 'continue',
          modifiers: [],
          delivery: 'steer',
        });
        assert.equal((yield* session.snapshot).queuedPrompts?.length, 1);

        // Settling compaction clears compactingStartedAt and drains the queued prompt.
        Queue.offerUnsafe(eventQueue, { _tag: 'CompactionState', compacting: false });
        Queue.offerUnsafe(eventQueue, { _tag: 'Settled' });
        for (let i = 0; i < 40; i++) {
          if ((yield* session.snapshot).compactingStartedAt === null) break;
          yield* Effect.sleep('10 millis');
        }
        assert.equal((yield* session.snapshot).compactingStartedAt, null);
      }),
    ),
  ));

test('concurrent InteractionRequested events queue oldest-first instead of overwriting activeInteraction', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const eventQueue = yield* Queue.unbounded<LiveSdkSourceEvent, ToolFault | Cause.Done>();
        const responded: string[] = [];

        const source = stubSource({
          initialSessionId: 'native-queue-1',
          connect: () => Stream.fromQueue(eventQueue),
          respondToPrompt: (requestId) =>
            Effect.sync(() => {
              responded.push(requestId);
              Queue.offerUnsafe(eventQueue, {
                _tag: 'InteractionResolved',
                requestId,
                kind: 'approval',
                outcome: 'approved',
              });
            }),
        });

        const session = yield* makeLiveSdkSession({
          executionId: 'sdk-queue-1',
          harness: 'antigravity',
          source,
        });

        const makeApproval = (requestId: string, title: string) => ({
          kind: 'approval' as const,
          requestId,
          toolName: 'run_command',
          title,
          command: `echo ${requestId}`,
          cwd: '/tmp',
          detail: null,
          options: [
            {
              id: 'allow',
              label: 'Allow once',
              kind: 'allow_once' as const,
              shortcutDigit: 1 as const,
            },
            { id: 'deny', label: 'Deny', kind: 'deny' as const, shortcutDigit: 2 as const },
          ],
          requestedAt: 1000,
        });

        Queue.offerUnsafe(eventQueue, {
          _tag: 'InteractionRequested',
          interaction: makeApproval('req-1', 'First approval'),
        });
        Queue.offerUnsafe(eventQueue, {
          _tag: 'InteractionRequested',
          interaction: makeApproval('req-2', 'Second approval'),
        });

        for (let i = 0; i < 40; i++) {
          if ((yield* session.snapshot).activeInteraction !== null) break;
          yield* Effect.sleep('10 millis');
        }
        // Allow both queued events to be processed
        yield* Effect.sleep('50 millis');

        const snap1 = yield* session.snapshot;
        assert.equal(
          snap1.activeInteraction?.requestId,
          'req-1',
          'oldest request should remain activeInteraction instead of being overwritten',
        );

        yield* session.respondToPrompt('req-1', { kind: 'approval', optionId: 'allow' });
        for (let i = 0; i < 40; i++) {
          if ((yield* session.snapshot).activeInteraction?.requestId === 'req-2') break;
          yield* Effect.sleep('10 millis');
        }
        assert.equal((yield* session.snapshot).activeInteraction?.requestId, 'req-2');

        yield* session.respondToPrompt('req-2', { kind: 'approval', optionId: 'allow' });
        for (let i = 0; i < 40; i++) {
          if ((yield* session.snapshot).activeInteraction === null) break;
          yield* Effect.sleep('10 millis');
        }
        assert.deepEqual(responded, ['req-1', 'req-2']);
      }),
    ),
  );
});

test('interaction queue emits waitingInteractions, InteractionQueueChanged, handles queued silent drop, skip promotion, secret registration, swarm working rewind guard, and non-busy swarm member entries', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const eventQueue = yield* Queue.unbounded<LiveSdkSourceEvent, ToolFault | Cause.Done>();
        const broadcast: LiveSdkEvent[] = [];
        let stopSwarmCalls = 0;

        const source = stubSource({
          initialSessionId: 'native-swarm-1',
          connect: () => Stream.fromQueue(eventQueue),
          stopSwarm: Effect.sync(() => {
            stopSwarmCalls += 1;
          }),
          handshake: Effect.succeed({
            capabilities: {
              ...baseCaps(),
              rewind: { conversation: true, files: false },
            },
            settings: baseSettings(),
            context: null,
          }),
          previewRewind: () =>
            Effect.succeed({
              canRewind: true,
              filesStatus: 'unsupported',
              files: null,
            }),
          rewind: () =>
            Effect.succeed({
              sessionId: 'native-fork-1',
              history: [],
              spawns: [],
              swarm: null,
              filesReverted: 0,
            }),
        });

        const session = yield* makeLiveSdkSession({
          executionId: 'sdk-swarm-queue-1',
          harness: 'antigravity',
          source,
          onEvent: (ev) => Effect.sync(() => void broadcast.push(ev)),
        });

        // Wait for handshake so rewind capability is loaded
        for (let i = 0; i < 40; i++) {
          if ((yield* session.snapshot).capabilities.rewind?.conversation) break;
          yield* Effect.sleep('10 millis');
        }

        // 1. Queue 3 interactions (including a secret question at position 2)
        const approval = (requestId: string) => ({
          kind: 'approval' as const,
          requestId,
          toolName: 'run_command',
          title: requestId,
          command: null,
          cwd: null,
          detail: null,
          options: [
            { id: 'allow', label: 'Allow', kind: 'allow_once' as const, shortcutDigit: 1 as const },
          ],
          requestedAt: 1000,
          agentName: 'worker-1',
        });
        const secretQ = {
          kind: 'question' as const,
          requestId: 'q-secret',
          toolUseId: 'tool-secret',
          title: 'Token?',
          questions: [
            {
              id: 'tok',
              tabLabel: 'Q1',
              question: 'API token',
              multiSelect: false,
              allowCustomAnswer: true,
              isSecret: true,
              options: [],
            },
          ],
          requestedAt: 1001,
        };

        Queue.offerUnsafe(eventQueue, {
          _tag: 'InteractionRequested',
          interaction: approval('r1'),
        });
        Queue.offerUnsafe(eventQueue, { _tag: 'InteractionRequested', interaction: secretQ });
        Queue.offerUnsafe(eventQueue, {
          _tag: 'InteractionRequested',
          interaction: approval('r3'),
        });

        for (let i = 0; i < 40; i++) {
          if ((yield* session.snapshot).waitingInteractions === 2) break;
          yield* Effect.sleep('10 millis');
        }
        assert.equal((yield* session.snapshot).activeInteraction?.requestId, 'r1');
        assert.equal((yield* session.snapshot).waitingInteractions, 2);
        // Only r1 was broadcast as InteractionRequested
        assert.deepEqual(
          broadcast
            .filter((e) => e._tag === 'InteractionRequested')
            .map((e) => e.interaction.requestId),
          ['r1'],
        );

        // 2. Resolving a queued item (r3) drops it silently with only InteractionQueueChanged
        const beforeSilent = broadcast.length;
        Queue.offerUnsafe(eventQueue, {
          _tag: 'InteractionResolved',
          requestId: 'r3',
          kind: 'approval',
          outcome: 'aborted',
        });
        for (let i = 0; i < 40; i++) {
          if ((yield* session.snapshot).waitingInteractions === 1) break;
          yield* Effect.sleep('10 millis');
        }
        const silentSlice = broadcast.slice(beforeSilent);
        assert.deepEqual(
          silentSlice.map((e) => e._tag),
          ['InteractionQueueChanged'],
        );

        // 3. Resolving head (r1) emits InteractionResolved(r1) -> InteractionRequested(q-secret) -> InteractionQueueChanged(0)
        const beforePromote = broadcast.length;
        Queue.offerUnsafe(eventQueue, {
          _tag: 'InteractionResolved',
          requestId: 'r1',
          kind: 'approval',
          outcome: 'approved',
        });
        for (let i = 0; i < 40; i++) {
          if ((yield* session.snapshot).activeInteraction?.requestId === 'q-secret') break;
          yield* Effect.sleep('10 millis');
        }
        const promoteSlice = broadcast.slice(beforePromote);
        assert.deepEqual(
          promoteSlice.map((e) => e._tag),
          ['InteractionResolved', 'InteractionRequested', 'InteractionQueueChanged'],
        );

        // 4. Secret question answer summary is redacted because secret was registered when queued
        Queue.offerUnsafe(eventQueue, {
          _tag: 'InteractionResolved',
          requestId: 'q-secret',
          kind: 'question',
          outcome: 'answered',
          summary: 'super-secret-value',
        });
        for (let i = 0; i < 40; i++) {
          if ((yield* session.snapshot).activeInteraction === null) break;
          yield* Effect.sleep('10 millis');
        }
        const resolvedSecret = broadcast.find(
          (e) => e._tag === 'InteractionResolved' && e.requestId === 'q-secret',
        );
        assert.ok(resolvedSecret && resolvedSecret._tag === 'InteractionResolved');
        assert.equal(resolvedSecret.summary, '••••••••');

        // 5. SwarmUpdated + SwarmMessages + worker Entry does NOT flip busy=true + rewind guard
        const memberConv = '00000000-0000-4000-8000-000000000002';
        Queue.offerUnsafe(eventQueue, {
          _tag: 'SwarmUpdated',
          swarm: {
            title: 'Audit',
            anchorToolUseId: 'call-swarm',
            status: 'live',
            working: true,
            span: { state: 'running', startedAt: 1000 },
            members: [
              {
                name: 'worker-1',
                conversationId: memberConv,
                role: 'agent',
                job: null,
                model: null,
                state: 'working',
                startedAt: 1000,
                briefSeq: null,
                workingSince: null,
              },
            ],
          },
        });
        Queue.offerUnsafe(eventQueue, {
          _tag: 'SwarmMessages',
          messages: [{ seq: 1, author: 'coordinator', text: 'Go', at: 1000 }],
        });
        Queue.offerUnsafe(eventQueue, {
          _tag: 'SwarmMessages',
          messages: [
            { seq: 1, author: 'coordinator', text: 'Go', at: 1000 },
            { seq: 2, author: 'worker-1', text: 'On it', at: 1005 },
          ],
        });
        Queue.offerUnsafe(eventQueue, {
          _tag: 'Entry',
          entry: { _tag: 'text', parentToolUseId: memberConv, text: 'Worker log' },
        });
        for (let i = 0; i < 40; i++) {
          if ((yield* session.snapshot).swarm?.messages.length === 2) break;
          yield* Effect.sleep('10 millis');
        }
        const snapWorking = yield* session.snapshot;
        assert.equal(snapWorking.busy, false, 'swarm member entry must not set chat busy');
        assert.equal(snapWorking.swarm?.working, true);
        assert.deepEqual(
          snapWorking.swarm?.messages.map((m) => m.seq),
          [1, 2],
        );

        // Rewind refused while swarm.working === true
        const rewindBusy = yield* session.previewRewind('p-1').pipe(Effect.result);
        assert.equal(rewindBusy._tag, 'Failure');
        assert.equal(rewindBusy.failure._tag, 'RewindRefused');
        if (rewindBusy.failure._tag === 'RewindRefused') {
          assert.equal(rewindBusy.failure.reason, 'busy');
        }

        // Stop swarm delegates to source
        yield* session.stopSwarm;
        assert.equal(stopSwarmCalls, 1);

        // Once swarm goes idle, rewind succeeds and resets swarm to null
        Queue.offerUnsafe(eventQueue, {
          _tag: 'SwarmUpdated',
          swarm: {
            ...snapWorking.swarm!,
            status: 'idle',
            working: false,
            members: snapWorking.swarm!.members.map((m) => ({ ...m, state: 'waiting' as const })),
          },
        });
        for (let i = 0; i < 40; i++) {
          if ((yield* session.snapshot).swarm?.working === false) break;
          yield* Effect.sleep('10 millis');
        }
        yield* session.rewind({ targetPromptId: 'p-1', revertFiles: false });
        const afterRewind = yield* session.snapshot;
        assert.equal(afterRewind.swarm, undefined);
        assert.equal(afterRewind.waitingInteractions, undefined);
      }),
    ),
  );
});

test('rewind waits for the source to finish connecting, and is refused as busy if it never does', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const ready = yield* Deferred.make<void>();
        let rewinds = 0;
        const open = (executionId: string, handshakeWaitTimeout: Duration.Input) =>
          makeLiveSdkSession({
            executionId,
            harness: 'antigravity',
            handshakeWaitTimeout,
            source: stubSource({
              initialSessionId: 'native-1',
              handshake: Effect.succeed({
                capabilities: { ...baseCaps(), rewind: { conversation: true, files: false } },
                settings: baseSettings(),
                context: null,
              }),
              connect: () => Stream.never,
              ready: Deferred.await(ready),
              rewind: () =>
                Effect.sync(() => {
                  rewinds += 1;
                  return { sessionId: 'native-2', history: [], spawns: [], filesReverted: 0 };
                }),
            }),
          });
        const target = { targetPromptId: 'p-1', revertFiles: false };

        const stuck = yield* open('sdk-rewind-stuck', '20 millis');
        const refused = yield* stuck.rewind(target).pipe(Effect.flip);
        assert.equal(refused._tag === 'RewindRefused' && refused.reason, 'busy');

        const session = yield* open('sdk-rewind-waits', '5 seconds');
        const pending = yield* session.rewind(target).pipe(Effect.forkScoped);
        yield* Effect.sleep('30 millis');
        assert.equal(rewinds, 0);
        // Waiting must not hold the session lock, which the connecting stream needs.
        assert.equal((yield* session.snapshot).sessionId, 'native-1');
        yield* Deferred.succeed(ready, undefined);
        yield* Fiber.join(pending);
        assert.equal(rewinds, 1);
        assert.equal((yield* session.snapshot).sessionId, 'native-2');
      }),
    ),
  );
});

test('plan feedback keeps skills only when it opened a turn, and is a steer when it joined one', async () => {
  for (const outcome of ['opened_turn', 'joined_turn'] as const) {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const events = yield* Queue.unbounded<LiveSdkEvent, ToolFault | Cause.Done>();
          const session = yield* makeLiveSdkSession({
            executionId: `sdk-plan-${outcome}`,
            harness: 'claude',
            source: stubSource({
              initialSessionId: 'native-plan',
              connect: () => Stream.fromQueue(events),
              revisePlan: () => Effect.succeed(outcome),
            }),
          });
          yield* Queue.offer(events, {
            _tag: 'InteractionRequested',
            interaction: {
              kind: 'plan',
              requestId: 'plan-1',
              plan: { title: 'Plan', markdown: '# Plan', version: 1 },
              buildModes: ['ask'],
              requestedAt: 1,
            },
          });
          yield* Effect.sleep('20 millis');
          yield* session.send({
            id: 'feedback',
            prompt: 'Add rollback',
            modifiers: [{ name: 'deploy' }],
            delivery: 'send',
          });
          const entry = (yield* session.snapshot).history.at(-1);
          assert.ok(entry?._tag === 'prompt');
          const opened = outcome === 'opened_turn';
          assert.equal(entry.delivery, opened ? 'send' : 'steer');
          assert.equal(entry.modifiers?.length, opened ? 1 : undefined);
        }),
      ),
    );
  }
});
