import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { Effect, Fiber, Queue, Stream } from 'effect';

import type { LiveSdkSourceCommand, LiveSdkSourceEvent } from '../../drivers/sdk/index.js';
import { mapCodexAsyncQuestion, mapCodexBlockingQuestion } from './connect.js';
import { fakeServer, main, status, turnCompleted, turnStarted } from './frames-testing.js';
import { codexSubagentSpawnKey } from './transcript.js';
import { codexWorkerSource, composeCodexMessage } from './worker.js';

describe('composeCodexMessage', () => {
  it('leaves the prompt unchanged without modifiers', () => {
    assert.equal(composeCodexMessage('Plan it.', []), 'Plan it.');
  });

  it('puts one or multiple modifiers ahead of the prompt', () => {
    assert.equal(composeCodexMessage('Plan it.', [{ name: 'review_2' }]), '$review_2 Plan it.');
    assert.equal(
      composeCodexMessage('Plan it.', [{ name: 'brainstorm' }, { name: 'review' }]),
      '$brainstorm $review\nPlan it.',
    );
  });

  it('writes bare modifiers for an empty prompt, and no space before a new line', () => {
    assert.equal(composeCodexMessage('', [{ name: 'shaping-issues' }]), '$shaping-issues');
    assert.equal(
      composeCodexMessage('\n- Do it.', [{ name: 'shaping-issues' }]),
      '$shaping-issues\n- Do it.',
    );
  });

  it('throws for an invalid name', () => {
    for (const name of ['', 'Brainstorm', '-x', 'two words', '$dollar']) {
      assert.throws(() => composeCodexMessage('Plan it.', [{ name }]), name);
    }
  });
});

describe('Codex interactive Phase 1/2, async questions, blocking questions, Plan hand-off, and subagent keys', () => {
  it('synthesizes deterministic (threadId, turnId, ordinal) subagent keys', () => {
    assert.equal(codexSubagentSpawnKey('t-1', 'turn-2', 0), 'codex:t-1:turn-2:0');
    assert.equal(codexSubagentSpawnKey('t-1', 'turn-2', 1), 'codex:t-1:turn-2:1');
  });

  it('maps blocking item/tool/requestUserInput with isSecret and 0-option free-text generically', () => {
    const q = mapCodexBlockingQuestion('rpc-9', {
      itemId: 'item_q_1',
      questions: [
        {
          id: 'token',
          header: 'Secret',
          question: 'Paste token',
          options: [],
          isOther: true,
          isSecret: true,
        },
      ],
    });
    assert.equal(q.toolUseId, 'item_q_1');
    assert.equal(q.questions[0]?.isSecret, true);
    assert.deepEqual(q.questions[0]?.options, []);
    assert.equal(q.questions[0]?.allowCustomAnswer, true);
  });

  it('moves a "(Recommended)" label marker into the recommended flag for blocking and async questions', () => {
    const blocking = mapCodexBlockingQuestion('0', {
      itemId: 'item_q_1',
      questions: [
        {
          id: 'lang',
          header: 'Language',
          question: 'Which language?',
          options: [{ label: 'Python (Recommended)', description: null }, { label: 'Go' }],
        },
      ],
    });
    assert.deepEqual(
      blocking.questions[0]?.options.map(({ id, label, recommended }) => ({
        id,
        label,
        recommended,
      })),
      [
        { id: 'Python (Recommended)', label: 'Python', recommended: true },
        { id: 'Go', label: 'Go', recommended: false },
      ],
    );
    const asyncQ = mapCodexAsyncQuestion({
      type: 'agentMessage',
      id: 'msg-async-2',
      text: 'Which greeting?',
      delivery: 'async',
      questions: [{ title: 'Greeting', options: ['(Recommended) Hello', 'Howdy'] }],
    });
    assert.deepEqual(
      asyncQ?.questions[0]?.options.map(({ id, label, recommended }) => ({
        id,
        label,
        recommended,
      })),
      [
        { id: '(Recommended) Hello', label: 'Hello', recommended: true },
        { id: 'Howdy', label: 'Howdy', recommended: false },
      ],
    );
  });

  it('maps Codex 0.177.3 async agentMessage questions with nullable options to free-text', () => {
    const asyncQ = mapCodexAsyncQuestion({
      type: 'agentMessage',
      id: 'msg-async-1',
      text: 'Which DB?',
      delivery: 'async',
      questions: [
        { title: 'Choose database', options: ['SQLite', 'Postgres'] },
        { title: 'Custom note', options: null },
      ],
    });
    assert.ok(asyncQ !== null);
    assert.equal(asyncQ.requestId, 'async:msg-async-1');
    assert.equal(asyncQ.questions.length, 2);
    assert.equal(asyncQ.questions[0]?.options.length, 2);
    assert.deepEqual(asyncQ.questions[1]?.options, []);
    assert.equal(asyncQ.questions[1]?.allowCustomAnswer, true);
  });

  it('runs Phase 1 handshake with zero thread/start, resolves 0.177.3 async question on send, and handles Plan hand-off', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const server = yield* fakeServer(({ method }) => {
            switch (method) {
              case 'initialize':
                return { result: {} };
              case 'model/list':
                return {
                  result: {
                    data: [
                      {
                        id: 'gpt-6-codex',
                        displayName: 'GPT-6 Codex',
                        isDefault: true,
                        supportedReasoningEfforts: ['low', 'medium', 'high'],
                        defaultReasoningEffort: 'medium',
                      },
                    ],
                  },
                };
              case 'collaborationMode/list':
                return { result: { data: [{ mode: 'default' }, { mode: 'plan' }] } };
              case 'skills/list':
                return { result: { data: [] } };
              case 'configRequirements/read':
                return { result: {} };
              case 'config/read':
                return { result: {} };
              case 'thread/start':
                return {
                  result: {
                    thread: { id: main },
                    approvalPolicy: 'on-request',
                    sandboxPolicy: { type: 'workspaceWrite' },
                  },
                };
              case 'turn/start':
                return { result: { turn: { id: 'turn-1' } } };
              default:
                return undefined;
            }
          });

          const source = yield* codexWorkerSource({
            cwd: '/repo',
            openTransport: server.open,
            readNativeLastUsed: () => ({}),
          });

          // Phase 1 handshake: zero thread/start
          const hs = yield* source.handshake;
          assert.equal(hs.capabilities.plan.supported, true);
          assert.equal(hs.settings.model, 'gpt-6-codex');
          assert.equal(server.requests('thread/start').length, 0);

          // Phase 2 connect + Plan mode
          const inbox = yield* Queue.unbounded<LiveSdkSourceCommand>();
          const events: LiveSdkSourceEvent[] = [];
          const fiber = yield* source
            .connect(Stream.fromQueue(inbox), {
              ...hs.settings,
              plan: true,
            })
            .pipe(
              Stream.runForEach((ev) =>
                Effect.sync(() => {
                  events.push(ev);
                }),
              ),
              Effect.forkScoped,
            );
          yield* Effect.sleep('25 millis');

          // thread/start must NOT force approvalPolicy when approvalMode is null
          const startParams = server.requests('thread/start')[0]?.['params'] as Record<
            string,
            unknown
          >;
          assert.equal(startParams['approvalsReviewer'], 'user');
          assert.equal('approvalPolicy' in startParams, false);

          // Async question arrives, then normal composer send resolves it before dispatching
          yield* server.notify(turnStarted());
          yield* server.notify({
            method: 'item/completed',
            params: {
              threadId: main,
              item: {
                type: 'agentMessage',
                id: 'async-1',
                text: 'Pick target?',
                delivery: 'async',
                questions: [{ title: 'Target', options: ['Web', 'CLI'] }],
              },
            },
          });
          yield* Effect.sleep('20 millis');
          assert.ok(
            events.some(
              (e) =>
                e._tag === 'InteractionRequested' && e.interaction.requestId === 'async:async-1',
            ),
          );

          yield* Queue.offer(inbox, {
            id: 'msg-answer',
            prompt: 'Web',
            modifiers: [],
            attachments: [],
            delivery: 'send',
          });
          yield* Effect.sleep('20 millis');
          assert.ok(
            events.some(
              (e) =>
                e._tag === 'InteractionResolved' &&
                e.requestId === 'async:async-1' &&
                e.outcome === 'answered',
            ),
          );

          // Capture 1 Plan item completes -> raises PendingInteraction('plan') -> build approves & starts build turn
          yield* server.notify({
            method: 'item/completed',
            params: {
              threadId: main,
              item: { type: 'plan', id: 'plan-1', text: '# Rollout Plan\n1. Ship it.' },
            },
          });
          yield* server.notify(status('idle'));
          yield* server.notify(turnCompleted());
          yield* Effect.sleep('25 millis');

          const planReq = events.find(
            (e): e is Extract<LiveSdkSourceEvent, { _tag: 'InteractionRequested' }> =>
              e._tag === 'InteractionRequested' && e.interaction.kind === 'plan',
          );
          assert.ok(planReq !== undefined);
          assert.equal(
            planReq.interaction.kind === 'plan' && planReq.interaction.plan.title,
            'Rollout Plan',
          );

          // Feedback opens a turn under the caller's own prompt ID; a second plan is then built.
          const revised = yield* source.revisePlan(planReq.interaction.requestId, {
            id: 'plan-feedback',
            prompt: 'Add a rollback step',
            modifiers: [],
            attachments: [],
            delivery: 'send',
          });
          assert.equal(revised, 'opened_turn');
          yield* server.notify(turnStarted());
          yield* server.notify({
            method: 'item/completed',
            params: { threadId: main, item: { type: 'plan', id: 'plan-2', text: '# Plan two' } },
          });
          yield* server.notify(status('idle'));
          yield* server.notify(turnCompleted());
          yield* Effect.sleep('25 millis');
          assert.equal((yield* source.previewRewind!('plan-feedback')).canRewind, true);
          const secondPlan = events
            .filter((e) => e._tag === 'InteractionRequested' && e.interaction.kind === 'plan')
            .at(-1);
          assert.ok(secondPlan?._tag === 'InteractionRequested' && secondPlan !== planReq);

          yield* source.respondToPrompt(secondPlan.interaction.requestId, {
            kind: 'plan',
            decision: 'build',
            buildMode: 'auto',
          });
          yield* Effect.sleep('20 millis');
          assert.ok(events.some((e) => e._tag === 'PlanApproved' && e.plan.buildMode === 'auto'));
          assert.ok(server.requests('turn/start').length >= 2);

          yield* Fiber.interrupt(fiber);
        }),
      ),
    );
  });

  it('sends sandbox (not sandboxPolicy) on thread/start, replies with { permissions, scope } to item/permissions/requestApproval, survives refused turns, and handles steer + serverRequest/resolved + interrupt', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          let turnStartCalls = 0;
          let steerCalls = 0;
          const server = yield* fakeServer(({ method }) => {
            switch (method) {
              case 'initialize':
                return { result: {} };
              case 'model/list':
                return {
                  result: {
                    data: [
                      { id: 'gpt-6-codex', isDefault: true, supportedReasoningEfforts: ['medium'] },
                    ],
                  },
                };
              case 'collaborationMode/list':
                return { result: { data: [{ mode: 'default' }, { mode: 'plan' }] } };
              case 'skills/list':
                return { result: { data: [] } };
              case 'configRequirements/read':
                return {
                  result: {
                    requirements: {
                      allowedApprovalPolicies: ['on-request'],
                      allowedSandboxModes: ['readOnly', 'workspaceWrite'],
                    },
                  },
                };
              case 'thread/start':
                return {
                  result: {
                    thread: { id: main },
                    approvalPolicy: 'on-request',
                    sandboxPolicy: { type: 'readOnly', networkAccess: false },
                  },
                };
              case 'turn/start': {
                turnStartCalls++;
                if (turnStartCalls === 1) {
                  return { error: { code: -32000, message: 'Temporary turn failure' } };
                }
                return { result: { turn: { id: `turn-${turnStartCalls}` } } };
              }
              case 'turn/steer': {
                steerCalls++;
                return {
                  error: {
                    code: -32600,
                    message: 'activeTurnNotSteerable',
                    data: { codexErrorInfo: { activeTurnNotSteerable: { turnKind: 'review' } } },
                  },
                };
              }
              case 'turn/interrupt':
                return { result: {} };
              default:
                return undefined;
            }
          });

          const source = yield* codexWorkerSource({
            cwd: '/repo',
            openTransport: server.open,
            readNativeLastUsed: () => ({}),
          });
          const hs = yield* source.handshake;
          assert.equal(
            hs.capabilities.optionGroups
              .find((g) => g.key === 'approvalMode')
              ?.options.find((m) => m.id === 'bypass')?.available,
            false,
          );

          const inbox = yield* Queue.unbounded<LiveSdkSourceCommand>();
          const events: LiveSdkSourceEvent[] = [];
          const fiber = yield* source
            .connect(Stream.fromQueue(inbox), {
              ...hs.settings,
              options: { ...hs.settings.options, approvalMode: 'ask' },
            })
            .pipe(
              Stream.runForEach((ev) =>
                Effect.sync(() => {
                  events.push(ev);
                }),
              ),
              Effect.forkScoped,
            );
          yield* Effect.sleep('25 millis');

          // thread/start must send `sandbox: 'read-only'` and never `sandboxPolicy`
          const startParams = server.requests('thread/start')[0]?.['params'] as Record<
            string,
            unknown
          >;
          assert.equal(startParams['sandbox'], 'read-only');
          assert.equal('sandboxPolicy' in startParams, false);
          assert.equal(startParams['approvalPolicy'], 'on-request');

          // Org policy restriction must still be preserved after thread/start
          const refuseBypass = yield* source.setOption('approvalMode', 'bypass');
          assert.ok(refuseBypass !== undefined);
          assert.equal(refuseBypass.settings.options.approvalMode, 'ask');

          // 1st prompt is rejected -> emits Notice + turnEnd('error') + Settled, input pump stays alive
          yield* Queue.offer(inbox, {
            id: 'msg-1',
            prompt: 'Fail once',
            modifiers: [],
            attachments: [],
            delivery: 'send',
          });
          yield* Effect.sleep('25 millis');
          assert.ok(events.some((e) => e._tag === 'Notice' && e.code === 'CodexMessageRejected'));
          assert.ok(
            events.some(
              (e) =>
                e._tag === 'Entry' && e.entry._tag === 'turnEnd' && e.entry.outcome === 'error',
            ),
          );
          assert.ok(events.some((e) => e._tag === 'Settled'));

          // 2nd prompt still delivers through the same pump
          yield* Queue.offer(inbox, {
            id: 'msg-2',
            prompt: 'Second prompt',
            modifiers: [],
            attachments: [],
            delivery: 'send',
          });
          yield* Effect.sleep('25 millis');
          assert.equal(turnStartCalls, 2);

          // Steer while turn-2 is active -> tries turn/steer with expectedTurnId='turn-2', falls back to queue
          yield* Queue.offer(inbox, {
            id: 'msg-steer',
            prompt: 'Steer me',
            modifiers: [],
            attachments: [],
            delivery: 'steer',
          });
          yield* Effect.sleep('25 millis');
          assert.equal(steerCalls, 1);
          assert.equal(
            (server.requests('turn/steer')[0]?.['params'] as Record<string, unknown> | undefined)?.[
              'expectedTurnId'
            ],
            'turn-2',
          );

          // item/permissions/requestApproval -> shows requested permissions & replies with { permissions, scope } (null fields stripped)
          const requestedPerms = { fileSystem: { write: ['/repo/out.txt'], read: null } };
          yield* server.push({
            id: 77,
            method: 'item/permissions/requestApproval',
            params: {
              itemId: 'perm-item-1',
              reason: 'Need write access',
              permissions: requestedPerms,
            },
          });
          yield* Effect.sleep('20 millis');
          const permReq = events.find(
            (e): e is Extract<LiveSdkSourceEvent, { _tag: 'InteractionRequested' }> =>
              e._tag === 'InteractionRequested' && e.interaction.requestId === '77',
          );
          assert.ok(permReq !== undefined && permReq.interaction.kind === 'approval');
          assert.match(permReq.interaction.detail ?? '', /\/repo\/out\.txt/);

          // Mismatched response kind must fail with InvalidInteractionResponse WITHOUT deleting request 77!
          const badKindRes = yield* source
            .respondToPrompt('77', { kind: 'question', answers: {}, cancelled: false })
            .pipe(Effect.result);
          assert.equal(badKindRes._tag, 'Failure');
          assert.equal(badKindRes.failure.reason, 'InvalidInteractionResponse');

          yield* source.respondToPrompt('77', { kind: 'approval', optionId: 'accept' });
          yield* Effect.sleep('20 millis');
          const permReply = server.written.find((m) => m['id'] === 77);
          assert.deepEqual(permReply?.['result'], {
            permissions: { fileSystem: { write: ['/repo/out.txt'] } },
            scope: 'turn',
          });

          // cancelActivePrompt on item/permissions/requestApproval must reply { permissions: {}, scope: 'turn' } (NOT { decision: 'decline' }!)
          yield* server.push({
            id: 79,
            method: 'item/permissions/requestApproval',
            params: {
              itemId: 'perm-item-2',
              reason: 'Need network',
              permissions: { network: { enabled: true } },
            },
          });
          yield* Effect.sleep('15 millis');
          yield* source.cancelActivePrompt('79');
          yield* Effect.sleep('15 millis');
          const permCancelReply = server.written.find((m) => m['id'] === 79);
          assert.deepEqual(permCancelReply?.['result'], {
            permissions: {},
            scope: 'turn',
          });

          // serverRequest/resolved aborts a pending approval
          yield* server.push({
            id: 78,
            method: 'item/commandExecution/requestApproval',
            params: { itemId: 'cmd-1', command: 'rm -rf tmp' },
          });
          yield* Effect.sleep('15 millis');
          yield* server.notify({
            method: 'serverRequest/resolved',
            params: { requestId: 78 },
          });
          yield* Effect.sleep('15 millis');
          assert.ok(
            events.some(
              (e) =>
                e._tag === 'InteractionResolved' && e.requestId === '78' && e.outcome === 'aborted',
            ),
          );

          // interrupt uses turnId captured from turn/start response ('turn-2')
          yield* source.interrupt;
          yield* Effect.sleep('15 millis');
          assert.equal(
            (
              server.requests('turn/interrupt')[0]?.['params'] as
                | Record<string, unknown>
                | undefined
            )?.['turnId'],
            'turn-2',
          );

          // Completing turn-2 drains the steer fallback prompt as turn-3
          yield* server.notify(status('idle'));
          yield* server.notify(turnCompleted());
          yield* Effect.sleep('25 millis');
          assert.equal(turnStartCalls, 3);

          // After turn-3 completes, interrupt with no activeTurnId must NOT send turn/interrupt without turnId
          yield* server.notify(status('idle'));
          yield* server.notify(turnCompleted());
          yield* Effect.sleep('20 millis');
          yield* source.interrupt;
          yield* Effect.sleep('15 millis');
          assert.equal(server.requests('turn/interrupt').length, 1);

          yield* Fiber.interrupt(fiber);
        }),
      ),
    );
  });

  it('does not invent turnEnd/Settled when a steer command is rejected while a turn is running', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const server = yield* fakeServer(({ method }) => {
            switch (method) {
              case 'initialize':
                return { result: {} };
              case 'model/list':
                return { result: { data: [{ id: 'gpt-6-codex', isDefault: true }] } };
              case 'collaborationMode/list':
                return { result: { data: [{ mode: 'default' }] } };
              case 'skills/list':
                return { result: { data: [] } };
              case 'configRequirements/read':
                return { result: {} };
              case 'config/read':
                return { result: {} };
              case 'thread/start':
                return { result: { thread: { id: main } } };
              case 'turn/start':
                return { result: { turn: { id: 'turn-live' } } };
              case 'turn/steer':
                return { error: { code: -32000, message: 'Hard rejection' } };
              default:
                return undefined;
            }
          });

          const source = yield* codexWorkerSource({
            cwd: '/repo',
            openTransport: server.open,
            readNativeLastUsed: () => ({}),
          });
          const hs = yield* source.handshake;
          const inbox = yield* Queue.unbounded<LiveSdkSourceCommand>();
          const events: LiveSdkSourceEvent[] = [];
          const fiber = yield* source.connect(Stream.fromQueue(inbox), hs.settings).pipe(
            Stream.runForEach((ev) =>
              Effect.sync(() => {
                events.push(ev);
              }),
            ),
            Effect.forkScoped,
          );
          yield* Effect.sleep('20 millis');

          yield* Queue.offer(inbox, {
            id: 'm1',
            prompt: 'Start live turn',
            modifiers: [],
            attachments: [],
            delivery: 'send',
          });
          yield* Effect.sleep('20 millis');

          // Rejected steer while turn-live is running: must emit ONLY Notice, NO Settled or turnEnd!
          yield* Queue.offer(inbox, {
            id: 'm-steer-bad',
            prompt: 'Bad steer',
            modifiers: [],
            attachments: [],
            delivery: 'steer',
          });
          yield* Effect.sleep('20 millis');

          assert.ok(events.some((e) => e._tag === 'Notice' && e.code === 'CodexMessageRejected'));
          assert.equal(events.filter((e) => e._tag === 'Settled').length, 0);
          assert.equal(
            events.filter((e) => e._tag === 'Entry' && e.entry._tag === 'turnEnd').length,
            0,
          );

          yield* Fiber.interrupt(fiber);
        }),
      ),
    );
  });

  it('handles fast-fail turn/start race (completedTurnIds) and early interrupt before turn/start resolves', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          let turnStartCalls = 0;
          const pendingStartIds: Array<number | string> = [];
          const server = yield* fakeServer(({ method }) => {
            switch (method) {
              case 'initialize':
                return { result: {} };
              case 'model/list':
                return { result: { data: [{ id: 'gpt-6-codex', isDefault: true }] } };
              case 'collaborationMode/list':
                return { result: { data: [{ mode: 'default' }] } };
              case 'skills/list':
                return { result: { data: [] } };
              case 'configRequirements/read':
                return { result: {} };
              case 'config/read':
                return { result: {} };
              case 'thread/start':
                return { result: { thread: { id: main } } };
              case 'turn/start': {
                turnStartCalls += 1;
                // Hold reply so the test controls ordering (fast-fail completion before reply, or early interrupt)
                return undefined;
              }
              case 'turn/interrupt':
                return { result: {} };
              default:
                return undefined;
            }
          });

          const source = yield* codexWorkerSource({
            cwd: '/repo',
            openTransport: server.open,
            readNativeLastUsed: () => ({}),
          });
          const hs = yield* source.handshake;
          const inbox = yield* Queue.unbounded<LiveSdkSourceCommand>();
          const fiber = yield* source
            .connect(Stream.fromQueue(inbox), hs.settings)
            .pipe(Stream.runDrain, Effect.forkScoped);
          yield* Effect.sleep('20 millis');

          // 1. Fast-fail race: turn/completed for 'turn-fast' arrives BEFORE turn/start response
          yield* Queue.offer(inbox, {
            id: 'fast-1',
            prompt: 'Fast fail',
            modifiers: [],
            attachments: [],
            delivery: 'send',
          });
          yield* Effect.sleep('20 millis');
          const firstReq = server.requests('turn/start')[0]!;
          pendingStartIds.push(firstReq['id'] as number);

          yield* server.notify({
            method: 'turn/completed',
            params: {
              threadId: main,
              turn: { id: 'turn-fast', status: 'failed', error: { message: 'boom' } },
            },
          });
          yield* Effect.sleep('15 millis');
          yield* server.push({ id: firstReq['id'], result: { turn: { id: 'turn-fast' } } });
          yield* Effect.sleep('20 millis');

          // Because completedTurnIds caught 'turn-fast', turnBusy must NOT be stuck true:
          // the next prompt dispatches immediately as turn/start #2!
          yield* Queue.offer(inbox, {
            id: 'after-fast',
            prompt: 'Next prompt',
            modifiers: [],
            attachments: [],
            delivery: 'send',
          });
          yield* Effect.sleep('20 millis');
          assert.equal(turnStartCalls, 2);

          // 2. Early interrupt while turn/start #2 is still in flight (activeTurnId === null)
          yield* source.interrupt;
          yield* Effect.sleep('10 millis');
          assert.equal(server.requests('turn/interrupt').length, 0);

          const secondReq = server.requests('turn/start')[1]!;
          yield* server.push({ id: secondReq['id'], result: { turn: { id: 'turn-early-int' } } });
          yield* Effect.sleep('25 millis');

          // Deferred interrupt fires automatically once turn/start returns 'turn-early-int'!
          assert.equal(server.requests('turn/interrupt').length, 1);
          assert.equal(
            (
              server.requests('turn/interrupt')[0]?.['params'] as
                | Record<string, unknown>
                | undefined
            )?.['turnId'],
            'turn-early-int',
          );

          yield* Fiber.interrupt(fiber);
        }),
      ),
    );
  });

  it('discovers skills via skills/list, feeds skillPaths into turn/start input, and maps RPC failure to SkillsUnavailable', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          let failSkills = false;
          const server = yield* fakeServer((req) => {
            switch (req.method) {
              case 'initialize':
                return { result: {} };
              case 'model/list':
                return { result: { data: [] } };
              case 'collaborationMode/list':
                return { result: { data: [] } };
              case 'configRequirements/read':
                return { result: {} };
              case 'config/read':
                return { result: {} };
              case 'skills/list':
                return failSkills
                  ? { error: { code: -32600, message: 'skills failed' } }
                  : {
                      result: {
                        data: [
                          {
                            cwd: '/repo',
                            skills: [
                              {
                                name: 'audit',
                                description: 'Run audit',
                                path: '/repo/.agents/skills/audit/SKILL.md',
                                enabled: true,
                              },
                              {
                                name: 'disabled-skill',
                                description: 'Hidden',
                                path: '/repo/.agents/skills/disabled/SKILL.md',
                                enabled: false,
                              },
                            ],
                          },
                        ],
                      },
                    };
              case 'thread/start':
                return { result: { thread: { id: main } } };
              case 'turn/start':
                return { result: { turn: { id: 'turn-skill-1' } } };
              default:
                return undefined;
            }
          });

          const source = yield* codexWorkerSource({
            cwd: '/repo',
            openTransport: server.open,
            readNativeLastUsed: () => ({}),
          });
          const skills = yield* source.discoverSkills;
          assert.deepEqual(skills, [{ name: 'audit', description: 'Run audit' }]);

          const inbox = yield* Queue.unbounded<LiveSdkSourceCommand>();
          const fiber = yield* source
            .connect(Stream.fromQueue(inbox), {
              model: null,
              effort: null,
              options: {},
              effectiveOptions: {},
              pendingOptions: {},
              plan: false,
              pendingPlan: null,
            })
            .pipe(Stream.runDrain, Effect.forkScoped);

          yield* Queue.offer(inbox, {
            id: 'p-skill',
            prompt: 'Check this',
            modifiers: [{ name: 'audit' }],
            attachments: [],
            delivery: 'send',
          });
          yield* Effect.sleep('25 millis');

          const turnParams = server.requests('turn/start')[0]?.['params'] as
            | { readonly input?: readonly Record<string, unknown>[] }
            | undefined;
          assert.ok(
            turnParams?.input?.some(
              (item) =>
                item['type'] === 'skill' &&
                item['name'] === 'audit' &&
                item['path'] === '/repo/.agents/skills/audit/SKILL.md',
            ),
          );

          failSkills = true;
          const failure = yield* Effect.flip(source.discoverSkills);
          assert.equal(failure._tag, 'SkillsUnavailable');
          assert.equal(failure.reason, 'Failed');

          yield* Fiber.interrupt(fiber);
        }),
      ),
    );
  });

  it('rewinds via thread/revert, rejects unmapped ids, maps -32600/-32602, and faults on transport drop or resync failure', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          let revertMode: 'ok' | 'legacy' | 'invalid_params' | 'resync_fail' | 'drop' = 'ok';
          let turnsAfterRevert = [
            {
              id: 'turn-1',
              items: [
                { type: 'userMessage', id: 'u-1', content: [{ type: 'text', text: 'First' }] },
                { type: 'agentMessage', id: 'a-1', text: 'Reply 1' },
              ],
            },
          ];
          let reverted = false;

          const server = yield* fakeServer((request) => {
            switch (request.method) {
              case 'initialize':
                return { result: { userAgent: 'codex-test' } };
              case 'model/list':
                return { result: { data: [] } };
              case 'configRequirements/read':
                return { result: { requirements: null } };
              case 'skills/list':
                return { result: { data: [] } };
              case 'thread/read':
                return { result: { thread: { id: 'thread-rw', cwd: '/repo' } } };
              case 'thread/resume':
                return { result: { thread: { id: 'thread-rw', cwd: '/repo' } } };
              case 'thread/turns/list':
                if (reverted && revertMode === 'resync_fail') {
                  return { error: { code: -32000, message: 'storage failure' } };
                }
                return {
                  result: {
                    data: reverted
                      ? turnsAfterRevert
                      : [
                          ...turnsAfterRevert,
                          {
                            id: 'turn-2',
                            items: [
                              {
                                type: 'userMessage',
                                id: 'u-2',
                                content: [{ type: 'text', text: 'Second' }],
                              },
                              {
                                type: 'userMessage',
                                id: 'u-2-steer',
                                content: [{ type: 'text', text: 'Steer' }],
                              },
                              { type: 'agentMessage', id: 'a-2', text: 'Reply 2' },
                            ],
                          },
                        ],
                    nextCursor: null,
                  },
                };
              case 'thread/revert':
                if (revertMode === 'legacy') {
                  return {
                    error: {
                      code: -32600,
                      message: 'thread/revert only supports paginated threads',
                    },
                  };
                }
                if (revertMode === 'invalid_params') {
                  return {
                    error: {
                      code: -32602,
                      message: 'invalid beforeTurnId',
                    },
                  };
                }
                if (revertMode === 'drop') {
                  return undefined;
                }
                reverted = true;
                return { result: { thread: { id: 'thread-rw' } } };
              default:
                return { result: {} };
            }
          });

          const source = yield* codexWorkerSource({
            cwd: '/repo',
            sessionId: 'thread-rw',
            openTransport: server.open,
          });

          // Steer prompt in turn-2 must NOT receive an addressable prompt id (only the turn opener).
          const promptIds = source.initialHistory
            .filter((e) => e._tag === 'prompt')
            .map((e) => (e._tag === 'prompt' ? e.id : undefined));
          assert.deepEqual(promptIds, ['turn-1', 'turn-2', undefined]);

          const inbox = yield* Queue.unbounded<LiveSdkSourceCommand>();
          const fiber = yield* source
            .connect(Stream.fromQueue(inbox), {
              model: null,
              effort: null,
              options: {},
              effectiveOptions: {},
              pendingOptions: {},
              plan: false,
              pendingPlan: null,
            })
            .pipe(Stream.runDrain, Effect.forkScoped);
          yield* Effect.sleep('25 millis');

          // Unmapped id is refused honestly as invalid_target without calling thread/revert.
          const badTarget = yield* Effect.flip(
            source.rewind!({ targetPromptId: 'unknown-id', revertFiles: false }),
          );
          assert.equal(badTarget._tag, 'RewindRefused');
          if (badTarget._tag === 'RewindRefused') assert.equal(badTarget.reason, 'invalid_target');
          assert.equal(server.requests('thread/revert').length, 0);

          // Legacy thread refusal (-32600) maps cleanly to legacy_history.
          revertMode = 'legacy';
          const legacyRefusal = yield* Effect.flip(
            source.rewind!({ targetPromptId: 'turn-2', revertFiles: false }),
          );
          assert.equal(legacyRefusal._tag, 'RewindRefused');
          if (legacyRefusal._tag === 'RewindRefused') {
            assert.equal(legacyRefusal.reason, 'legacy_history');
          }

          // Invalid params (-32602) maps cleanly to invalid_target.
          revertMode = 'invalid_params';
          const invalidParams = yield* Effect.flip(
            source.rewind!({ targetPromptId: 'turn-2', revertFiles: false }),
          );
          assert.equal(invalidParams._tag, 'RewindRefused');
          if (invalidParams._tag === 'RewindRefused') {
            assert.equal(invalidParams.reason, 'invalid_target');
          }

          // Successful thread/revert returns trimmed history.
          revertMode = 'ok';
          const ok = yield* source.rewind!({ targetPromptId: 'turn-2', revertFiles: false });
          assert.equal(ok.history.length, 2);

          // Post-revert resync failure must fault with ToolFault (B4), never return RewindRefused.
          revertMode = 'resync_fail';
          turnsAfterRevert = [];
          const resyncFault = yield* Effect.flip(
            source.rewind!({ targetPromptId: 'turn-1', revertFiles: false }),
          );
          assert.equal(resyncFault._tag, 'ToolFault');
          if (resyncFault._tag === 'ToolFault') {
            assert.equal(resyncFault.reason, 'CodexRewindResyncFailed');
          }

          // Transport drop mid-revert must fault with CodexRewindOutcomeUnknown (R8), never RewindRefused.
          revertMode = 'drop';
          const dropFiber = yield* Effect.forkScoped(
            Effect.flip(source.rewind!({ targetPromptId: 'turn-1', revertFiles: false })),
          );
          yield* Effect.sleep('15 millis');
          yield* server.end;
          const dropFault = yield* Fiber.join(dropFiber);
          assert.equal(dropFault._tag, 'ToolFault');
          if (dropFault._tag === 'ToolFault') {
            assert.equal(dropFault.reason, 'CodexRewindOutcomeUnknown');
          }

          yield* Fiber.interrupt(fiber);
        }),
      ),
    );
  });

  it('rejected thread/compact/start emits CompactionState(false), Notice(CompactionFailed), and Settled', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const server = yield* fakeServer((request) => {
            switch (request.method) {
              case 'initialize':
                return { result: { userAgent: 'codex-test' } };
              case 'model/list':
              case 'skills/list':
                return { result: { data: [] } };
              case 'configRequirements/read':
                return { result: { requirements: null } };
              case 'thread/read':
              case 'thread/resume':
                return { result: { thread: { id: 'thread-cmp', cwd: '/work' } } };
              case 'thread/turns/list':
                return { result: { data: [], nextCursor: null } };
              case 'thread/compact/start':
                return { error: { code: -32000, message: 'cannot compact' } };
              default:
                return { result: {} };
            }
          });
          const source = yield* codexWorkerSource({
            cwd: '/work',
            executable: 'codex',
            environment: {},
            sessionId: 'thread-cmp',
            openTransport: server.open,
          });
          const inbox = yield* Queue.unbounded<LiveSdkSourceCommand>();
          const events: LiveSdkSourceEvent[] = [];
          const fiber = yield* source
            .connect(Stream.fromQueue(inbox), {
              model: null,
              effort: null,
              options: {},
              effectiveOptions: {},
              pendingOptions: {},
              plan: false,
              pendingPlan: null,
            })
            .pipe(
              Stream.runForEach((ev) =>
                Effect.sync(() => {
                  events.push(ev);
                }),
              ),
              Effect.forkScoped,
            );

          yield* Effect.sleep('25 millis');
          yield* Queue.offer(inbox, { kind: 'compact', id: 'cmp-fail-1' });
          for (let i = 0; i < 40; i++) {
            if (events.some((e) => e._tag === 'Settled')) break;
            yield* Effect.sleep('10 millis');
          }

          assert.equal(
            events.some((e) => e._tag === 'CompactionState' && e.compacting === false),
            true,
          );
          assert.equal(
            events.some(
              (e) => e._tag === 'Notice' && e.code === 'compaction_failed' && e.text === '',
            ),
            true,
          );
          assert.equal(
            events.some((e) => e._tag === 'Settled'),
            true,
          );

          yield* Fiber.interrupt(fiber);
        }),
      ),
    );
  });
});
