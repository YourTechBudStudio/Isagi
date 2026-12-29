import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import type {
  Options,
  PermissionMode,
  PermissionUpdate,
  SDKMessage,
  SessionMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { Deferred, Effect, Fiber, Queue, Stream } from 'effect';

import type { LiveSdkSourceCommand, LiveSdkSourceEvent } from '../../drivers/sdk/index.js';
import {
  buildClaudeQuestionAllowResult,
  mapClaudeAskUserQuestion,
  rewritePermissionsToSessionOnly,
  spawnDetachedClaudeProcess,
  type QueryFunction,
} from './connect.js';
import { readClaudeRewindPoint } from './rewind-state.js';
import { claudeWorkerSource, composeClaudeMessage } from './worker.js';

describe('composeClaudeMessage', () => {
  it('leaves the prompt unchanged without modifiers', () => {
    assert.equal(composeClaudeMessage('Plan it.', []), 'Plan it.');
  });

  it('puts one or multiple modifiers ahead of the prompt', () => {
    assert.equal(
      composeClaudeMessage('Plan it.', [{ name: 'plugin:review_2' }]),
      '/plugin:review_2 Plan it.',
    );
    assert.equal(
      composeClaudeMessage('Plan it.', [{ name: 'brainstorm' }, { name: 'review' }]),
      '/brainstorm /review\nPlan it.',
    );
  });

  it('writes bare modifiers for an empty prompt, and no space before a new line', () => {
    assert.equal(composeClaudeMessage('', [{ name: 'shaping-issues' }]), '/shaping-issues');
    assert.equal(
      composeClaudeMessage('\n- Do it.', [{ name: 'shaping-issues' }]),
      '/shaping-issues\n- Do it.',
    );
  });

  it('throws for an invalid modifier name', () => {
    for (const name of ['', 'Brainstorm', '-x', 'two words', '/slash']) {
      assert.throws(() => composeClaudeMessage('Plan it.', [{ name }]), name);
    }
  });
});

describe('Claude interactive permissions, questions, plan hand-off, and refusal fallback', () => {
  it('rewrites all PermissionUpdate destinations to session-only per ADR 0007', () => {
    const updates: PermissionUpdate[] = [
      {
        type: 'addRules',
        rules: [{ toolName: 'Bash' }],
        behavior: 'allow',
        destination: 'projectSettings',
      },
      { type: 'setMode', mode: 'acceptEdits', destination: 'userSettings' },
    ];
    const rewritten = rewritePermissionsToSessionOnly(updates);
    assert.deepEqual(
      rewritten.map((u) => u.destination),
      ['session', 'session'],
    );
  });

  it('moves a "(Recommended)" label marker into the recommended flag, keeping the label as the option id', () => {
    const interaction = mapClaudeAskUserQuestion('req-1', 'toolu_ask_1', {
      questions: [
        {
          header: 'Language',
          question: 'Which language?',
          options: [
            { label: 'Python (recommended)', description: 'Python' },
            { label: '(Recommended) English', description: 'English' },
            { label: 'Go', description: 'Go' },
          ],
          multiSelect: false,
        },
      ],
    });
    assert.deepEqual(
      interaction.questions[0]?.options.map(({ id, label, recommended }) => ({
        id,
        label,
        recommended,
      })),
      [
        { id: 'Python (recommended)', label: 'Python', recommended: true },
        { id: '(Recommended) English', label: 'English', recommended: true },
        { id: 'Go', label: 'Go', recommended: false },
      ],
    );
  });

  it('maps isSecret and 0-option free-text AskUserQuestion generically and joins multiSelect with comma', () => {
    const interaction = mapClaudeAskUserQuestion('req-1', 'toolu_ask_1', {
      questions: [
        {
          header: 'Token',
          question: 'Enter API token',
          options: [],
          multiSelect: false,
          isSecret: true,
        },
        {
          header: 'Scope',
          question: 'Pick scopes',
          options: [
            { label: 'read', description: 'Read access' },
            { label: 'write', description: 'Write access' },
          ],
          multiSelect: true,
        },
      ],
    });
    assert.equal(interaction.toolUseId, 'toolu_ask_1');
    assert.equal(interaction.questions[0]?.isSecret, true);
    assert.deepEqual(interaction.questions[0]?.options, []);
    assert.equal(interaction.questions[0]?.allowCustomAnswer, true);
    assert.equal(interaction.questions[1]?.multiSelect, true);

    const allow = buildClaudeQuestionAllowResult(
      { questions: [] },
      { 'Enter API token': ['secret-123'], 'Pick scopes': ['read', 'write'] },
    );
    assert.equal(allow.behavior, 'allow');
    assert.deepEqual(allow.updatedInput, {
      questions: [],
      answers: { 'Enter API token': 'secret-123', 'Pick scopes': 'read, write' },
    });
  });

  it('handles setPermissionMode refusal fallback and ExitPlanMode build/revise', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          let capturedOptions: Options | null = null;
          const setModes: PermissionMode[] = [];
          const queryFn: QueryFunction = ({ options }) => {
            capturedOptions = options;
            async function* iterate(): AsyncIterable<SDKMessage> {
              yield await new Promise<never>(() => {});
            }
            return Object.assign(iterate(), {
              close: () => {},
              setPermissionMode: async (mode: PermissionMode) => {
                setModes.push(mode);
                if (mode === 'bypassPermissions') {
                  throw new Error(
                    'Cannot set permission mode to bypassPermissions because it is disabled by settings or configuration',
                  );
                }
              },
              supportedModels: async () => [],
              supportedCommands: async () => [],
            });
          };

          const source = yield* claudeWorkerSource({
            cwd: '/tmp',
            executable: '/usr/local/bin/claude',
            queryFn,
            readNativeLastUsed: () => ({ settingsModelEfforts: {} }),
          });

          const events: LiveSdkSourceEvent[] = [];
          const planReqReady = yield* Deferred.make<string>();
          const fiber = yield* source
            .connect(Stream.never, {
              model: null,
              effort: null,
              options: {},
              effectiveOptions: { approvalMode: 'ask' },
              pendingOptions: {},
              plan: false,
              pendingPlan: null,
            })
            .pipe(
              Stream.runForEach((ev) =>
                Effect.gen(function* () {
                  events.push(ev);
                  if (ev._tag === 'InteractionRequested' && ev.interaction.kind === 'plan') {
                    yield* Deferred.succeed(planReqReady, ev.interaction.requestId);
                  }
                }),
              ),
              Effect.forkScoped,
            );
          yield* Effect.sleep('40 millis');

          // Bypass refusal falls back to auto and marks bypass unavailable with error.message
          const fallback = yield* source.setOption('approvalMode', 'bypass');
          assert.equal(fallback?.settings.options.approvalMode, 'auto');
          assert.equal(fallback?.settings.effectiveOptions.approvalMode, 'auto');
          const bypassCap = fallback?.capabilities?.optionGroups
            .find((g) => g.key === 'approvalMode')
            ?.options.find((m) => m.id === 'bypass');
          assert.equal(bypassCap?.available, false);
          assert.ok(bypassCap?.disabledReason?.includes('disabled by settings'));
          assert.deepEqual(setModes, ['bypassPermissions', 'auto']);

          // ExitPlanMode via canUseTool
          const ac = new AbortController();
          const planPromise = capturedOptions!.canUseTool!(
            'ExitPlanMode',
            { plan: '# My Plan\nDo the work.' },
            { signal: ac.signal, toolUseID: 'toolu_plan_1' } as Parameters<
              NonNullable<Options['canUseTool']>
            >[2],
          );
          const reqId = yield* Deferred.await(planReqReady);
          yield* source.respondToPrompt(reqId, {
            kind: 'plan',
            decision: 'build',
            buildMode: 'auto-edit',
          });
          const planResult = yield* Effect.promise(() => planPromise);
          assert.equal(planResult?.behavior, 'allow');
          yield* Effect.sleep('40 millis');
          assert.ok(
            events.some((e) => e._tag === 'PlanApproved' && e.plan.buildMode === 'auto-edit'),
          );
          assert.ok(
            events.some(
              (e) =>
                e._tag === 'InteractionResolved' &&
                e.requestId === reqId &&
                e.outcome === 'approved',
            ),
          );
          assert.ok(events.some((e) => e._tag === 'Notice' && e.code === 'approval_mode_refused'));

          // Feedback denies the plan inside the running turn, so it opens no turn of its own
          const again = capturedOptions!.canUseTool!('ExitPlanMode', { plan: '# Again' }, {
            signal: ac.signal,
            toolUseID: 'toolu_plan_2',
          } as Parameters<NonNullable<Options['canUseTool']>>[2]);
          yield* Effect.sleep('40 millis');
          const second = events.filter((e) => e._tag === 'InteractionRequested').at(-1);
          assert.ok(second?._tag === 'InteractionRequested');
          const outcome = yield* source.revisePlan(second.interaction.requestId, {
            id: 'plan-feedback',
            prompt: 'Add a rollback step',
            modifiers: [],
            attachments: [],
            delivery: 'send',
          });
          assert.equal(outcome, 'joined_turn');
          assert.deepEqual(yield* Effect.promise(() => again), {
            behavior: 'deny',
            message: 'Add a rollback step',
          });

          yield* Fiber.interrupt(fiber);
        }),
      ),
    );
  });

  it('spawns detached Claude process group and swallows ESRCH on double kill', async () => {
    const proc = spawnDetachedClaudeProcess({
      command: process.execPath,
      args: ['-e', 'process.stdin.resume(); setTimeout(() => {}, 10000);'],
      cwd: '/tmp',
      env: process.env,
      signal: new AbortController().signal,
    });
    const exited = new Promise<void>((resolve) => proc.once('exit', () => resolve()));
    assert.equal(proc.kill('SIGTERM'), true);
    await exited;
    // Second kill on already-exited process group swallows ESRCH and returns false
    assert.equal(proc.kill('SIGKILL'), false);
  });

  it('keeps Plan on when setApprovalMode changes, survives missing attachment without killing pump, and evaluates skills lazily', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          let queryCalls = 0;
          const setModes: PermissionMode[] = [];
          const receivedPrompts: unknown[] = [];

          const queryFn: QueryFunction = ({ prompt }) => {
            queryCalls += 1;
            void (async () => {
              for await (const msg of prompt) {
                receivedPrompts.push(msg);
              }
            })();
            async function* iterate(): AsyncIterable<SDKMessage> {
              yield await new Promise<never>(() => {});
            }
            return Object.assign(iterate(), {
              close: () => {},
              setPermissionMode: async (mode: PermissionMode) => {
                setModes.push(mode);
              },
              supportedModels: async () => [],
              supportedCommands: async () => [
                { name: 'review', description: 'Review PR', argumentHint: '', builtin: false },
              ],
            });
          };

          const source = yield* claudeWorkerSource({
            cwd: '/tmp',
            executable: '/usr/local/bin/claude',
            queryFn,
            readNativeLastUsed: () => ({ settingsModelEfforts: {} }),
          });

          yield* source.handshake;
          // discoverSkills reuses the live query() without spawning another process
          const skills = yield* source.discoverSkills;
          assert.equal(skills.length, 1);
          assert.equal(skills[0]?.name, 'review');
          assert.equal(queryCalls, 1);

          const inbox = yield* Queue.unbounded<LiveSdkSourceCommand>();
          const events: LiveSdkSourceEvent[] = [];
          const fiber = yield* source
            .connect(Stream.fromQueue(inbox), {
              model: null,
              effort: null,
              options: {},
              effectiveOptions: { approvalMode: 'ask' },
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
          yield* Effect.sleep('40 millis');

          // Enter Plan, then change approval mode: must stay in Plan
          yield* source.setPlan(true);
          const whilePlan = yield* source.setOption('approvalMode', 'auto-edit');
          assert.equal(whilePlan?.settings.plan, true);
          assert.equal(whilePlan?.settings.options.approvalMode, 'auto-edit');
          assert.deepEqual(setModes, ['plan']);

          // Send a message with a missing attachment: must emit Notice + Settled, and subsequent message must still arrive
          yield* Queue.offer(inbox, {
            id: 'bad-att',
            prompt: 'See image',
            modifiers: [],
            attachments: [
              {
                id: 'a1',
                filename: 'missing.png',
                mimeType: 'image/png',
                byteSize: 10,
                previewUrl: '/p',
                diskPath: '/nonexistent/path/missing.png',
              },
            ],
            delivery: 'send',
          });
          yield* Queue.offer(inbox, {
            id: 'good-msg',
            prompt: 'Still alive!',
            modifiers: [],
            attachments: [],
            delivery: 'send',
          });
          yield* Effect.sleep('25 millis');

          assert.ok(events.some((e) => e._tag === 'Notice' && e.code === 'AttachmentUnreadable'));
          assert.equal(events.filter((e) => e._tag === 'Settled').length, 1);
          assert.equal(
            events.filter((e) => e._tag === 'Entry' && e.entry._tag === 'turnEnd').length,
            1,
          );
          assert.equal(receivedPrompts.length, 1);

          // Now a turn is busy (good-msg was queued, no Settled yet): a rejected command must emit
          // ONLY Notice and MUST NOT invent a second Settled or turnEnd!
          yield* Queue.offer(inbox, {
            id: 'bad-while-busy',
            prompt: 'Steer with bad attachment',
            modifiers: [],
            attachments: [
              {
                id: 'a2',
                filename: 'missing2.png',
                mimeType: 'image/png',
                byteSize: 10,
                previewUrl: '/p2',
                diskPath: '/nonexistent/path/missing2.png',
              },
            ],
            delivery: 'steer',
          });
          yield* Effect.sleep('20 millis');
          assert.equal(
            events.filter((e) => e._tag === 'Notice' && e.code === 'AttachmentUnreadable').length,
            2,
          );
          assert.equal(events.filter((e) => e._tag === 'Settled').length, 1);
          assert.equal(
            events.filter((e) => e._tag === 'Entry' && e.entry._tag === 'turnEnd').length,
            1,
          );

          yield* Fiber.interrupt(fiber);
        }),
      ),
    );
  });

  it('maps supportedCommands failure in discoverSkills to SkillsUnavailable', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const queryFn: QueryFunction = () => {
            async function* iterate(): AsyncIterable<SDKMessage> {
              yield await new Promise<never>(() => {});
            }
            return Object.assign(iterate(), {
              close: () => {},
              supportedModels: async () => [],
              supportedCommands: async () => {
                throw new Error('commands failed');
              },
            });
          };

          const source = yield* claudeWorkerSource({
            cwd: '/tmp',
            executable: '/usr/local/bin/claude',
            queryFn,
            readNativeLastUsed: () => ({ settingsModelEfforts: {} }),
          });

          const failure = yield* Effect.flip(source.discoverSkills);
          assert.equal(failure._tag, 'SkillsUnavailable');
          assert.equal(failure.reason, 'Failed');
        }),
      ),
    );
  });
});

describe('Claude Agent SDK', () => {
  it('loads on this Node version with the functions the adapter uses', async () => {
    const sdk = await import('@anthropic-ai/claude-agent-sdk');
    for (const name of [
      'query',
      'getSessionInfo',
      'getSessionMessages',
      'listSubagents',
      'getSubagentMessages',
      'forkSession',
    ] as const) {
      assert.equal(typeof sdk[name], 'function', name);
    }
  });
});

describe('Claude worker rewind hand-off, sidecar durability, and natural exit (R-N1, R-B1, B2, B3)', () => {
  const storedMsg = (type: 'user' | 'assistant', uuid: string, content: unknown): SessionMessage =>
    ({
      type,
      uuid,
      session_id: 'sess-rw',
      parent_tool_use_id: null,
      message: { role: type, content },
    }) as unknown as SessionMessage;

  it('hands off cleanly to replacement handle on rewind, clears sidecar on first live frame, and faults on natural exit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'isagi-claude-worker-rw-'));
    const rewindStatePath = join(dir, 'rewind-point.json');
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            let queryCalls = 0;
            const seenOptions: Options[] = [];
            let closeFirst: (() => void) | null = null;
            let pushSecond: ((frame: SDKMessage | null) => void) | null = null;

            const queryFn: QueryFunction = ({ options }) => {
              queryCalls += 1;
              seenOptions.push(options);
              if (queryCalls === 1) {
                const closed = new Promise<void>((resolve) => {
                  closeFirst = resolve;
                });
                async function* iter(): AsyncIterable<SDKMessage> {
                  yield {
                    type: 'system',
                    subtype: 'init',
                    session_id: 'sess-rw',
                  } as unknown as SDKMessage;
                  await closed;
                }
                return Object.assign(iter(), {
                  close: () => {
                    closeFirst?.();
                  },
                  rewindFiles: async () => ({
                    canRewind: true,
                    filesChanged: ['a.ts'],
                    insertions: 3,
                    deletions: 1,
                  }),
                });
              }

              const buffer: Array<SDKMessage | null> = [];
              let waiter: (() => void) | null = null;
              pushSecond = (frame) => {
                buffer.push(frame);
                waiter?.();
                waiter = null;
              };
              async function* iter2(): AsyncIterable<SDKMessage> {
                while (true) {
                  if (buffer.length === 0) {
                    await new Promise<void>((r) => {
                      waiter = r;
                    });
                  }
                  const next = buffer.shift();
                  if (next === null || next === undefined) return;
                  yield next;
                }
              }
              return Object.assign(iter2(), {
                close: () => {
                  pushSecond?.(null);
                },
              });
            };

            const stored = [
              storedMsg('user', 'u1', 'First'),
              storedMsg('assistant', 'a1', [{ type: 'text', text: 'Reply 1' }]),
              storedMsg('user', 'u2', 'Second'),
              storedMsg('assistant', 'a2', [{ type: 'text', text: 'Reply 2' }]),
            ];

            const source = yield* claudeWorkerSource({
              cwd: dir,
              executable: '/usr/local/bin/claude',
              sessionId: 'sess-rw',
              rewindStatePath,
              queryFn,
              sessionStore: {
                getSessionInfo: async () => ({
                  sessionId: 'sess-rw',
                  summary: 'test',
                  lastModified: 0,
                  cwd: dir,
                }),
                getSessionMessages: async () => stored,
                listSubagents: async () => [],
                getSubagentMessages: async () => [],
              },
            });

            const inbox = yield* Queue.unbounded<LiveSdkSourceCommand>();
            const seenEvents: LiveSdkSourceEvent[] = [];
            const streamExit = yield* Deferred.make<string>();

            yield* source
              .connect(Stream.fromQueue(inbox), {
                model: null,
                effort: null,
                options: {},
                effectiveOptions: { approvalMode: 'ask' },
                pendingOptions: {},
                plan: false,
                pendingPlan: null,
              })
              .pipe(
                Stream.runForEach((ev) =>
                  Effect.sync(() => {
                    seenEvents.push(ev);
                  }),
                ),
                Effect.matchEffect({
                  onFailure: (fault) =>
                    Deferred.succeed(streamExit, fault.reason).pipe(Effect.asVoid),
                  onSuccess: () => Deferred.succeed(streamExit, 'completed').pipe(Effect.asVoid),
                }),
                Effect.forkScoped,
              );

            yield* Effect.sleep('25 millis');

            const res = yield* source.rewind!({ targetPromptId: 'u2', revertFiles: true });
            assert.equal(res.filesReverted, 1);
            assert.equal(res.history.length, 2);
            assert.equal(seenOptions[1]?.resumeSessionAt, 'a1');
            // Sidecar persisted durably until the first live frame of the next turn arrives.
            assert.equal(readClaudeRewindPoint(rewindStatePath, 'sess-rw'), 'a1');

            // Emit a live assistant frame on the replacement handle -> verifies hand-off works
            // (R-N1) and clears the durable sidecar (R-B1).
            pushSecond!({
              type: 'assistant',
              parent_tool_use_id: null,
              message: { role: 'assistant', content: [{ type: 'text', text: 'After rewind' }] },
            } as unknown as SDKMessage);
            yield* Effect.sleep('30 millis');

            assert.ok(
              seenEvents.some(
                (e) =>
                  e._tag === 'Entry' && e.entry._tag === 'text' && e.entry.text === 'After rewind',
              ),
            );
            assert.equal(readClaudeRewindPoint(rewindStatePath, 'sess-rw'), undefined);

            // Natural exit of the active (non-replaced) handle must still fault with ClaudeExited.
            pushSecond!(null);
            const reason = yield* Deferred.await(streamExit);
            assert.equal(reason, 'ClaudeExited');
          }),
        ),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rolls back sidecar when rewindFiles refuses and passes held permissionMode to replacement startQuery', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'isagi-claude-worker-rb-'));
    const rewindStatePath = join(dir, 'rewind-point.json');
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const seenOptions: Options[] = [];
            let rejectFiles = true;
            const queryFn: QueryFunction = ({ options }) => {
              seenOptions.push(options);
              async function* iter(): AsyncIterable<SDKMessage> {
                yield {
                  type: 'system',
                  subtype: 'init',
                  session_id: 'sess-rw',
                } as unknown as SDKMessage;
                await new Promise<never>(() => {});
              }
              return Object.assign(iter(), {
                close: () => {},
                setPermissionMode: async () => {},
                rewindFiles: async () =>
                  rejectFiles
                    ? { canRewind: false, error: 'no snapshot' }
                    : { canRewind: true, filesChanged: [], insertions: 0, deletions: 0 },
              });
            };
            const stored = [
              storedMsg('user', 'u1', 'First'),
              storedMsg('assistant', 'a1', [{ type: 'text', text: 'Reply 1' }]),
              storedMsg('user', 'u2', 'Second'),
            ];
            const source = yield* claudeWorkerSource({
              cwd: dir,
              executable: '/usr/local/bin/claude',
              sessionId: 'sess-rw',
              rewindStatePath,
              initialSettings: { options: { approvalMode: 'auto' } },
              queryFn,
              sessionStore: {
                getSessionInfo: async () => ({
                  sessionId: 'sess-rw',
                  summary: 'test',
                  lastModified: 0,
                  cwd: dir,
                }),
                getSessionMessages: async () => stored,
                listSubagents: async () => [],
                getSubagentMessages: async () => [],
              },
            });
            const inbox = yield* Queue.unbounded<LiveSdkSourceCommand>();
            yield* source
              .connect(Stream.fromQueue(inbox), {
                model: null,
                effort: null,
                options: { approvalMode: 'auto' },
                effectiveOptions: { approvalMode: 'auto' },
                pendingOptions: {},
                plan: false,
                pendingPlan: null,
              })
              .pipe(Stream.runDrain, Effect.forkScoped);
            yield* Effect.sleep('25 millis');

            // Refused rewindFiles must roll back the pre-written sidecar.
            const refused = yield* Effect.flip(
              source.rewind!({ targetPromptId: 'u2', revertFiles: true }),
            );
            assert.equal(refused._tag, 'RewindRefused');
            if (refused._tag === 'RewindRefused') assert.equal(refused.reason, 'files_failed');
            assert.equal(readClaudeRewindPoint(rewindStatePath, 'sess-rw'), undefined);

            // Successful rewind passes held approvalMode directly into replacement startQuery (R5).
            rejectFiles = false;
            yield* source.rewind!({ targetPromptId: 'u2', revertFiles: false });
            assert.equal(seenOptions[1]?.permissionMode, 'auto');
            assert.equal(readClaudeRewindPoint(rewindStatePath, 'sess-rw'), 'a1');
          }),
        ),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
