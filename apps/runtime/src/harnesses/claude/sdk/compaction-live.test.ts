import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { SDKControlGetContextUsageResponse, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { Effect, Fiber, Logger, Queue, Stream } from 'effect';

import {
  COMPACTION_NOTICE_CODES,
  type LiveSdkSourceCommand,
  type LiveSdkSourceEvent,
} from '../../drivers/sdk/index.js';
import { mapClaudeContextUsage, type QueryFunction } from './connect.js';
import { initialTurnState, step, type TrackerOutput } from './turn.js';
import { claudeWorkerSource } from './worker.js';

describe('Claude live compaction and context usage (Phase 2)', () => {
  test('mapClaudeContextUsage builds scaled tray groups, skips free/buffer/deferred, and reads autoCompactThreshold', () => {
    const raw = {
      totalTokens: 25_000,
      maxTokens: 400_000,
      percentage: 6.25,
      autoCompactThreshold: 367_000,
      isAutoCompactEnabled: true,
      memoryFiles: [{ path: 'CLAUDE.md', tokens: 1_200 }],
      skills: { tokens: 3_000 },
      categories: [
        { name: 'System prompt', kind: 'used', tokens: 4_000 },
        { name: 'System tools', kind: 'used', tokens: 6_000 },
        { name: 'MCP tools', kind: 'used', tokens: 2_000 },
        { name: 'Memory files', kind: 'used', tokens: 999 }, // superseded by memoryFiles[]
        { name: 'Skills', kind: 'used', tokens: 888 }, // superseded by skills.tokens
        { name: 'Messages', kind: 'used', tokens: 7_800 },
        { name: 'Mystery plugin', kind: 'used', tokens: 1_000 },
        { name: 'Autocompact buffer', kind: 'buffer', tokens: 33_000 },
        { name: 'Free space', kind: 'free', tokens: 342_000 },
        { name: 'Deferred tool (deferred)', kind: 'deferred', tokens: 5_000, isDeferred: true },
      ],
    } as unknown as SDKControlGetContextUsageResponse;

    const mapped = mapClaudeContextUsage(raw);
    assert.equal(mapped.usedTokens, 25_000);
    assert.equal(mapped.maxTokens, 400_000);
    assert.equal(mapped.autoCompactAtTokens, 367_000);
    assert.equal(mapped.mayCompactSooner, false);
    assert.ok(mapped.groups !== null);
    assert.equal(mapped.groups.estimated, true);
    assert.equal(
      mapped.groups.items.reduce((sum, g) => sum + g.tokens, 0),
      25_000,
    );
    const byKind = new Map(mapped.groups.items.map((g) => [g.kind, g.tokens]));
    assert.equal(byKind.get('memory'), 1_200);
    assert.equal(byKind.get('system'), 7_000); // 4000 system prompt + 3000 skills
    assert.equal(byKind.get('tools'), 8_000); // 6000 system tools + 2000 mcp tools
    assert.equal(byKind.get('conversation'), 7_800);
    assert.equal(byKind.get('other'), 1_000);
  });

  test('suppresses too_few_groups on failed automatic compaction without emitting a notice', () => {
    let state = initialTurnState(false);
    const out: TrackerOutput[] = [];
    const push = (
      frame: unknown,
      opts?: { isManualCompactRun?: boolean; wasInterrupted?: boolean },
    ) => {
      const [next, evs] = step(state, { _tag: 'Frame', frame: frame as SDKMessage }, opts);
      state = next;
      out.push(...evs);
    };

    push({ type: 'system', subtype: 'status', status: 'compacting' });
    push({
      type: 'system',
      subtype: 'status',
      status: null,
      compact_result: 'failed',
      compact_error: 'too_few_groups',
    });

    assert.ok(out.some((e) => e._tag === 'CompactionState' && e.compacting === false));
    assert.equal(
      out.some((e) => e._tag === 'Notice'),
      false,
    );
  });

  test('interrupted manual compaction emits single compaction_interrupted notice (empty text) and suppresses synthetic cancel reply', () => {
    let state = initialTurnState(false);
    const out: TrackerOutput[] = [];
    const push = (
      frame: unknown,
      opts?: { isManualCompactRun?: boolean; wasInterrupted?: boolean },
    ) => {
      const [next, evs] = step(state, { _tag: 'Frame', frame: frame as SDKMessage }, opts);
      state = next;
      out.push(...evs);
    };

    push({ type: 'system', subtype: 'status', status: 'compacting' }, { isManualCompactRun: true });
    push(
      {
        type: 'system',
        subtype: 'status',
        status: null,
        compact_result: 'failed',
        compact_error: 'API Error: Request was aborted.',
      },
      { isManualCompactRun: true, wasInterrupted: true },
    );
    push(
      {
        type: 'assistant',
        parent_tool_use_id: null,
        message: { role: 'assistant', content: [{ type: 'text', text: 'Compaction canceled.' }] },
      },
      { isManualCompactRun: true, wasInterrupted: true },
    );

    const notices = out.filter((e) => e._tag === 'Notice');
    assert.equal(notices.length, 1);
    assert.equal(
      notices[0]?._tag === 'Notice' && notices[0].code,
      COMPACTION_NOTICE_CODES.interrupted,
    );
    assert.equal(notices[0]?._tag === 'Notice' && notices[0].text, '');
    assert.equal(
      out.some((e) => e._tag === 'Entry' && e.entry._tag === 'text'),
      false,
      'synthetic Compaction canceled reply must be suppressed',
    );
  });

  test('empty-session manual compaction suppresses synthetic reply and emits single compaction_nothing_to_compact notice', () => {
    let state = initialTurnState(false);
    const out: TrackerOutput[] = [];
    const [next, evs] = step(
      state,
      {
        _tag: 'Frame',
        frame: {
          type: 'assistant',
          parent_tool_use_id: null,
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'Error: No messages to compact' }],
          },
        } as unknown as SDKMessage,
      },
      { isManualCompactRun: true },
    );
    state = next;
    out.push(...evs);

    const notices = out.filter((e) => e._tag === 'Notice');
    assert.equal(notices.length, 1);
    assert.equal(
      notices[0]?._tag === 'Notice' && notices[0].code,
      COMPACTION_NOTICE_CODES.nothingToCompact,
    );
    assert.equal(notices[0]?._tag === 'Notice' && notices[0].text, '');
    assert.equal(
      out.some((e) => e._tag === 'Entry' && e.entry._tag === 'text'),
      false,
    );
  });

  test('consecutive compaction without an intervening turn treats Claude preTokens as null', () => {
    let state = initialTurnState(false, false);
    const [, evs] = step(
      state,
      {
        _tag: 'Frame',
        frame: {
          type: 'system',
          subtype: 'compact_boundary',
          uuid: 'cmp-consecutive-1',
          compact_metadata: { trigger: 'manual', pre_tokens: 9_984, duration_ms: 1_200 },
        } as unknown as SDKMessage,
      },
      { isManualCompactRun: true },
    );

    const entryEv = evs.find((e) => e._tag === 'Entry' && e.entry._tag === 'compaction');
    assert.ok(entryEv && entryEv._tag === 'Entry' && entryEv.entry._tag === 'compaction');
    assert.equal(entryEv.entry.before, null);
  });

  test('failed automatic compaction followed by assistant reply and result/success keeps turnEnd outcome as success', () => {
    let state = initialTurnState(false);
    const out: unknown[] = [];
    const push = (frame: unknown) => {
      const [next, evs] = step(
        state,
        { _tag: 'Frame', frame: frame as SDKMessage },
        { isManualCompactRun: false, nowMs: 1_000 },
      );
      state = next;
      out.push(...evs);
    };

    push({ type: 'system', subtype: 'session_state_changed', state: 'running' });
    push({ type: 'system', subtype: 'status', status: 'compacting' });
    push({
      type: 'system',
      subtype: 'status',
      status: null,
      compact_result: 'failed',
      compact_error: 'API Error: 529 Overloaded',
    });
    push({
      type: 'assistant',
      parent_tool_use_id: null,
      message: { id: 'msg-1', role: 'assistant', content: [{ type: 'text', text: 'all done' }] },
    });
    push({
      type: 'result',
      subtype: 'success',
      is_error: false,
      num_turns: 1,
      duration_ms: 800,
    });

    const notice = out.find(
      (e): e is { readonly _tag: 'Notice'; readonly code: string } =>
        (e as { _tag?: string })._tag === 'Notice',
    );
    assert.equal(notice?.code, COMPACTION_NOTICE_CODES.failed);
    const turnEnd = out.find(
      (
        e,
      ): e is {
        readonly _tag: 'Entry';
        readonly entry: { readonly _tag: 'turnEnd'; readonly outcome: string };
      } =>
        (e as { _tag?: string })._tag === 'Entry' &&
        (e as { entry?: { _tag?: string } }).entry?._tag === 'turnEnd',
    );
    assert.ok(turnEnd);
    assert.equal(turnEnd.entry.outcome, 'success');
  });

  test('worker emits unknown ContextUpdated and no CompactionUpdated when getContextUsage rejects after compact_boundary', async () => {
    const queryFn: QueryFunction = () => {
      async function* iter(): AsyncIterable<SDKMessage> {
        yield {
          type: 'system',
          subtype: 'init',
          session_id: 'sess-ctx-fail',
        } as unknown as SDKMessage;
        yield {
          type: 'system',
          subtype: 'session_state_changed',
          state: 'running',
        } as unknown as SDKMessage;
        yield {
          type: 'system',
          subtype: 'status',
          status: 'compacting',
        } as unknown as SDKMessage;
        yield {
          type: 'system',
          subtype: 'compact_boundary',
          uuid: 'cmp-no-ctx-1',
          compact_metadata: { trigger: 'manual', pre_tokens: 90_000, duration_ms: 1_500 },
        } as unknown as SDKMessage;
        yield {
          type: 'result',
          subtype: 'success',
          is_error: false,
          num_turns: 1,
          duration_ms: 1_600,
          modelUsage: {
            'claude-sonnet-4-6': {
              inputTokens: 40_000,
              cacheReadInputTokens: 50_000,
              cacheCreationInputTokens: 0,
              outputTokens: 1_000,
              contextWindow: 200_000,
            },
          },
        } as unknown as SDKMessage;
        yield {
          type: 'system',
          subtype: 'session_state_changed',
          state: 'idle',
        } as unknown as SDKMessage;
      }
      return Object.assign(iter(), {
        close: () => undefined,
        getContextUsage: async () => {
          throw new Error('control request failed');
        },
      });
    };

    const events = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const source = yield* claudeWorkerSource({
            cwd: '/repo',
            executable: '/usr/local/bin/claude',
            queryFn,
          });
          const commands = yield* Queue.unbounded<LiveSdkSourceCommand>();
          const out: LiveSdkSourceEvent[] = [];
          let settled = false;
          const fiber = yield* source
            .connect(Stream.fromQueue(commands), {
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
                  out.push(ev);
                  if (ev._tag === 'Settled') settled = true;
                }),
              ),
              Effect.forkScoped,
            );
          for (let i = 0; i < 40; i += 1) {
            if (settled) break;
            yield* Effect.sleep('10 millis');
          }
          yield* Fiber.interrupt(fiber);
          return out;
        }),
      ),
    );

    assert.equal(
      events.some((e) => e._tag === 'CompactionUpdated'),
      false,
      'must not emit CompactionUpdated from result.modelUsage fallback',
    );
    const ctxEv = events.find((e) => e._tag === 'ContextUpdated');
    assert.ok(ctxEv && ctxEv._tag === 'ContextUpdated');
    assert.equal(ctxEv.context.usedTokens, null);
    assert.equal(ctxEv.context.percentage, null);
  });

  test('an ordinary turn reports an unknown size, not session totals, and logs why when getContextUsage rejects', async () => {
    const queryFn: QueryFunction = () => {
      async function* iter(): AsyncIterable<SDKMessage> {
        yield {
          type: 'system',
          subtype: 'init',
          session_id: 'sess-ctx-fail-turn',
        } as unknown as SDKMessage;
        yield {
          type: 'system',
          subtype: 'session_state_changed',
          state: 'running',
        } as unknown as SDKMessage;
        yield {
          type: 'result',
          subtype: 'success',
          is_error: false,
          num_turns: 1,
          duration_ms: 1_600,
          modelUsage: {
            'claude-sonnet-4-6': {
              inputTokens: 40_000,
              cacheReadInputTokens: 50_000,
              cacheCreationInputTokens: 0,
              outputTokens: 1_000,
              contextWindow: 200_000,
            },
          },
        } as unknown as SDKMessage;
        yield {
          type: 'system',
          subtype: 'session_state_changed',
          state: 'idle',
        } as unknown as SDKMessage;
      }
      return Object.assign(iter(), {
        close: () => undefined,
        getContextUsage: async () => {
          throw new Error('control request failed');
        },
      });
    };

    const warnings: unknown[] = [];
    const capture = Logger.make(({ logLevel, message }) => {
      if (logLevel === 'Warn') warnings.push(...(Array.isArray(message) ? message : [message]));
    });
    const events = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const source = yield* claudeWorkerSource({
            cwd: '/repo',
            executable: '/usr/local/bin/claude',
            queryFn,
          });
          const commands = yield* Queue.unbounded<LiveSdkSourceCommand>();
          const out: LiveSdkSourceEvent[] = [];
          let settled = false;
          const fiber = yield* source
            .connect(Stream.fromQueue(commands), {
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
                  out.push(ev);
                  if (ev._tag === 'Settled') settled = true;
                }),
              ),
              Effect.forkScoped,
            );
          for (let i = 0; i < 40; i += 1) {
            if (settled) break;
            yield* Effect.sleep('10 millis');
          }
          yield* Fiber.interrupt(fiber);
          return out;
        }),
      ).pipe(Effect.provide(Logger.layer([capture]))),
    );

    const ctxEv = events.find((e) => e._tag === 'ContextUpdated');
    assert.ok(ctxEv && ctxEv._tag === 'ContextUpdated');
    assert.equal(ctxEv.context.usedTokens, null);
    assert.equal(ctxEv.context.percentage, null);
    assert.equal(ctxEv.context.maxTokens, 200_000);
    assert.ok(warnings.includes('Claude context usage read failed'));
  });
});
