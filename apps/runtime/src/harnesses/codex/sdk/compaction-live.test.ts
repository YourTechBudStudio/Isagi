import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { Effect, Fiber, Queue, Stream } from 'effect';

import {
  COMPACTION_NOTICE_CODES,
  type LiveSdkSourceCommand,
  type LiveSdkSourceEvent,
} from '../../drivers/sdk/index.js';
import {
  fakeServer,
  itemStarted,
  main,
  status,
  turnCompleted,
  turnStarted,
} from './frames-testing.js';
import { isNotSteerable, RpcFailure } from './rpc.js';
import { initialTurnState, step } from './turn.js';
import { codexWorkerSource } from './worker.js';

describe('Codex live compaction reproductions and fixes', () => {
  it('Bug 1: recognises -32603 ActiveTurnNotSteerable from turn/start during compaction', () => {
    const err = new RpcFailure({
      method: 'turn/start',
      code: -32603,
      message: 'failed to submit turn input: ActiveTurnNotSteerable { turn_kind: Compact }',
      data: undefined,
    });
    assert.equal(isNotSteerable(err), true);
  });

  it('Bug 2: Esc pressed after thread/compact/start but before turn/started sends turn/interrupt once turn/started arrives', async () => {
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const server = yield* fakeServer(({ method }) => {
            if (method === 'initialize') return { result: {} };
            if (method === 'thread/start') return { result: { thread: { id: main } } };
            if (method === 'thread/compact/start') return { result: {} };
            if (method === 'turn/interrupt') return { result: {} };
            return { result: {} };
          });
          const source = yield* codexWorkerSource({
            cwd: '/tmp/codex-compact-test',
            openTransport: server.open,
            readNativeLastUsed: () => ({}),
          });
          const commands = yield* Queue.unbounded<LiveSdkSourceCommand>();
          const collected: LiveSdkSourceEvent[] = [];
          const settled = yield* Queue.unbounded<void>();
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
                  collected.push(ev);
                }).pipe(
                  Effect.andThen(
                    ev._tag === 'Settled' ? Queue.offer(settled, undefined) : Effect.void,
                  ),
                ),
              ),
              Effect.forkScoped,
            );

          // Wait briefly for thread/start, then trigger compact
          yield* Effect.sleep('25 millis');
          yield* Queue.offer(commands, { kind: 'compact', id: 'cmp-1' });
          yield* Effect.sleep('25 millis');
          // Press Esc BEFORE turn/started arrives!
          yield* source.interrupt;
          // Now turn/started arrives from Codex
          yield* server.notify(turnStarted(main));
          yield* Effect.sleep('25 millis');
          yield* server.notify(turnCompleted(main, 'interrupted'));
          yield* server.notify(status('idle', main));
          yield* Queue.take(settled).pipe(Effect.timeoutOption('250 millis'));
          yield* Fiber.interrupt(fiber);
          return {
            interrupts: server.requests('turn/interrupt'),
            events: collected,
          };
        }),
      ),
    );

    assert.equal(
      result.interrupts.length,
      1,
      'expected deferred turn/interrupt once turn/started arrived',
    );
  });

  it('Bug 3: emits CompactionState false and compaction_interrupted notice when compaction turn is interrupted', () => {
    let state = initialTurnState(main);
    const out: LiveSdkSourceEvent[] = [];
    const push = (note: { readonly method: string; readonly params: unknown }) => {
      const [next, events] = step(state, note);
      state = next;
      for (const ev of events) {
        if (ev._tag !== 'MainTurnCompleted') out.push(ev);
      }
    };

    push(turnStarted(main));
    push(itemStarted({ type: 'contextCompaction', id: 'cmp-item-1', startedAtMs: 1000 }, main));
    push(turnCompleted(main, 'interrupted'));
    push(status('idle', main));

    assert.ok(
      out.some((e) => e._tag === 'CompactionState' && e.compacting === true),
      'expected CompactionState true',
    );
    assert.ok(
      out.some((e) => e._tag === 'CompactionState' && e.compacting === false),
      'expected CompactionState false after interrupt',
    );
    assert.ok(
      out.some((e) => e._tag === 'Notice' && e.code === COMPACTION_NOTICE_CODES.interrupted),
      'expected compaction_interrupted notice',
    );
  });

  it('marks immediate post-compaction size as estimated and replaces it via CompactionUpdated on next real usage', () => {
    let state = initialTurnState(main);
    const out: LiveSdkSourceEvent[] = [];
    const push = (note: { readonly method: string; readonly params: unknown }) => {
      const [next, events] = step(state, note);
      state = next;
      for (const ev of events) {
        if (ev._tag !== 'MainTurnCompleted') out.push(ev);
      }
    };

    // First real turn establishes fixed baseline (12,800)
    push({
      method: 'thread/tokenUsage/updated',
      params: {
        threadId: main,
        tokenUsage: {
          modelContextWindow: 258_400,
          last: {
            totalTokens: 12_800,
            inputTokens: 12_500,
            cachedInputTokens: 0,
            outputTokens: 300,
          },
        },
      },
    });
    // Compaction starts, emits zero-input estimate (16,249), then completes
    push(turnStarted(main));
    push(itemStarted({ type: 'contextCompaction', id: 'cmp-live-1', startedAtMs: 1000 }, main));
    push({
      method: 'thread/tokenUsage/updated',
      params: {
        threadId: main,
        tokenUsage: {
          modelContextWindow: 258_400,
          last: {
            totalTokens: 16_249,
            inputTokens: 0,
            cachedInputTokens: 0,
            outputTokens: 0,
          },
        },
      },
    });
    push({
      method: 'item/completed',
      params: {
        threadId: main,
        turnId: 'turn',
        item: {
          type: 'contextCompaction',
          id: 'cmp-live-1',
          startedAtMs: 1000,
          completedAtMs: 4000,
        },
      },
    });
    push(turnCompleted(main, 'completed'));
    push(status('idle', main));

    const ctxAfterCompact = out.filter((e) => e._tag === 'ContextUpdated').at(-1);
    assert.ok(ctxAfterCompact && ctxAfterCompact._tag === 'ContextUpdated');
    assert.equal(ctxAfterCompact.context.usedTokens, 16_249);
    assert.equal(ctxAfterCompact.context.estimated, true);
    assert.deepEqual(ctxAfterCompact.context.groups, {
      estimated: true,
      items: [
        { kind: 'fixed', tokens: 12_500 },
        { kind: 'conversation', tokens: 3_749 },
      ],
    });

    const compactEntry = out.find(
      (e): e is Extract<LiveSdkSourceEvent, { _tag: 'Entry' }> =>
        e._tag === 'Entry' && e.entry._tag === 'compaction',
    );
    assert.ok(compactEntry && compactEntry.entry._tag === 'compaction');
    assert.equal(compactEntry.entry.after?.tokens, 16_249);
    assert.equal(compactEntry.entry.after?.estimated, true);

    // Next real model response updates after size via CompactionUpdated
    push({
      method: 'thread/tokenUsage/updated',
      params: {
        threadId: main,
        tokenUsage: {
          modelContextWindow: 258_400,
          last: {
            totalTokens: 13_609,
            inputTokens: 13_400,
            cachedInputTokens: 0,
            outputTokens: 209,
          },
        },
      },
    });

    const updated = out.find(
      (e): e is Extract<LiveSdkSourceEvent, { _tag: 'CompactionUpdated' }> =>
        e._tag === 'CompactionUpdated',
    );
    assert.ok(updated, 'expected CompactionUpdated on next real usage');
    assert.equal(updated.compaction.id, 'cmp-live-1');
    assert.equal(updated.compaction.after?.tokens, 13_609);
    assert.equal(updated.compaction.after?.estimated, false);
  });

  it('queues a message sent during compaction when turn/start returns -32603 ActiveTurnNotSteerable and dispatches it once after compaction completes', async () => {
    let compactDone = false;
    let turnStartAttempts = 0;
    let turnStartSucceeded = 0;
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const server = yield* fakeServer(({ method }) => {
            if (method === 'initialize') return { result: {} };
            if (method === 'thread/start') return { result: { thread: { id: main } } };
            if (method === 'thread/compact/start') return { result: {} };
            if (method === 'turn/start') {
              turnStartAttempts += 1;
              if (!compactDone) {
                return {
                  error: {
                    code: -32603,
                    message:
                      'failed to submit turn input: ActiveTurnNotSteerable { turn_kind: Compact }',
                  },
                };
              }
              turnStartSucceeded += 1;
              return { result: { turn: { id: 'turn-after-compact' } } };
            }
            return { result: {} };
          });
          const source = yield* codexWorkerSource({
            cwd: '/tmp/codex-compact-queue-test',
            openTransport: server.open,
            readNativeLastUsed: () => ({}),
          });
          const commands = yield* Queue.unbounded<LiveSdkSourceCommand>();
          const collected: LiveSdkSourceEvent[] = [];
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
                  collected.push(ev);
                }),
              ),
              Effect.forkScoped,
            );

          yield* Effect.sleep('25 millis');
          yield* Queue.offer(commands, { kind: 'compact', id: 'cmp-q-1' });
          yield* Effect.sleep('20 millis');
          yield* server.notify(turnStarted(main));
          yield* server.notify(
            itemStarted({ type: 'contextCompaction', id: 'cmp-q-item', startedAtMs: 1000 }, main),
          );
          yield* Effect.sleep('20 millis');

          // Send a message while compaction is running -> rejected with -32603, must be queued (no rejection notice!)
          yield* Queue.offer(commands, {
            id: 'msg-during-compact',
            prompt: 'Run tests next',
            modifiers: [],
            attachments: [],
            delivery: 'send',
          });
          yield* Effect.sleep('30 millis');

          // Complete compaction -> worker drains the queued message exactly once
          compactDone = true;
          yield* server.notify({
            method: 'item/completed',
            params: {
              threadId: main,
              turnId: 'turn',
              item: {
                type: 'contextCompaction',
                id: 'cmp-q-item',
                startedAtMs: 1000,
                completedAtMs: 2000,
              },
            },
          });
          yield* server.notify(turnCompleted(main, 'completed'));
          yield* server.notify(status('idle', main));
          yield* Effect.sleep('40 millis');
          yield* Fiber.interrupt(fiber);
          return collected;
        }),
      ),
    );

    assert.equal(turnStartAttempts, 2, 'initial -32603 attempt + 1 drained retry after compaction');
    assert.equal(turnStartSucceeded, 1, 'queued message dispatched exactly once after compaction');
    assert.equal(
      result.some((e) => e._tag === 'Notice'),
      false,
      'must not emit a rejection notice for -32603 ActiveTurnNotSteerable',
    );
  });

  it('emits groups: null on a resumed thread rather than treating the resumed context as fixed', () => {
    let state = initialTurnState(main, undefined, { isNewThread: false });
    const [, evs1] = step(state, {
      method: 'thread/tokenUsage/updated',
      params: {
        threadId: main,
        tokenUsage: {
          modelContextWindow: 258_400,
          last: {
            totalTokens: 150_000,
            inputTokens: 149_000,
            cachedInputTokens: 0,
            outputTokens: 1_000,
          },
        },
      },
    });
    const ctx1 = evs1.find((e) => e._tag === 'ContextUpdated');
    assert.ok(ctx1 && ctx1._tag === 'ContextUpdated');
    assert.equal(ctx1.context.usedTokens, 150_000);
    assert.equal(ctx1.context.groups, null);
  });
});
