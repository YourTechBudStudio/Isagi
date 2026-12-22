import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { ToolFault } from '@yourtechbudstudio/fluidcast-harness';
import { Cause, Deferred, Effect, Fiber, Queue, Stream } from 'effect';

import {
  RewindRefusedError,
  type LiveSdkSourceCommand,
  type LiveSdkSourceEvent,
} from '../../drivers/sdk/contract.js';
import { piSessionFolderName } from '../session-files.js';
import { listPiResumableSessions } from './resumable-sessions.js';
import {
  createPiRpcClient,
  type PiExtensionUiResponse,
  type PiRpcClient,
  type PiRpcEvent,
} from './rpc.js';
import {
  PI_SUBAGENT_ASYNC_PREFIX,
  PI_SUBAGENT_ASYNC_WIDGET_KEY,
  PI_SUBAGENT_INSPECT_PREFIX,
  PI_SUBAGENT_INSPECT_WIDGET_KEY,
} from './subagents.js';
import { piWorkerSource } from './worker.js';

interface FakePiRpcHarness {
  readonly rpc: PiRpcClient;
  readonly requests: Array<{
    readonly command: string;
    readonly params?: Readonly<Record<string, unknown>> | undefined;
  }>;
  readonly uiResponses: PiExtensionUiResponse[];
  readonly pushEvent: (event: PiRpcEvent) => void;
  readonly setHandler: (
    command: string,
    handler: (params?: Readonly<Record<string, unknown>>) => Effect.Effect<unknown, ToolFault>,
  ) => void;
}

function makeFakePiRpc(
  handlers: Record<
    string,
    (params?: Readonly<Record<string, unknown>>) => Effect.Effect<unknown, ToolFault>
  > = {},
): Effect.Effect<FakePiRpcHarness> {
  return Effect.gen(function* () {
    const eventQueue = yield* Queue.unbounded<PiRpcEvent, Cause.Done | ToolFault>();
    const exit = yield* Deferred.make<{
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
    }>();
    const requests: Array<{
      readonly command: string;
      readonly params?: Readonly<Record<string, unknown>> | undefined;
    }> = [];
    const uiResponses: PiExtensionUiResponse[] = [];
    const map = new Map(Object.entries(handlers));

    const rpc: PiRpcClient = {
      request: <T = unknown>(command: string, params?: Readonly<Record<string, unknown>>) => {
        requests.push({ command, params });
        const handler = map.get(command);
        if (handler) return handler(params) as Effect.Effect<T, ToolFault>;
        return Effect.succeed({} as T);
      },
      sendExtensionUiResponse: (response) =>
        Effect.sync(() => {
          uiResponses.push(response);
        }),
      events: Stream.fromQueue(eventQueue),
      exit,
      isExited: () => false,
      stderrTail: () => '',
    };

    return {
      rpc,
      requests,
      uiResponses,
      pushEvent: (event) => {
        Queue.offerUnsafe(eventQueue, event);
      },
      setHandler: (command, handler) => {
        map.set(command, handler);
      },
    };
  });
}

test('pre-connect interrupt on fresh never-prompted pane returns cleanly without hanging', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* makeFakePiRpc({
          get_state: () =>
            Effect.succeed({ sessionId: 'pi-fresh-1', model: { id: 'm1', provider: 'p' } }),
          get_available_models: () =>
            Effect.succeed({ models: [{ id: 'm1', provider: 'p', reasoning: false }] }),
          get_available_thinking_levels: () => Effect.succeed({ levels: ['off'] }),
          get_commands: () => Effect.succeed({ commands: [] }),
        });

        const source = yield* piWorkerSource({
          cwd: '/work/repo',
          executable: 'pi',
          environment: {},
          onQuotaObserved: () => Effect.void,
          rpc: fake.rpc,
        });

        // Pre-connect interrupt must return immediately without calling RPC abort
        yield* source.interrupt;
        assert.equal(
          fake.requests.some((r) => r.command === 'abort'),
          false,
        );

        const hs = yield* source.handshake;
        assert.deepEqual(hs.capabilities.optionGroups, []);
        assert.equal(hs.settings.model, 'p/m1');

        // setOption and setPlan fail with expected ToolFaults
        const optErr = yield* Effect.flip(source.setOption('agent', 'build'));
        assert.equal(optErr.reason, 'OptionUnavailable');
        const planErr = yield* Effect.flip(source.setPlan(true));
        assert.equal(planErr.reason, 'PlanUnsupported');
        const replyErr = yield* Effect.flip(source.messageSubagent('r1', 'hi'));
        assert.equal(replyErr.reason, 'SubagentReplyUnsupported');
      }),
    ),
  );
});

test('unified prompt delivery, editor interrupt explicit cancel, cancelActivePrompt suppression, and inspect-rpc direct widget interception', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* makeFakePiRpc({
          get_state: () =>
            Effect.succeed({
              sessionId: 'pi-live-1',
              model: { id: 'm1', provider: 'p', reasoning: true, contextWindow: 100000 },
              thinkingLevel: 'medium',
            }),
          get_available_models: () =>
            Effect.succeed({
              models: [{ id: 'm1', provider: 'p', reasoning: true, contextWindow: 100000 }],
            }),
          get_available_thinking_levels: () =>
            Effect.succeed({ levels: ['off', 'medium', 'high'] }),
          get_commands: () =>
            Effect.succeed({
              commands: [
                { name: 'subagents-inspect-rpc', description: 'Inspect', source: 'extension' },
                { name: 'skill:review', description: 'Review skill', source: 'skill' },
              ],
            }),
          get_entries: () =>
            Effect.succeed({
              entries: [
                {
                  id: 'e-u1',
                  parentId: null,
                  type: 'message',
                  message: { role: 'user', content: 'hello' },
                },
              ],
              leafId: 'e-u1',
            }),
          get_session_stats: () =>
            Effect.succeed({
              sessionId: 'pi-live-1',
              tokens: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, total: 120 },
              cost: 0.001,
              contextUsage: { tokens: 120, contextWindow: 100000, percent: 0.12 },
            }),
        });

        fake.setHandler('prompt', (params) => {
          const msg = String(params?.message ?? '');
          if (msg.startsWith('/subagents-inspect-rpc ')) {
            const parts = msg.split(' ');
            const reqId = parts[1]!;
            const asyncId = parts[2]!;
            fake.pushEvent({
              type: 'extension_ui_request',
              id: 'w-inspect',
              method: 'setWidget',
              widgetKey: PI_SUBAGENT_INSPECT_WIDGET_KEY,
              widgetLines: [
                `${PI_SUBAGENT_INSPECT_PREFIX}${JSON.stringify({
                  kind: 'pi-subagents.inspect-reply',
                  version: 1,
                  requestId: reqId,
                  asyncId,
                  messages: [
                    { role: 'assistant', content: [{ type: 'text', text: 'Sub-agent report' }] },
                  ],
                })}`,
              ],
            });
            return Effect.succeed({ disposition: 'handled' });
          }
          if (msg.startsWith('/subagents-stop ')) {
            return Effect.succeed({ disposition: 'handled' });
          }
          return Effect.succeed({
            disposition: params?.streamingBehavior === 'steer' ? 'queued' : 'started',
          });
        });

        const source = yield* piWorkerSource({
          cwd: '/work/repo',
          executable: 'pi',
          environment: {},
          onQuotaObserved: () => Effect.void,
          rpc: fake.rpc,
          graceDelayMs: 40,
        });

        const hs = yield* source.handshake;
        const inputQueue = yield* Queue.unbounded<LiveSdkSourceCommand>();
        const events: LiveSdkSourceEvent[] = [];

        const streamFiber = yield* source.connect(Stream.fromQueue(inputQueue), hs.settings).pipe(
          Stream.runForEach((ev) =>
            Effect.sync(() => {
              events.push(ev);
            }),
          ),
          Effect.forkScoped,
        );

        yield* Effect.sleep('20 millis');

        // Idle send omits streamingBehavior
        yield* Queue.offer(inputQueue, {
          id: 'cmd-1',
          prompt: 'hello',
          modifiers: [{ name: 'review' }],
          attachments: [],
          delivery: 'send',
        });
        yield* Effect.sleep('20 millis');
        const firstPrompt = fake.requests.find((r) => r.command === 'prompt');
        assert.equal(firstPrompt?.params?.message, '/skill:review hello');
        assert.equal(firstPrompt?.params?.streamingBehavior, undefined);

        // Start turn & open editor dialog -> interrupt explicitly cancels editor with { cancelled: true } + aborted
        fake.pushEvent({ type: 'agent_start' });
        fake.pushEvent({
          type: 'extension_ui_request',
          id: 'ed-1',
          method: 'editor',
          title: 'Edit notes',
          prefill: 'a\nb',
        });
        yield* Effect.sleep('20 millis');
        yield* source.interrupt;
        yield* Effect.sleep('20 millis');
        assert.deepEqual(fake.uiResponses[0], {
          type: 'extension_ui_response',
          id: 'ed-1',
          cancelled: true,
        });
        assert.equal(
          events.some(
            (e) =>
              e._tag === 'InteractionResolved' && e.requestId === 'ed-1' && e.outcome === 'aborted',
          ),
          true,
        );
        assert.equal(
          fake.requests.some((r) => r.command === 'abort'),
          true,
        );

        // cancelActivePrompt sends { cancelled: true } and suppresses duplicate InteractionResolved
        fake.pushEvent({
          type: 'extension_ui_request',
          id: 'cf-1',
          method: 'confirm',
          title: 'Continue?',
        });
        yield* Effect.sleep('20 millis');
        yield* source.cancelActivePrompt('cf-1');
        assert.deepEqual(fake.uiResponses[1], {
          type: 'extension_ui_response',
          id: 'cf-1',
          cancelled: true,
        });
        assert.equal(
          events.some((e) => e._tag === 'InteractionResolved' && e.requestId === 'cf-1'),
          false,
        );

        // Running async run -> stopSpawn dispatches /subagents-stop and inspect-rpc resolves directly
        fake.pushEvent({
          type: 'extension_ui_request',
          id: 'w-async',
          method: 'setWidget',
          widgetKey: PI_SUBAGENT_ASYNC_WIDGET_KEY,
          widgetLines: [
            `${PI_SUBAGENT_ASYNC_PREFIX}${JSON.stringify({
              kind: 'pi-subagents.async-status-snapshot',
              version: 1,
              generatedAt: 1000,
              runs: [{ id: 'run-42', state: 'running', label: 'Scout' }],
            })}`,
          ],
        });
        yield* Effect.sleep('20 millis');
        yield* source.stopSpawn('run-42');
        assert.equal(
          fake.requests.some(
            (r) => r.command === 'prompt' && r.params?.message === '/subagents-stop run-42',
          ),
          true,
        );

        const transcript = yield* source.readWorkflowAgentTranscript('run-42', 'run-42');
        assert.equal(transcript.length, 1);
        assert.equal(transcript[0]?._tag, 'text');
        if (transcript[0]?._tag === 'text') {
          assert.equal(transcript[0].text, 'Sub-agent report');
        }

        yield* Fiber.interrupt(streamFiber);
      }),
    ),
  );
});

test('Resume hydration projects restored async runs as stopped, and fork rewind handles non-first, turn-1 null, cancelled, and post-fork get_commands', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        let forkCallCount = 0;
        let getCommandsCalls = 0;

        const fake = yield* makeFakePiRpc({
          get_entries: () => {
            if (forkCallCount === 0) {
              return Effect.succeed({
                entries: [
                  {
                    id: 'u1',
                    parentId: null,
                    type: 'message',
                    message: { role: 'user', content: 'Turn 1' },
                  },
                  {
                    id: 'a1',
                    parentId: 'u1',
                    type: 'message',
                    message: {
                      role: 'assistant',
                      content: [{ type: 'toolCall', id: 'tc1', name: 'subagent', arguments: {} }],
                    },
                  },
                  {
                    id: 't1',
                    parentId: 'a1',
                    type: 'message',
                    message: {
                      role: 'toolResult',
                      toolCallId: 'tc1',
                      toolName: 'subagent',
                      content: [{ type: 'text', text: 'started' }],
                      details: { mode: 'workflow', asyncId: 'old-async' },
                    },
                  },
                  {
                    id: 'u2',
                    parentId: 't1',
                    type: 'message',
                    message: { role: 'user', content: 'Turn 2' },
                  },
                ],
                leafId: 'u2',
              });
            }
            if (forkCallCount === 1) {
              return Effect.succeed({
                entries: [
                  {
                    id: 'u1',
                    parentId: null,
                    type: 'message',
                    message: { role: 'user', content: 'Turn 1' },
                  },
                ],
                leafId: 'u1',
              });
            }
            return Effect.succeed({ entries: [], leafId: null });
          },
          get_state: () =>
            Effect.succeed({
              sessionId: forkCallCount === 0 ? 'orig-sess' : `fork-sess-${forkCallCount}`,
              model: { id: 'm1', provider: 'p', contextWindow: 100000 },
              thinkingLevel: 'off',
            }),
          get_commands: () => {
            getCommandsCalls += 1;
            return Effect.succeed({
              commands: [
                { name: 'subagents-inspect-rpc', description: 'Inspect', source: 'extension' },
              ],
            });
          },
          get_session_stats: () =>
            Effect.succeed({
              sessionId: 'orig-sess',
              tokens: { input: 50, output: 10, cacheRead: 0, cacheWrite: 0, total: 60 },
              cost: 0,
              contextUsage: { tokens: 60, contextWindow: 100000, percent: 0.06 },
            }),
          fork: (params) => {
            if (params?.entryId === 'cancelled-case') {
              return Effect.succeed({ cancelled: true });
            }
            forkCallCount += 1;
            return Effect.succeed({ cancelled: false, text: 'forked' });
          },
        });

        const source = yield* piWorkerSource({
          cwd: '/work/repo',
          executable: 'pi',
          environment: {},
          sessionId: 'orig-sess',
          onQuotaObserved: () => Effect.void,
          rpc: fake.rpc,
        });

        // Restored async run must be projected as `stopped`, never `running`
        assert.equal(source.initialSpawns.length, 1);
        assert.equal(source.initialSpawns[0]?.id, 'old-async');
        assert.equal(source.initialSpawns[0]?.status, 'stopped');
        assert.equal(source.initialSpawns[0]?.canStop, false);

        // previewRewind returns filesStatus: 'unsupported'
        const preview = yield* source.previewRewind!('u2');
        assert.deepEqual(preview, {
          canRewind: true,
          filesStatus: 'unsupported',
          files: null,
        });

        // Unknown target refuses with invalid_target
        const badTarget = yield* Effect.flip(source.previewRewind!('no-such-id'));
        assert.ok(badTarget instanceof RewindRefusedError);
        assert.equal(badTarget.reason, 'invalid_target');

        // Non-first rewind returns new sessionId and re-runs get_commands
        const beforeCmds = getCommandsCalls;
        const r1 = yield* source.rewind!({ targetPromptId: 'u2', revertFiles: false });
        assert.equal(r1.sessionId, 'fork-sess-1');
        assert.equal(r1.filesReverted, 0);
        assert.equal(getCommandsCalls, beforeCmds + 1);

        // Wait a tick for RewindCompleted action to settle in reducer
        yield* Effect.sleep('20 millis');

        // Turn-1 rewind returns sessionId: null (resetting conversation)
        const r2 = yield* source.rewind!({ targetPromptId: 'u1', revertFiles: false });
        assert.equal(r2.sessionId, null);
        assert.deepEqual(r2.history, []);
        assert.equal(r2.filesReverted, 0);
      }),
    ),
  );
});

test('listPiResumableSessions filters by cwd and messageCount > 0, keeps forks, and supports targetId', async () => {
  const root = mkdtempSync(join(tmpdir(), 'isagi-pi-resumable-'));
  try {
    const agentDir = join(root, 'pi-agent');
    const workDir = join(root, 'work');
    mkdirSync(workDir, { recursive: true });
    const dir = join(agentDir, 'sessions', piSessionFolderName(workDir));
    mkdirSync(dir, { recursive: true });

    const write = (name: string, lines: readonly Record<string, unknown>[]) =>
      writeFileSync(join(dir, name), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');

    // Empty header-only session -> excluded
    write('2026-12-18T10-00-00-000Z_empty-1.jsonl', [
      { type: 'session', id: 'empty-1', cwd: workDir, timestamp: '2026-12-18T10:00:00.000Z' },
    ]);
    // Wrong cwd -> excluded
    write('2026-12-18T10-01-00-000Z_other-1.jsonl', [
      { type: 'session', id: 'other-1', cwd: '/other/repo', timestamp: '2026-12-18T10:01:00.000Z' },
      {
        type: 'message',
        id: 'm1',
        timestamp: '2026-12-18T10:01:05.000Z',
        message: { role: 'user', content: 'hi' },
      },
    ]);
    // Forked session with messageCount > 0 -> included
    write('2026-12-18T10-02-00-000Z_fork-1.jsonl', [
      {
        type: 'session',
        id: 'fork-1',
        cwd: workDir,
        parentSession: '/some/parent.jsonl',
        timestamp: '2026-12-18T10:02:00.000Z',
      },
      {
        type: 'message',
        id: 'm1',
        timestamp: '2026-12-18T10:02:05.000Z',
        message: { role: 'user', content: 'Forked prompt' },
      },
    ]);

    const env = { PI_CODING_AGENT_DIR: agentDir };
    const list = await Effect.runPromise(
      listPiResumableSessions({ cwd: workDir, environment: env }),
    );
    assert.equal(list.length, 1);
    assert.equal(list[0]?.id, 'fork-1');
    assert.equal(list[0]?.title, 'Forked prompt');
    assert.equal(list[0]?.activeExternally, false);
    assert.equal(list[0]?.messageCount, 1);

    const byTarget = await Effect.runPromise(
      listPiResumableSessions({ cwd: workDir, environment: env, targetId: 'fork-1' }),
    );
    assert.equal(byTarget.length, 1);
    assert.equal(byTarget[0]?.id, 'fork-1');

    const missingTarget = await Effect.runPromise(
      listPiResumableSessions({ cwd: workDir, environment: env, targetId: 'does-not-exist' }),
    );
    assert.deepEqual(missingTarget, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('first-prompt rewind emits SessionStarted with forked sessionId on next prompt; fork failures map refusals vs PiRewindOutcomeUnknown', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        let mode: 'normal' | 'cancelled' | 'invalid' | 'timeout' | 'post_fork_fail' = 'normal';
        let postFork = false;

        const fake = yield* makeFakePiRpc({
          get_entries: () =>
            Effect.succeed(
              postFork
                ? { entries: [], leafId: null }
                : {
                    entries: [
                      {
                        id: 'u1',
                        parentId: null,
                        type: 'message',
                        message: { role: 'user', content: 'First prompt' },
                      },
                    ],
                    leafId: 'u1',
                  },
            ),
          get_state: () => {
            if (mode === 'post_fork_fail') {
              return Effect.fail(new ToolFault({ reason: 'PiRpcTimeout(get_state)' }));
            }
            return Effect.succeed({
              sessionId: postFork ? 'forked-empty-sess' : 'orig-sess',
              model: { id: 'm1', provider: 'p', contextWindow: 100000 },
              thinkingLevel: 'off',
            });
          },
          get_commands: () =>
            Effect.succeed({
              commands: [
                { name: 'subagents-inspect-rpc', description: 'Inspect', source: 'extension' },
              ],
            }),
          get_session_stats: () =>
            Effect.succeed({
              sessionId: 'orig-sess',
              tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 },
              cost: 0,
              contextUsage: { tokens: 15, contextWindow: 100000, percent: 0.015 },
            }),
          fork: () => {
            if (mode === 'cancelled') return Effect.succeed({ cancelled: true });
            if (mode === 'invalid') {
              return Effect.fail(new ToolFault({ reason: 'PiRpcError(fork): Entry not found' }));
            }
            if (mode === 'timeout') {
              return Effect.fail(new ToolFault({ reason: 'PiRpcTimeout(fork)' }));
            }
            postFork = true;
            return Effect.succeed({ cancelled: false });
          },
          prompt: () => Effect.succeed({ disposition: 'started' }),
        });

        const source = yield* piWorkerSource({
          cwd: '/work/repo',
          executable: 'pi',
          environment: {},
          sessionId: 'orig-sess',
          onQuotaObserved: () => Effect.void,
          rpc: fake.rpc,
        });

        const hs = yield* source.handshake;
        const inputQueue = yield* Queue.unbounded<LiveSdkSourceCommand>();
        const events: LiveSdkSourceEvent[] = [];
        const streamFiber = yield* source.connect(Stream.fromQueue(inputQueue), hs.settings).pipe(
          Stream.runForEach((ev) =>
            Effect.sync(() => {
              events.push(ev);
            }),
          ),
          Effect.forkScoped,
        );

        // 1. fork cancelled -> RewindRefusedError('provider_failed')
        mode = 'cancelled';
        const cancelledErr = yield* Effect.flip(
          source.rewind!({ targetPromptId: 'u1', revertFiles: false }),
        );
        assert.ok(cancelledErr instanceof RewindRefusedError);
        assert.equal(cancelledErr.reason, 'provider_failed');

        // 2. PiRpcError(fork) invalid entry -> RewindRefusedError('invalid_target')
        mode = 'invalid';
        const invalidErr = yield* Effect.flip(
          source.rewind!({ targetPromptId: 'u1', revertFiles: false }),
        );
        assert.ok(invalidErr instanceof RewindRefusedError);
        assert.equal(invalidErr.reason, 'invalid_target');

        // 3. PiRpcTimeout(fork) -> ToolFault('PiRewindOutcomeUnknown')
        mode = 'timeout';
        const timeoutErr = yield* Effect.flip(
          source.rewind!({ targetPromptId: 'u1', revertFiles: false }),
        );
        assert.ok(timeoutErr instanceof ToolFault);
        assert.equal(timeoutErr.reason, 'PiRewindOutcomeUnknown');

        // 4. Post-fork get_state failure -> ToolFault('PiRewindOutcomeUnknown')
        mode = 'post_fork_fail';
        const postFailErr = yield* Effect.flip(
          source.rewind!({ targetPromptId: 'u1', revertFiles: false }),
        );
        assert.ok(postFailErr instanceof ToolFault);
        assert.equal(postFailErr.reason, 'PiRewindOutcomeUnknown');

        // 5. Successful turn-1 rewind returns sessionId: null AND next prompt emits SessionStarted with forked ID
        postFork = false;
        mode = 'normal';
        const rewound = yield* source.rewind!({ targetPromptId: 'u1', revertFiles: false });
        assert.equal(rewound.sessionId, null);
        yield* Effect.sleep('20 millis');

        yield* Queue.offer(inputQueue, {
          id: 'after-fork-1',
          prompt: 'new first turn',
          modifiers: [],
          attachments: [],
          delivery: 'send',
        });
        yield* Effect.sleep('30 millis');
        const started = events.find((e) => e._tag === 'SessionStarted');
        assert.ok(started !== undefined && started._tag === 'SessionStarted');
        assert.equal(started.sessionId, 'forked-empty-sess');

        yield* Fiber.interrupt(streamFiber);
      }),
    ),
  );
});

test('rewind busy guards cover streaming, open dialog, active async runs, and pending inspect waiters', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* makeFakePiRpc({
          get_entries: () =>
            Effect.succeed({
              entries: [
                {
                  id: 'u1',
                  parentId: null,
                  type: 'message',
                  message: { role: 'user', content: 'hi' },
                },
              ],
              leafId: 'u1',
            }),
          get_state: () =>
            Effect.succeed({
              sessionId: 'guard-sess',
              model: { id: 'm1', provider: 'p', contextWindow: 100000 },
            }),
          get_commands: () =>
            Effect.succeed({
              commands: [
                { name: 'subagents-inspect-rpc', description: 'Inspect', source: 'extension' },
              ],
            }),
          get_session_stats: () =>
            Effect.succeed({
              sessionId: 'guard-sess',
              tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 },
              cost: 0,
              contextUsage: { tokens: 15, contextWindow: 100000, percent: 0.015 },
            }),
          prompt: () => Effect.succeed({ disposition: 'handled' }),
        });

        const source = yield* piWorkerSource({
          cwd: '/work/repo',
          executable: 'pi',
          environment: {},
          sessionId: 'guard-sess',
          onQuotaObserved: () => Effect.void,
          rpc: fake.rpc,
          inspectTimeoutMs: 120,
        });

        const hs = yield* source.handshake;
        const inputQueue = yield* Queue.unbounded<LiveSdkSourceCommand>();
        const streamFiber = yield* source
          .connect(Stream.fromQueue(inputQueue), hs.settings)
          .pipe(Stream.runDrain, Effect.forkScoped);

        // 1. Busy guard: streaming
        fake.pushEvent({ type: 'agent_start' });
        yield* Effect.sleep('20 millis');
        const errStream = yield* Effect.flip(
          source.rewind!({ targetPromptId: 'u1', revertFiles: false }),
        );
        assert.ok(errStream instanceof RewindRefusedError);
        assert.equal(errStream.reason, 'busy');
        fake.pushEvent({ type: 'agent_settled', aborted: false });
        yield* Effect.sleep('20 millis');

        // 2. Busy guard: open dialog
        fake.pushEvent({
          type: 'extension_ui_request',
          id: 'dlg-guard',
          method: 'confirm',
          title: 'Wait',
        });
        yield* Effect.sleep('20 millis');
        const errDlg = yield* Effect.flip(
          source.rewind!({ targetPromptId: 'u1', revertFiles: false }),
        );
        assert.ok(errDlg instanceof RewindRefusedError);
        assert.equal(errDlg.reason, 'busy');
        yield* source.cancelActivePrompt('dlg-guard');

        // 3. Busy guard: active async run
        fake.pushEvent({
          type: 'extension_ui_request',
          id: 'w-guard',
          method: 'setWidget',
          widgetKey: PI_SUBAGENT_ASYNC_WIDGET_KEY,
          widgetLines: [
            `${PI_SUBAGENT_ASYNC_PREFIX}${JSON.stringify({
              kind: 'pi-subagents.async-status-snapshot',
              version: 1,
              generatedAt: 1000,
              runs: [{ id: 'run-guard', state: 'running', label: 'Scout' }],
            })}`,
          ],
        });
        yield* Effect.sleep('20 millis');
        const errAsync = yield* Effect.flip(
          source.rewind!({ targetPromptId: 'u1', revertFiles: false }),
        );
        assert.ok(errAsync instanceof RewindRefusedError);
        assert.equal(errAsync.reason, 'busy');
        fake.pushEvent({
          type: 'extension_ui_request',
          id: 'w-guard-done',
          method: 'setWidget',
          widgetKey: PI_SUBAGENT_ASYNC_WIDGET_KEY,
          widgetLines: [
            `${PI_SUBAGENT_ASYNC_PREFIX}${JSON.stringify({
              kind: 'pi-subagents.async-status-snapshot',
              version: 1,
              generatedAt: 1001,
              runs: [{ id: 'run-guard', state: 'complete', label: 'Scout' }],
            })}`,
          ],
        });
        yield* Effect.sleep('20 millis');

        // 4. Busy guard: pending inspect waiter (also verifies inspect timeout cleanup)
        const inspectFiber = yield* source
          .readWorkflowAgentTranscript('run-guard', 'run-guard')
          .pipe(Effect.flip, Effect.forkScoped);
        yield* Effect.sleep('20 millis');
        const errInspect = yield* Effect.flip(
          source.rewind!({ targetPromptId: 'u1', revertFiles: false }),
        );
        assert.ok(errInspect instanceof RewindRefusedError);
        assert.equal(errInspect.reason, 'busy');
        const inspectFault = yield* Fiber.join(inspectFiber);
        assert.equal(inspectFault.reason, 'WorkflowTranscriptUnavailable');

        yield* Fiber.interrupt(streamFiber);
      }),
    ),
  );
});

test('live prompt-to-entry linking, steer while busy, dialog timeout cleanup, and worker grace fiber settlement', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        let entriesCall = 0;
        const fake = yield* makeFakePiRpc({
          get_state: () =>
            Effect.succeed({
              sessionId: 'live-link-sess',
              model: { id: 'm1', provider: 'p', contextWindow: 100000 },
            }),
          get_available_models: () =>
            Effect.succeed({ models: [{ id: 'm1', provider: 'p', contextWindow: 100000 }] }),
          get_available_thinking_levels: () => Effect.succeed({ levels: ['off'] }),
          get_commands: () =>
            Effect.succeed({
              commands: [
                { name: 'subagents-inspect-rpc', description: 'Inspect', source: 'extension' },
              ],
            }),
          get_entries: () => {
            entriesCall += 1;
            return Effect.succeed(
              entriesCall === 1
                ? {
                    entries: [
                      {
                        id: 'entry-u1',
                        parentId: null,
                        type: 'message',
                        message: { role: 'user', content: 'turn 1' },
                      },
                    ],
                    leafId: 'entry-u1',
                  }
                : {
                    entries: [
                      {
                        id: 'entry-u1',
                        parentId: null,
                        type: 'message',
                        message: { role: 'user', content: 'turn 1' },
                      },
                      {
                        id: 'entry-steer',
                        parentId: 'entry-u1',
                        type: 'message',
                        message: { role: 'user', content: 'steer msg' },
                      },
                    ],
                    leafId: 'entry-steer',
                  },
            );
          },
          get_session_stats: () =>
            Effect.succeed({
              sessionId: 'live-link-sess',
              tokens: { input: 20, output: 10, cacheRead: 0, cacheWrite: 0, total: 30 },
              cost: 0,
              contextUsage: { tokens: 30, contextWindow: 100000, percent: 0.03 },
            }),
          prompt: (params) =>
            Effect.succeed({
              disposition: params?.streamingBehavior === 'steer' ? 'queued' : 'started',
            }),
        });

        const source = yield* piWorkerSource({
          cwd: '/work/repo',
          executable: 'pi',
          environment: {},
          onQuotaObserved: () => Effect.void,
          rpc: fake.rpc,
          graceDelayMs: 30,
        });

        const hs = yield* source.handshake;
        const inputQueue = yield* Queue.unbounded<LiveSdkSourceCommand>();
        const events: LiveSdkSourceEvent[] = [];
        const streamFiber = yield* source.connect(Stream.fromQueue(inputQueue), hs.settings).pipe(
          Stream.runForEach((ev) =>
            Effect.sync(() => {
              events.push(ev);
            }),
          ),
          Effect.forkScoped,
        );
        yield* Effect.sleep('20 millis');

        // Send turn-opening prompt -> user message_end binds cmd-u1 -> entry-u1
        yield* Queue.offer(inputQueue, {
          id: 'cmd-u1',
          prompt: 'turn 1',
          modifiers: [],
          attachments: [],
          delivery: 'send',
        });
        yield* Effect.sleep('20 millis');
        fake.pushEvent({ type: 'agent_start' });
        fake.pushEvent({ type: 'message_end', message: { role: 'user', content: 'turn 1' } });
        yield* Effect.sleep('30 millis');

        // Steer while busy sends streamingBehavior: 'steer' and stays ineligible for rewind
        yield* Queue.offer(inputQueue, {
          id: 'cmd-steer',
          prompt: 'steer msg',
          modifiers: [],
          attachments: [],
          delivery: 'steer',
        });
        yield* Effect.sleep('20 millis');
        const steerReq = fake.requests.filter((r) => r.command === 'prompt')[1];
        assert.equal(steerReq?.params?.streamingBehavior, 'steer');
        fake.pushEvent({ type: 'message_end', message: { role: 'user', content: 'steer msg' } });
        yield* Effect.sleep('20 millis');

        // Async sub-agent starts, agent_settled holds, terminal snapshot triggers grace fiber -> settles after 30 ms
        fake.pushEvent({
          type: 'tool_execution_end',
          toolCallId: 'tc-a',
          toolName: 'subagent',
          isError: false,
          result: { content: [], details: { mode: 'workflow', asyncId: 'run-g', label: 'G' } },
        });
        fake.pushEvent({ type: 'agent_settled', aborted: false });
        yield* Effect.sleep('20 millis');
        assert.equal(
          events.some((e) => e._tag === 'Settled'),
          false,
        );

        fake.pushEvent({
          type: 'extension_ui_request',
          id: 'w-g-done',
          method: 'setWidget',
          widgetKey: PI_SUBAGENT_ASYNC_WIDGET_KEY,
          widgetLines: [
            `${PI_SUBAGENT_ASYNC_PREFIX}${JSON.stringify({
              kind: 'pi-subagents.async-status-snapshot',
              version: 1,
              generatedAt: 2000,
              runs: [{ id: 'run-g', state: 'complete', label: 'G', endedAt: 2000 }],
            })}`,
          ],
        });
        yield* Effect.sleep('80 millis');
        assert.equal(
          events.some((e) => e._tag === 'Settled'),
          true,
        );

        // Now idle: previewRewind succeeds for live-linked cmd-u1 and refuses cmd-steer
        const previewOk = yield* source.previewRewind!('cmd-u1');
        assert.equal(previewOk.filesStatus, 'unsupported');
        const previewSteer = yield* Effect.flip(source.previewRewind!('cmd-steer'));
        assert.ok(previewSteer instanceof RewindRefusedError);
        assert.equal(previewSteer.reason, 'invalid_target');

        // Dialog timeout + 500ms auto-cleanup emits InteractionResolved('cancelled')
        fake.pushEvent({
          type: 'extension_ui_request',
          id: 'dlg-timeout',
          method: 'confirm',
          title: 'Auto timeout',
          timeout: 20,
        });
        yield* Effect.sleep('600 millis');
        assert.equal(
          events.some(
            (e) =>
              e._tag === 'InteractionResolved' &&
              e.requestId === 'dlg-timeout' &&
              e.outcome === 'cancelled',
          ),
          true,
        );

        yield* Fiber.interrupt(streamFiber);
      }),
    ),
  );
});

test('Pi worker: compact RPC disables the default timeout and settles after compaction_end', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const lineQueue = yield* Queue.unbounded<string, Cause.Done>();
        const exitDeferred = yield* Deferred.make<{
          readonly code: number | null;
          readonly signal: NodeJS.Signals | null;
        }>();

        const proc = {
          lines: Stream.fromQueue(lineQueue),
          endStdin: Effect.void,
          writeLine: (line: string) =>
            Effect.sync(() => {
              const parsed = JSON.parse(line) as { readonly id?: string; readonly type?: string };
              const id = parsed.id;
              if (parsed.type === 'get_available_models') {
                Queue.offerUnsafe(
                  lineQueue,
                  JSON.stringify({
                    type: 'response',
                    id,
                    command: 'get_available_models',
                    success: true,
                    data: { models: [] },
                  }),
                );
              } else if (parsed.type === 'get_state') {
                Queue.offerUnsafe(
                  lineQueue,
                  JSON.stringify({
                    type: 'response',
                    id,
                    command: 'get_state',
                    success: true,
                    data: { sessionId: 'pi-slow-cmp' },
                  }),
                );
              } else if (parsed.type === 'get_session_stats') {
                Queue.offerUnsafe(
                  lineQueue,
                  JSON.stringify({
                    type: 'response',
                    id,
                    command: 'get_session_stats',
                    success: true,
                    data: {
                      sessionId: 'pi-slow-cmp',
                      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                      cost: 0,
                      contextUsage: { tokens: null, contextWindow: 100000, percent: null },
                    },
                  }),
                );
              } else if (parsed.type === 'compact') {
                Queue.offerUnsafe(
                  lineQueue,
                  JSON.stringify({ type: 'compaction_start', reason: 'manual' }),
                );
                // Respond AFTER the 40ms defaultTimeoutMs to verify timeout is disabled for compact.
                setTimeout(() => {
                  Queue.offerUnsafe(
                    lineQueue,
                    JSON.stringify({ type: 'compaction_end', reason: 'manual', aborted: false }),
                  );
                  Queue.offerUnsafe(
                    lineQueue,
                    JSON.stringify({
                      type: 'response',
                      id,
                      command: 'compact',
                      success: true,
                      data: { summary: 'done', firstKeptEntryId: 'e1', tokensBefore: 5000 },
                    }),
                  );
                }, 80);
              }
            }),
          exit: exitDeferred,
          isExited: () => false,
          stderrTail: () => '',
        };

        const rpc = yield* createPiRpcClient(proc, { defaultTimeoutMs: 40 });
        const source = yield* piWorkerSource({
          cwd: '/work/repo',
          executable: 'pi',
          environment: {},
          onQuotaObserved: () => Effect.void,
          rpc,
        });

        const hs = yield* source.handshake;
        const inputQueue = yield* Queue.unbounded<LiveSdkSourceCommand>();
        const events: LiveSdkSourceEvent[] = [];
        const streamFiber = yield* source.connect(Stream.fromQueue(inputQueue), hs.settings).pipe(
          Stream.runForEach((ev) =>
            Effect.sync(() => {
              events.push(ev);
            }),
          ),
          Effect.forkScoped,
        );

        yield* Effect.sleep('20 millis');
        yield* Queue.offer(inputQueue, {
          kind: 'compact',
          id: 'cmp-slow',
          instructions: 'keep tests',
        });
        for (let i = 0; i < 40; i++) {
          if (events.some((e) => e._tag === 'Settled')) break;
          yield* Effect.sleep('15 millis');
        }

        assert.equal(
          events.some((e) => e._tag === 'Notice'),
          false,
        );
        assert.equal(
          events.some(
            (e) =>
              e._tag === 'Entry' &&
              e.entry._tag === 'status' &&
              e.entry.text === 'Context compacted.',
          ),
          true,
        );
        assert.equal(
          events.some((e) => e._tag === 'Settled'),
          true,
        );

        yield* Fiber.interrupt(streamFiber);
      }),
    ),
  );
});
