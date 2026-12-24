import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import { Effect, Fiber, Queue, Stream } from 'effect';

import {
  COMPACTION_NOTICE_CODES,
  type LiveSdkSourceCommand,
  type LiveSdkSourceEvent,
} from '../../drivers/sdk/index.js';
import { makeFakeAcpPeer } from './acp-testing.js';
import { alignAntigravityReplayWithSteps } from './compaction-align.js';
import { initialTurnState, step } from './fluidcast-turn.js';
import { antigravityWorkerSource } from './fluidcast-worker.js';

const sessionId = 'd5241f2a-19da-4647-b8a9-f8ee6006eb3d';

function writeTranscriptSteps(brainRoot: string, convId: string, steps: readonly unknown[]): void {
  const dir = join(
    brainRoot,
    '.gemini',
    'antigravity-cli',
    'brain',
    convId,
    '.system_generated',
    'logs',
  );
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'transcript.jsonl'),
    `${steps.map((s) => JSON.stringify(s)).join('\n')}\n`,
    'utf8',
  );
}

describe('Antigravity live compaction, context usage, and parity (Phase 2)', () => {
  test('usage_update sets mayCompactSooner: true, groups: null, and maps 0 used to null', () => {
    const s0 = initialTurnState({ rootSessionId: 'ses-1' });

    const [s1, evs0] = step(s0, {
      _tag: 'Update',
      update: { kind: 'usage_update', used: 0, size: 1_048_576 },
    });
    const ctx0 = evs0.find((e) => e._tag === 'ContextUpdated');
    assert.ok(ctx0 && ctx0._tag === 'ContextUpdated');
    assert.equal(ctx0.context.usedTokens, null);
    assert.equal(ctx0.context.percentage, null);
    assert.equal(ctx0.context.maxTokens, 1_048_576);
    assert.equal(ctx0.context.groups, null);
    assert.equal(ctx0.context.mayCompactSooner, true);

    const [, evs1] = step(s1, {
      _tag: 'Update',
      update: { kind: 'usage_update', used: 12_695, size: 1_048_576 },
    });
    const ctx1 = evs1.find((e) => e._tag === 'ContextUpdated');
    assert.ok(ctx1 && ctx1._tag === 'ContextUpdated');
    assert.equal(ctx1.context.usedTokens, 12_695);
    assert.equal(ctx1.context.estimated, false);
    assert.equal(ctx1.context.groups, null);
    assert.equal(ctx1.context.autoCompactAtTokens, null);
    assert.equal(ctx1.context.mayCompactSooner, true);
  });

  test('worker live /compact with new CHECKPOINT matches restored checkpoint-<n> id, suppresses stale usage, and updates after as estimated input+cache on next turn', async () => {
    const brainRoot = mkdtempSync(join(tmpdir(), 'agy-compact-live-'));
    try {
      const initialSteps = [
        {
          step_index: 1,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: '2026-12-23T07:00:00Z',
          content: '<USER_REQUEST>\nHello\n</USER_REQUEST>',
        },
        {
          step_index: 2,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-23T07:00:05Z',
          input_tokens: 10_000,
          cache_read_tokens: 28_000,
          output_tokens: 150,
          content: 'Hi there.',
        },
      ];
      writeTranscriptSteps(brainRoot, sessionId, initialSteps);

      const checkpointStep = {
        step_index: 4,
        source: 'SYSTEM',
        type: 'CHECKPOINT',
        status: 'DONE',
        created_at: '2026-12-23T07:01:00Z',
        input_tokens: 9_066,
        cache_read_tokens: 30_000,
        output_tokens: 350,
        content: '# Resuming from a compaction',
      };
      const postCompactPlannerStep = {
        step_index: 6,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-23T07:02:00Z',
        input_tokens: 2_695,
        cache_read_tokens: 10_000,
        output_tokens: 505,
        content: 'Next answer.',
      };

      let promptCount = 0;
      const openTransport = () =>
        Effect.gen(function* () {
          const peer = yield* makeFakeAcpPeer;
          peer.on('initialize', (req) =>
            peer.reply(req.id, {
              protocolVersion: 1,
              agentCapabilities: {
                loadSession: true,
                sessionCapabilities: { resume: {}, fork: {} },
              },
            }),
          );
          peer.on('session/new', (req) => peer.reply(req.id, { sessionId }));
          peer.on('session/list', (req) =>
            peer.reply(req.id, { sessions: [{ sessionId, cwd: '/repo' }] }),
          );
          peer.on('session/load', (req) => peer.reply(req.id, { sessionId }));
          peer.on('session/resume', (req) => peer.reply(req.id, { sessionId }));
          peer.on('session/set_config_option', (req) => peer.reply(req.id, { configOptions: [] }));
          peer.on('session/prompt', (req) =>
            Effect.gen(function* () {
              promptCount += 1;
              if (promptCount === 1) {
                // Live /compact: agy writes CHECKPOINT and emits a stale summarising usage_update (39,495)
                writeTranscriptSteps(brainRoot, sessionId, [
                  ...initialSteps,
                  {
                    step_index: 3,
                    source: 'USER_EXPLICIT',
                    type: 'USER_INPUT',
                    status: 'DONE',
                    created_at: '2026-12-23T07:01:00Z',
                    content: '<USER_REQUEST>\n/compact\n</USER_REQUEST>',
                  },
                  checkpointStep,
                ]);
                yield* peer.update(sessionId, {
                  sessionUpdate: 'usage_update',
                  used: 39_495,
                  size: 1_048_576,
                });
                yield* peer.reply(req.id, { stopReason: 'end_turn' });
              } else {
                // Next real turn: writes PLANNER_RESPONSE (input 2,695 + cache 10,000 = 12,695; total used 13,200)
                writeTranscriptSteps(brainRoot, sessionId, [
                  ...initialSteps,
                  {
                    step_index: 3,
                    source: 'USER_EXPLICIT',
                    type: 'USER_INPUT',
                    status: 'DONE',
                    created_at: '2026-12-23T07:01:00Z',
                    content: '<USER_REQUEST>\n/compact\n</USER_REQUEST>',
                  },
                  checkpointStep,
                  {
                    step_index: 5,
                    source: 'USER_EXPLICIT',
                    type: 'USER_INPUT',
                    status: 'DONE',
                    created_at: '2026-12-23T07:02:00Z',
                    content: '<USER_REQUEST>\nFollow up\n</USER_REQUEST>',
                  },
                  postCompactPlannerStep,
                ]);
                yield* peer.update(sessionId, {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'Next answer.' },
                });
                yield* peer.update(sessionId, {
                  sessionUpdate: 'usage_update',
                  used: 13_200,
                  size: 1_048_576,
                });
                yield* peer.reply(req.id, { stopReason: 'end_turn' });
              }
            }),
          );
          return peer.transport;
        });

      const collected = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const source = yield* antigravityWorkerSource({
              cwd: '/repo',
              brainRoot,
              sessionId,
              openTransport,
              listModelsTsv: () => Effect.succeed(''),
              timing: { graceMs: 5, upstreamRetryMs: 5, commandSilenceMs: 1000 },
            });
            const hs = yield* source.handshake;
            const commands = yield* Queue.unbounded<LiveSdkSourceCommand>();
            const events: LiveSdkSourceEvent[] = [];
            let settledCount = 0;
            const fiber = yield* source.connect(Stream.fromQueue(commands), hs.settings).pipe(
              Stream.runForEach((ev) =>
                Effect.sync(() => {
                  events.push(ev);
                  if (ev._tag === 'Settled') settledCount += 1;
                }),
              ),
              Effect.forkScoped,
            );

            yield* Effect.sleep('40 millis');
            yield* Queue.offer(commands, { kind: 'compact', id: 'cmp-live-1' });
            for (let i = 0; i < 60; i += 1) {
              if (settledCount >= 1) break;
              yield* Effect.sleep('15 millis');
            }
            yield* Queue.offer(commands, {
              id: 'p-next',
              prompt: 'Follow up',
              modifiers: [],
              attachments: [],
              delivery: 'send',
            });
            for (let i = 0; i < 60; i += 1) {
              if (settledCount >= 2) break;
              yield* Effect.sleep('15 millis');
            }
            yield* Fiber.interrupt(fiber);
            return events;
          }),
        ),
      );

      // 1. Live compaction entry id matches restored alignment id (`checkpoint-4`)
      const cmpEv = collected.find(
        (e): e is Extract<LiveSdkSourceEvent, { _tag: 'Entry' }> =>
          e._tag === 'Entry' && e.entry._tag === 'compaction',
      );
      assert.ok(cmpEv && cmpEv.entry._tag === 'compaction');
      assert.equal(cmpEv.entry.id, 'checkpoint-4');
      assert.equal(cmpEv.entry.before?.tokens, 39_066);
      assert.equal(cmpEv.entry.after, null);

      // 2. Stale summarising usage_update (39,495) was suppressed to usedTokens: null
      const ctxEvents = collected.filter(
        (e): e is Extract<LiveSdkSourceEvent, { _tag: 'ContextUpdated' }> =>
          e._tag === 'ContextUpdated',
      );
      assert.equal(
        ctxEvents.some((c) => c.context.usedTokens === 39_495),
        false,
      );
      assert.ok(ctxEvents.some((c) => c.context.usedTokens === null));

      // 3. CompactionUpdated on next turn uses estimated: true and PLANNER_RESPONSE input+cache (12,695)
      const updated = collected.find(
        (e): e is Extract<LiveSdkSourceEvent, { _tag: 'CompactionUpdated' }> =>
          e._tag === 'CompactionUpdated',
      );
      assert.ok(updated);
      assert.equal(updated.compaction.id, 'checkpoint-4');
      assert.equal(updated.compaction.after?.tokens, 12_695);
      assert.equal(updated.compaction.after?.estimated, true);

      // 4. Verify exact parity with restored alignment
      const aligned = alignAntigravityReplayWithSteps(
        [
          { kind: 'user_message_chunk', text: 'Hello' },
          { kind: 'agent_message_chunk', messageId: 'step-2', text: 'Hi there.' },
          { kind: 'user_message_chunk', text: '/compact' },
          { kind: 'user_message_chunk', text: 'Follow up' },
          { kind: 'agent_message_chunk', messageId: 'step-6', text: 'Next answer.' },
        ] as never,
        [
          {
            stepIndex: 1,
            type: 'USER_INPUT',
            status: 'DONE',
            content: '<USER_REQUEST>\nHello\n</USER_REQUEST>',
            createdAt: null,
            inputTokens: null,
            cacheReadTokens: null,
            outputTokens: null,
          },
          {
            stepIndex: 2,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            content: 'Hi there.',
            createdAt: null,
            inputTokens: 10_000,
            cacheReadTokens: 28_000,
            outputTokens: 150,
          },
          {
            stepIndex: 3,
            type: 'USER_INPUT',
            status: 'DONE',
            content: '<USER_REQUEST>\n/compact\n</USER_REQUEST>',
            createdAt: null,
            inputTokens: null,
            cacheReadTokens: null,
            outputTokens: null,
          },
          {
            stepIndex: 4,
            type: 'CHECKPOINT',
            status: 'DONE',
            content: '# Resuming',
            createdAt: null,
            inputTokens: 9_066,
            cacheReadTokens: 30_000,
            outputTokens: 350,
          },
          {
            stepIndex: 5,
            type: 'USER_INPUT',
            status: 'DONE',
            content: '<USER_REQUEST>\nFollow up\n</USER_REQUEST>',
            createdAt: null,
            inputTokens: null,
            cacheReadTokens: null,
            outputTokens: null,
          },
          {
            stepIndex: 6,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            content: 'Next answer.',
            createdAt: null,
            inputTokens: 2_695,
            cacheReadTokens: 10_000,
            outputTokens: 505,
          },
        ] as never,
      );
      assert.equal(aligned.status, 'aligned');
      if (aligned.status === 'aligned') {
        const restoredCmp = aligned.segments.find((s) => s.kind === 'compaction');
        assert.ok(restoredCmp && restoredCmp.kind === 'compaction');
        assert.equal(restoredCmp.entry.id, updated.compaction.id);
        assert.equal(restoredCmp.entry.after?.tokens, updated.compaction.after?.tokens);
        assert.equal(restoredCmp.entry.after?.estimated, updated.compaction.after?.estimated);
      }
    } finally {
      rmSync(brainRoot, { recursive: true, force: true });
    }
  });

  test('worker handles cancelled /compact, end_turn without CHECKPOINT, rejected /compact, and attach ending on compaction', async () => {
    const runUnsuccessful = async (mode: 'cancelled' | 'no_checkpoint' | 'rejected') => {
      const brainRoot = mkdtempSync(join(tmpdir(), `agy-cmp-${mode}-`));
      try {
        writeTranscriptSteps(brainRoot, sessionId, [
          {
            step_index: 1,
            source: 'USER_EXPLICIT',
            type: 'USER_INPUT',
            status: 'DONE',
            created_at: '2026-12-23T07:00:00Z',
            content: '<USER_REQUEST>\nHello\n</USER_REQUEST>',
          },
        ]);
        const openTransport = () =>
          Effect.gen(function* () {
            const peer = yield* makeFakeAcpPeer;
            peer.on('initialize', (req) =>
              peer.reply(req.id, {
                protocolVersion: 1,
                agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
              }),
            );
            peer.on('session/list', (req) =>
              peer.reply(req.id, { sessions: [{ sessionId, cwd: '/repo' }] }),
            );
            peer.on('session/load', (req) => peer.reply(req.id, { sessionId }));
            peer.on('session/resume', (req) => peer.reply(req.id, { sessionId }));
            peer.on('session/set_config_option', (req) =>
              peer.reply(req.id, { configOptions: [] }),
            );
            peer.on('session/prompt', (req) =>
              mode === 'rejected'
                ? peer.fail(req.id, -32603, 'ACP error')
                : peer.reply(req.id, {
                    stopReason: mode === 'cancelled' ? 'cancelled' : 'end_turn',
                  }),
            );
            return peer.transport;
          });

        return await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const source = yield* antigravityWorkerSource({
                cwd: '/repo',
                brainRoot,
                sessionId,
                openTransport,
                listModelsTsv: () => Effect.succeed(''),
                timing: { graceMs: 5, upstreamRetryMs: 5, commandSilenceMs: 1000 },
              });
              const hs = yield* source.handshake;
              const commands = yield* Queue.unbounded<LiveSdkSourceCommand>();
              const events: LiveSdkSourceEvent[] = [];
              let settled = false;
              const fiber = yield* source.connect(Stream.fromQueue(commands), hs.settings).pipe(
                Stream.runForEach((ev) =>
                  Effect.sync(() => {
                    events.push(ev);
                    if (ev._tag === 'Settled') settled = true;
                  }),
                ),
                Effect.forkScoped,
              );
              yield* Effect.sleep('40 millis');
              yield* Queue.offer(commands, { kind: 'compact', id: `cmp-${mode}` });
              for (let i = 0; i < 60; i += 1) {
                if (settled) break;
                yield* Effect.sleep('15 millis');
              }
              yield* Fiber.interrupt(fiber);
              return events;
            }),
          ),
        );
      } finally {
        rmSync(brainRoot, { recursive: true, force: true });
      }
    };

    const cancelled = await runUnsuccessful('cancelled');
    assert.equal(
      cancelled.some((e) => e._tag === 'Entry' && e.entry._tag === 'compaction'),
      false,
    );
    const cancelledNotices = cancelled.filter((e) => e._tag === 'Notice');
    assert.equal(cancelledNotices.length, 1);
    assert.equal(
      cancelledNotices[0]?._tag === 'Notice' && cancelledNotices[0].code,
      COMPACTION_NOTICE_CODES.interrupted,
    );
    assert.ok(
      cancelled.some(
        (e) =>
          e._tag === 'Entry' && e.entry._tag === 'turnEnd' && e.entry.outcome === 'interrupted',
      ),
    );

    const noCheckpoint = await runUnsuccessful('no_checkpoint');
    assert.equal(
      noCheckpoint.some((e) => e._tag === 'Entry' && e.entry._tag === 'compaction'),
      false,
    );
    const noCpNotices = noCheckpoint.filter((e) => e._tag === 'Notice');
    assert.equal(noCpNotices.length, 1);
    assert.equal(
      noCpNotices[0]?._tag === 'Notice' && noCpNotices[0].code,
      COMPACTION_NOTICE_CODES.failed,
    );
    assert.ok(
      noCheckpoint.some(
        (e) => e._tag === 'Entry' && e.entry._tag === 'turnEnd' && e.entry.outcome === 'error',
      ),
    );

    const rejected = await runUnsuccessful('rejected');
    assert.equal(
      rejected.some((e) => e._tag === 'Entry' && e.entry._tag === 'compaction'),
      false,
    );
    const rejNotices = rejected.filter((e) => e._tag === 'Notice');
    assert.equal(rejNotices.length, 1);
    assert.equal(
      rejNotices[0]?._tag === 'Notice' && rejNotices[0].code,
      COMPACTION_NOTICE_CODES.failed,
    );

    // Attach ending on a compaction suppresses stale initial usage_update to usedTokens: null
    const attachRoot = mkdtempSync(join(tmpdir(), 'agy-attach-cmp-'));
    try {
      writeTranscriptSteps(attachRoot, sessionId, [
        {
          step_index: 1,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: '2026-12-23T07:00:00Z',
          content: '<USER_REQUEST>\nHello\n</USER_REQUEST>',
        },
        {
          step_index: 2,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: '2026-12-23T07:01:00Z',
          content: '<USER_REQUEST>\n/compact\n</USER_REQUEST>',
        },
        {
          step_index: 3,
          source: 'SYSTEM',
          type: 'CHECKPOINT',
          status: 'DONE',
          created_at: '2026-12-23T07:01:05Z',
          input_tokens: 10_000,
          cache_read_tokens: 3_000,
          output_tokens: 300,
          content: '# Resuming',
        },
      ]);
      const openAttach = () =>
        Effect.gen(function* () {
          const peer = yield* makeFakeAcpPeer;
          peer.on('initialize', (req) =>
            peer.reply(req.id, {
              protocolVersion: 1,
              agentCapabilities: {
                loadSession: true,
                sessionCapabilities: { resume: {}, fork: {} },
              },
            }),
          );
          peer.on('session/list', (req) =>
            peer.reply(req.id, { sessions: [{ sessionId, cwd: '/repo' }] }),
          );
          peer.on('session/load', (req) =>
            Effect.gen(function* () {
              yield* peer.update(sessionId, {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: 'Hello' },
              });
              yield* peer.update(sessionId, {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: '/compact' },
              });
              yield* peer.reply(req.id, { sessionId });
              yield* peer.update(sessionId, {
                sessionUpdate: 'usage_update',
                used: 13_416,
                size: 1_048_576,
              });
            }),
          );
          peer.on('session/resume', (req) => peer.reply(req.id, { sessionId }));
          peer.on('session/set_config_option', (req) => peer.reply(req.id, { configOptions: [] }));
          return peer.transport;
        });

      const attachEvents = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const source = yield* antigravityWorkerSource({
              cwd: '/repo',
              brainRoot: attachRoot,
              sessionId,
              openTransport: openAttach,
              listModelsTsv: () => Effect.succeed(''),
            });
            const hs = yield* source.handshake;
            const commands = yield* Queue.unbounded<LiveSdkSourceCommand>();
            const events: LiveSdkSourceEvent[] = [];
            const fiber = yield* source.connect(Stream.fromQueue(commands), hs.settings).pipe(
              Stream.runForEach((ev) =>
                Effect.sync(() => {
                  events.push(ev);
                }),
              ),
              Effect.forkScoped,
            );
            yield* Effect.sleep('60 millis');
            yield* Fiber.interrupt(fiber);
            return events;
          }),
        ),
      );
      const attachCtx = attachEvents.find((e) => e._tag === 'ContextUpdated');
      assert.ok(attachCtx && attachCtx._tag === 'ContextUpdated');
      assert.equal(attachCtx.context.usedTokens, null);
      assert.equal(attachCtx.context.percentage, null);
    } finally {
      rmSync(attachRoot, { recursive: true, force: true });
    }
  });

  test('worker detects automatic mid-turn CHECKPOINT on usage_update before the reply, suppresses stale size, and updates after on PLANNER_RESPONSE', async () => {
    const brainRoot = mkdtempSync(join(tmpdir(), 'agy-auto-compact-'));
    try {
      const initialSteps = [
        {
          step_index: 1,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: '2026-12-23T07:00:00Z',
          content: '<USER_REQUEST>\nHello\n</USER_REQUEST>',
        },
        {
          step_index: 2,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-23T07:00:05Z',
          input_tokens: 10_000,
          cache_read_tokens: 28_000,
          output_tokens: 150,
          content: 'Hi.',
        },
      ];
      writeTranscriptSteps(brainRoot, sessionId, initialSteps);

      const checkpointStep = {
        step_index: 4,
        source: 'SYSTEM',
        type: 'CHECKPOINT',
        status: 'DONE',
        created_at: '2026-12-23T07:01:00Z',
        input_tokens: 4_000,
        cache_read_tokens: 9_000,
        output_tokens: 297,
        content: '# Auto checkpoint',
      };
      const replyStep = {
        step_index: 5,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-23T07:01:04Z',
        input_tokens: 2_100,
        cache_read_tokens: 7_000,
        output_tokens: 400,
        content: 'Auto reply after compaction.',
      };

      const openTransport = () =>
        Effect.gen(function* () {
          const peer = yield* makeFakeAcpPeer;
          peer.on('initialize', (req) =>
            peer.reply(req.id, {
              protocolVersion: 1,
              agentCapabilities: {
                loadSession: true,
                sessionCapabilities: { resume: {}, fork: {} },
              },
            }),
          );
          peer.on('session/list', (req) =>
            peer.reply(req.id, { sessions: [{ sessionId, cwd: '/repo' }] }),
          );
          peer.on('session/load', (req) => peer.reply(req.id, { sessionId }));
          peer.on('session/resume', (req) => peer.reply(req.id, { sessionId }));
          peer.on('session/set_config_option', (req) => peer.reply(req.id, { configOptions: [] }));
          peer.on('session/prompt', (req) =>
            Effect.gen(function* () {
              // Matches acp-auto.jsonl: CHECKPOINT + summarising usage_update arrive before agent_message_chunk
              writeTranscriptSteps(brainRoot, sessionId, [
                ...initialSteps,
                {
                  step_index: 3,
                  source: 'USER_EXPLICIT',
                  type: 'USER_INPUT',
                  status: 'DONE',
                  created_at: '2026-12-23T07:00:55Z',
                  content: '<USER_REQUEST>\nContinue\n</USER_REQUEST>',
                },
                checkpointStep,
              ]);
              yield* peer.update(sessionId, {
                sessionUpdate: 'usage_update',
                used: 13_297,
                size: 1_048_576,
              });
              yield* Effect.sleep('40 millis');
              writeTranscriptSteps(brainRoot, sessionId, [
                ...initialSteps,
                {
                  step_index: 3,
                  source: 'USER_EXPLICIT',
                  type: 'USER_INPUT',
                  status: 'DONE',
                  created_at: '2026-12-23T07:00:55Z',
                  content: '<USER_REQUEST>\nContinue\n</USER_REQUEST>',
                },
                checkpointStep,
                replyStep,
              ]);
              yield* peer.update(sessionId, {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Auto reply after compaction.' },
              });
              yield* peer.update(sessionId, {
                sessionUpdate: 'usage_update',
                used: 9_500,
                size: 1_048_576,
              });
              yield* peer.reply(req.id, { stopReason: 'end_turn' });
            }),
          );
          return peer.transport;
        });

      const collected = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const source = yield* antigravityWorkerSource({
              cwd: '/repo',
              brainRoot,
              sessionId,
              openTransport,
              listModelsTsv: () => Effect.succeed(''),
              timing: { graceMs: 5, upstreamRetryMs: 5, commandSilenceMs: 1000 },
            });
            const hs = yield* source.handshake;
            const commands = yield* Queue.unbounded<LiveSdkSourceCommand>();
            const events: LiveSdkSourceEvent[] = [];
            let settled = false;
            const fiber = yield* source.connect(Stream.fromQueue(commands), hs.settings).pipe(
              Stream.runForEach((ev) =>
                Effect.sync(() => {
                  events.push(ev);
                  if (ev._tag === 'Settled') settled = true;
                }),
              ),
              Effect.forkScoped,
            );
            yield* Effect.sleep('40 millis');
            yield* Queue.offer(commands, {
              id: 'p-auto',
              prompt: 'Continue',
              modifiers: [],
              attachments: [],
              delivery: 'send',
            });
            for (let i = 0; i < 60; i += 1) {
              if (settled) break;
              yield* Effect.sleep('15 millis');
            }
            yield* Fiber.interrupt(fiber);
            return events;
          }),
        ),
      );

      const cmpIdx = collected.findIndex(
        (e) => e._tag === 'Entry' && e.entry._tag === 'compaction',
      );
      const replyIdx = collected.findIndex(
        (e) =>
          (e._tag === 'TextDelta' && e.delta.includes('Auto reply')) ||
          (e._tag === 'Entry' && e.entry._tag === 'text'),
      );
      assert.ok(cmpIdx >= 0, 'expected live automatic compaction entry');
      assert.ok(replyIdx >= 0, 'expected assistant reply');
      assert.ok(cmpIdx < replyIdx, 'automatic compaction entry must land before the reply');

      const cmpEv = collected[cmpIdx];
      assert.ok(cmpEv && cmpEv._tag === 'Entry' && cmpEv.entry._tag === 'compaction');
      assert.equal(cmpEv.entry.id, 'checkpoint-4');
      assert.equal(cmpEv.entry.trigger, 'auto');
      assert.equal(cmpEv.entry.before?.tokens, 13_000);

      const ctxEvents = collected.filter(
        (e): e is Extract<LiveSdkSourceEvent, { _tag: 'ContextUpdated' }> =>
          e._tag === 'ContextUpdated',
      );
      assert.equal(
        ctxEvents.some((c) => c.context.usedTokens === 13_297),
        false,
        'stale summarising usage_update must be suppressed',
      );
      assert.ok(ctxEvents.some((c) => c.context.usedTokens === null));

      const updated = collected.find(
        (e): e is Extract<LiveSdkSourceEvent, { _tag: 'CompactionUpdated' }> =>
          e._tag === 'CompactionUpdated',
      );
      assert.ok(updated, 'expected CompactionUpdated after PLANNER_RESPONSE');
      assert.equal(updated.compaction.id, 'checkpoint-4');
      assert.equal(updated.compaction.after?.tokens, 9_100);
      assert.equal(updated.compaction.after?.estimated, true);
    } finally {
      rmSync(brainRoot, { recursive: true, force: true });
    }
  });

  test('unaligned reload with an old CHECKPOINT does not emit a false compaction entry on the next prompt', async () => {
    const brainRoot = mkdtempSync(join(tmpdir(), 'agy-unaligned-reload-'));
    try {
      // Stored transcript has an old CHECKPOINT at step 4, but ACP replay doesn't align with it.
      const priorSteps = [
        {
          step_index: 1,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: '2026-12-23T07:00:00Z',
          content: '<USER_REQUEST>\nEarlier prompt\n</USER_REQUEST>',
        },
        {
          step_index: 4,
          source: 'SYSTEM',
          type: 'CHECKPOINT',
          status: 'DONE',
          created_at: '2026-12-23T07:01:00Z',
          input_tokens: 10_000,
          cache_read_tokens: 20_000,
          output_tokens: 200,
          content: '# Old checkpoint',
        },
        {
          step_index: 6,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-23T07:01:05Z',
          input_tokens: 4_000,
          cache_read_tokens: 8_000,
          output_tokens: 150,
          content: 'Old reply.',
        },
      ];
      writeTranscriptSteps(brainRoot, sessionId, priorSteps);

      const openTransport = () =>
        Effect.gen(function* () {
          const peer = yield* makeFakeAcpPeer;
          peer.on('initialize', (req) =>
            peer.reply(req.id, {
              protocolVersion: 1,
              agentCapabilities: {
                loadSession: true,
                sessionCapabilities: { resume: {}, fork: {} },
              },
            }),
          );
          peer.on('session/list', (req) =>
            peer.reply(req.id, { sessions: [{ sessionId, cwd: '/repo' }] }),
          );
          peer.on('session/load', (req) =>
            Effect.gen(function* () {
              // Mismatched replay text forces alignment to return 'ambiguous' (no restored compaction entry)
              yield* peer.update(sessionId, {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: 'Completely different replay prompt' },
              });
              yield* peer.update(sessionId, {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Completely different reply' },
              });
              yield* peer.reply(req.id, { sessionId });
            }),
          );
          peer.on('session/resume', (req) => peer.reply(req.id, { sessionId }));
          peer.on('session/set_config_option', (req) => peer.reply(req.id, { configOptions: [] }));
          peer.on('session/prompt', (req) =>
            Effect.gen(function* () {
              yield* peer.update(sessionId, {
                sessionUpdate: 'usage_update',
                used: 15_000,
                size: 1_048_576,
              });
              yield* peer.update(sessionId, {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Fresh answer.' },
              });
              yield* peer.reply(req.id, { stopReason: 'end_turn' });
            }),
          );
          return peer.transport;
        });

      const collected = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const source = yield* antigravityWorkerSource({
              cwd: '/repo',
              brainRoot,
              sessionId,
              openTransport,
              listModelsTsv: () => Effect.succeed(''),
              timing: { graceMs: 5, upstreamRetryMs: 5, commandSilenceMs: 1000 },
            });
            // Confirm replay alignment fell back without restoring the old checkpoint
            assert.equal(
              source.initialHistory.some((e) => e._tag === 'compaction'),
              false,
            );
            const hs = yield* source.handshake;
            const commands = yield* Queue.unbounded<LiveSdkSourceCommand>();
            const events: LiveSdkSourceEvent[] = [];
            let settled = false;
            const fiber = yield* source.connect(Stream.fromQueue(commands), hs.settings).pipe(
              Stream.runForEach((ev) =>
                Effect.sync(() => {
                  events.push(ev);
                  if (ev._tag === 'Settled') settled = true;
                }),
              ),
              Effect.forkScoped,
            );
            yield* Effect.sleep('40 millis');
            yield* Queue.offer(commands, {
              id: 'p-after-unaligned',
              prompt: 'Next question',
              modifiers: [],
              attachments: [],
              delivery: 'send',
            });
            for (let i = 0; i < 60; i += 1) {
              if (settled) break;
              yield* Effect.sleep('15 millis');
            }
            yield* Fiber.interrupt(fiber);
            return events;
          }),
        ),
      );

      assert.equal(
        collected.some((e) => e._tag === 'Entry' && e.entry._tag === 'compaction'),
        false,
        'old pre-reload CHECKPOINT must never be emitted as a new live compaction',
      );
      const ctxEv = collected.find((e) => e._tag === 'ContextUpdated');
      assert.ok(ctxEv && ctxEv._tag === 'ContextUpdated');
      assert.equal(ctxEv.context.usedTokens, 15_000);
    } finally {
      rmSync(brainRoot, { recursive: true, force: true });
    }
  });

  test('rewinding from a conversation with a high checkpoint index still detects an automatic compaction at a lower index in the new conversation', async () => {
    const brainRoot = mkdtempSync(join(tmpdir(), 'agy-rewind-auto-compact-'));
    const newSessionId = 'a1111111-2222-4333-8444-555555555555';
    try {
      // Initial conversation has a high CHECKPOINT step index (40)
      writeTranscriptSteps(brainRoot, sessionId, [
        {
          step_index: 1,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: '2026-12-23T07:00:00Z',
          content: '<USER_REQUEST>\nFirst turn\n</USER_REQUEST>',
        },
        {
          step_index: 2,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-23T07:00:05Z',
          input_tokens: 10_000,
          cache_read_tokens: 20_000,
          output_tokens: 100,
          content: 'First reply.',
        },
        {
          step_index: 39,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: '2026-12-23T07:05:00Z',
          content: '<USER_REQUEST>\n/compact\n</USER_REQUEST>',
        },
        {
          step_index: 40,
          source: 'SYSTEM',
          type: 'CHECKPOINT',
          status: 'DONE',
          created_at: '2026-12-23T07:05:05Z',
          input_tokens: 30_000,
          cache_read_tokens: 40_000,
          output_tokens: 300,
          content: '# High checkpoint',
        },
      ]);

      const openTransport = () =>
        Effect.gen(function* () {
          const peer = yield* makeFakeAcpPeer;
          peer.on('initialize', (req) =>
            peer.reply(req.id, {
              protocolVersion: 1,
              agentCapabilities: {
                loadSession: true,
                sessionCapabilities: { resume: {}, fork: {} },
              },
            }),
          );
          peer.on('session/list', (req) =>
            peer.reply(req.id, { sessions: [{ sessionId, cwd: '/repo' }] }),
          );
          peer.on('session/load', (req) =>
            Effect.gen(function* () {
              yield* peer.update(sessionId, {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: 'First turn' },
              });
              yield* peer.update(sessionId, {
                sessionUpdate: 'agent_message_chunk',
                messageId: 'step-2',
                content: { type: 'text', text: 'First reply.' },
              });
              yield* peer.update(sessionId, {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: '/compact' },
              });
              yield* peer.reply(req.id, { sessionId });
            }),
          );
          peer.on('session/resume', (req) => peer.reply(req.id, { sessionId }));
          peer.on('session/new', (req) => peer.reply(req.id, { sessionId: newSessionId }));
          peer.on('session/set_config_option', (req) => peer.reply(req.id, { configOptions: [] }));
          peer.on('session/prompt', (req) =>
            Effect.gen(function* () {
              // New conversation compacts automatically at step 4 (< old step 40!)
              writeTranscriptSteps(brainRoot, newSessionId, [
                {
                  step_index: 1,
                  source: 'USER_EXPLICIT',
                  type: 'USER_INPUT',
                  status: 'DONE',
                  created_at: '2026-12-23T07:10:00Z',
                  content: '<USER_REQUEST>\nFresh start\n</USER_REQUEST>',
                },
                {
                  step_index: 4,
                  source: 'SYSTEM',
                  type: 'CHECKPOINT',
                  status: 'DONE',
                  created_at: '2026-12-23T07:10:05Z',
                  input_tokens: 3_000,
                  cache_read_tokens: 6_000,
                  output_tokens: 150,
                  content: '# Lower index checkpoint',
                },
              ]);
              yield* peer.update(newSessionId, {
                sessionUpdate: 'usage_update',
                used: 9_150,
                size: 1_048_576,
              });
              yield* Effect.sleep('40 millis');
              yield* peer.update(newSessionId, {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Rewound reply.' },
              });
              yield* peer.reply(req.id, { stopReason: 'end_turn' });
            }),
          );
          return peer.transport;
        });

      const collected = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const source = yield* antigravityWorkerSource({
              cwd: '/repo',
              brainRoot,
              sessionId,
              openTransport,
              listModelsTsv: () => Effect.succeed(''),
              timing: { graceMs: 5, upstreamRetryMs: 5, commandSilenceMs: 1000 },
            });
            const hs = yield* source.handshake;
            const commands = yield* Queue.unbounded<LiveSdkSourceCommand>();
            const events: LiveSdkSourceEvent[] = [];
            let settledCount = 0;
            const fiber = yield* source.connect(Stream.fromQueue(commands), hs.settings).pipe(
              Stream.runForEach((ev) =>
                Effect.sync(() => {
                  events.push(ev);
                  if (ev._tag === 'Settled') settledCount += 1;
                }),
              ),
              Effect.forkScoped,
            );
            yield* Effect.sleep('40 millis');
            const firstPrompt = source.initialHistory.find((e) => e._tag === 'prompt');
            assert.ok(firstPrompt && firstPrompt._tag === 'prompt' && firstPrompt.id);
            yield* source.rewind!({
              targetPromptId: firstPrompt.id,
              revertFiles: false,
            });
            yield* Effect.sleep('30 millis');
            yield* Queue.offer(commands, {
              id: 'p-after-rewind',
              prompt: 'Fresh start',
              modifiers: [],
              attachments: [],
              delivery: 'send',
            });
            for (let i = 0; i < 60; i += 1) {
              if (settledCount >= 1) break;
              yield* Effect.sleep('15 millis');
            }
            yield* Fiber.interrupt(fiber);
            return events;
          }),
        ),
      );

      const cmpEv = collected.find(
        (e): e is Extract<LiveSdkSourceEvent, { _tag: 'Entry' }> =>
          e._tag === 'Entry' && e.entry._tag === 'compaction',
      );
      assert.ok(
        cmpEv && cmpEv.entry._tag === 'compaction',
        'expected live checkpoint-4 after rewind',
      );
      assert.equal(cmpEv.entry.id, 'checkpoint-4');
      assert.equal(cmpEv.entry.trigger, 'auto');
      assert.equal(
        collected.some((e) => e._tag === 'ContextUpdated' && e.context.usedTokens === 9_150),
        false,
        'stale summarising usage_update must be suppressed after rewind',
      );
    } finally {
      rmSync(brainRoot, { recursive: true, force: true });
    }
  });
});
