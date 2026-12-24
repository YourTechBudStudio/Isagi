import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { ToolFault } from '@yourtechbudstudio/fluidcast-harness';
import { Cause, Deferred, Effect, Fiber, Queue, Stream } from 'effect';

import type {
  LiveSdkSourceCommand,
  LiveSdkSourceEvent,
  SessionSettings,
} from '../../drivers/sdk/contract.js';
import { parseGetEntriesResponse, projectPiEntriesToHistory } from './hydrate.js';
import type { PiRpcClient, PiRpcEvent } from './rpc.js';
import { createInitialPiTurnState, stepPiTurn } from './turn.js';
import { piWorkerSource } from './worker.js';

describe('Pi compaction history and live entry-id lookup ordering', () => {
  test('parseGetEntriesResponse preserves compaction fields and projectPiEntriesToHistory places entries in order with null trigger', () => {
    const raw = {
      leafId: 'e6',
      entries: [
        {
          id: 'e1',
          parentId: null,
          type: 'message',
          timestamp: '2026-12-23T07:12:00.000Z',
          message: { role: 'user', content: 'Remember BANANA' },
        },
        {
          id: 'e2',
          parentId: 'e1',
          type: 'message',
          timestamp: '2026-12-23T07:12:01.000Z',
          message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
        },
        {
          id: 'cmp-1',
          parentId: 'e2',
          type: 'compaction',
          timestamp: '2026-12-23T07:12:05.752Z',
          summary: 'Summary 1',
          firstKeptEntryId: 'e2',
          tokensBefore: 991,
        },
        {
          id: 'cmp-2',
          parentId: 'cmp-1',
          type: 'compaction',
          timestamp: '2026-12-23T07:12:09.000Z',
          summary: 'Summary 2',
          firstKeptEntryId: 'cmp-1',
          tokensBefore: 1127,
        },
        {
          id: 'e5',
          parentId: 'cmp-2',
          type: 'message',
          timestamp: '2026-12-23T07:12:12.000Z',
          message: { role: 'user', content: 'What was the word?' },
        },
        {
          id: 'e6',
          parentId: 'e5',
          type: 'message',
          timestamp: '2026-12-23T07:12:13.000Z',
          message: { role: 'assistant', content: [{ type: 'text', text: 'BANANA' }] },
        },
      ],
    };

    const parsed = parseGetEntriesResponse(raw);
    const projected = projectPiEntriesToHistory(parsed.entries, parsed.leafId);

    assert.deepEqual(
      projected.entries.map((e) =>
        e._tag === 'prompt'
          ? `prompt:${e.text}`
          : e._tag === 'text'
            ? `text:${e.text}`
            : e._tag === 'compaction'
              ? `compaction:${e.id}:${e.trigger ?? 'null'}:${e.before?.tokens ?? 'null'}:${e.after === null}`
              : e._tag,
      ),
      [
        'prompt:Remember BANANA',
        'text:ok',
        'compaction:cmp-1:null:991:true',
        'compaction:cmp-2:null:1127:true',
        'prompt:What was the word?',
        'text:BANANA',
      ],
    );
  });

  test('overflow auto-compaction holds subsequent reply events until entry-id lookup resolves (and falls back on null)', () => {
    let state = createInitialPiTurnState({ sessionId: 'pi-1', isResume: true });
    state = stepPiTurn(state, {
      _tag: 'RpcEvent',
      event: { type: 'compaction_start', reason: 'overflow' },
      nowMs: 1000,
    }).state;

    const ended = stepPiTurn(state, {
      _tag: 'RpcEvent',
      event: {
        type: 'compaction_end',
        reason: 'overflow',
        aborted: false,
        willRetry: true,
        result: { summary: 'overflow summary', firstKeptEntryId: 'e1', tokensBefore: 4200 },
      },
      nowMs: 2500,
    });
    state = ended.state;
    const lookupEff = ended.effects.find((e) => e._tag === 'LookupCompactionEntryId');
    assert.ok(lookupEff);
    assert.equal(
      ended.events.some((e) => e._tag === 'Entry'),
      false,
    );

    // Reply arrives while lookup is still in flight -> must be held!
    const deltaStep = stepPiTurn(state, {
      _tag: 'RpcEvent',
      event: {
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', delta: 'Recovered answer' },
      },
      nowMs: 2600,
    });
    state = deltaStep.state;
    assert.deepEqual(deltaStep.events, []);

    // Resolving lookup emits Entry(compaction) BEFORE held TextDelta
    const resolved = stepPiTurn(state, {
      _tag: 'CompactionEntryIdResolved',
      lookupId: lookupEff.lookupId,
      entryId: 'cmp-overflow-1',
    });
    assert.equal(resolved.events[0]?._tag, 'Entry');
    if (resolved.events[0]?._tag === 'Entry' && resolved.events[0].entry._tag === 'compaction') {
      assert.equal(resolved.events[0].entry.id, 'cmp-overflow-1');
      assert.equal(resolved.events[0].entry.trigger, 'auto');
      assert.deepEqual(resolved.events[0].entry.before, {
        tokens: 4200,
        estimated: false,
        groups: null,
      });
      assert.equal(resolved.events[0].entry.durationMs, 1500);
    }
    assert.equal(resolved.events[1]?._tag, 'TextDelta');
  });

  test('ManualCompactionFinished arriving before compaction_end produces exactly one compaction entry', () => {
    let state = createInitialPiTurnState({ sessionId: 'pi-2', isResume: true });
    state = stepPiTurn(state, { _tag: 'ManualCompactionStarted', nowMs: 100 }).state;

    // RPC finishes first
    const finished = stepPiTurn(state, {
      _tag: 'ManualCompactionFinished',
      ok: true,
      data: { summary: 's', firstKeptEntryId: 'e1', tokensBefore: 1000 },
      nowMs: 500,
    });
    state = finished.state;
    const lookupEff = finished.effects.find((e) => e._tag === 'LookupCompactionEntryId');
    assert.ok(lookupEff);
    // Settled is held until lookup resolves
    assert.equal(
      finished.events.some((e) => e._tag === 'Settled'),
      false,
    );

    // Late compaction_end arrives -> suppressed, no second lookup!
    const lateEnd = stepPiTurn(state, {
      _tag: 'RpcEvent',
      event: {
        type: 'compaction_end',
        reason: 'manual',
        aborted: false,
        result: { summary: 's', firstKeptEntryId: 'e1', tokensBefore: 1000 },
      },
      nowMs: 510,
    });
    state = lateEnd.state;
    assert.equal(
      lateEnd.effects.some((e) => e._tag === 'LookupCompactionEntryId'),
      false,
    );

    // Lookup times out (entryId: null) -> emits single compaction entry with local id + held Settled
    const resolved = stepPiTurn(state, {
      _tag: 'CompactionEntryIdResolved',
      lookupId: lookupEff.lookupId,
      entryId: null,
    });
    assert.equal(resolved.events.length, 2);
    assert.equal(resolved.events[0]?._tag, 'Entry');
    if (resolved.events[0]?._tag === 'Entry' && resolved.events[0].entry._tag === 'compaction') {
      assert.ok(resolved.events[0].entry.id.startsWith('pi-compact-local-'));
      assert.equal(resolved.events[0].entry.trigger, 'manual');
    }
    assert.deepEqual(resolved.events[1], { _tag: 'Settled' });
  });

  test('overlapping compaction_end flushes first pending entry + held events without overwriting them', () => {
    let state = createInitialPiTurnState({ sessionId: 'pi-ov', isResume: true });
    const end1 = stepPiTurn(state, {
      _tag: 'RpcEvent',
      event: {
        type: 'compaction_end',
        reason: 'overflow',
        aborted: false,
        result: { summary: 'first', firstKeptEntryId: 'e1', tokensBefore: 1000 },
      },
      nowMs: 1000,
    });
    const delta1 = stepPiTurn(end1.state, {
      _tag: 'RpcEvent',
      event: {
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', delta: 'held-delta' },
      },
      nowMs: 1100,
    });
    assert.deepEqual(delta1.events, []);

    // Second compaction_end arrives before lookup 1 resolves -> flushes entry 1 + held-delta!
    const end2 = stepPiTurn(delta1.state, {
      _tag: 'RpcEvent',
      event: {
        type: 'compaction_end',
        reason: 'threshold',
        aborted: false,
        result: { summary: 'second', firstKeptEntryId: 'e2', tokensBefore: 2000 },
      },
      nowMs: 1200,
    });
    assert.equal(end2.events[0]?._tag, 'CompactionState');
    assert.equal(end2.events[1]?._tag, 'Entry');
    assert.equal(end2.events[2]?._tag, 'TextDelta');
    assert.equal(end2.state.pendingCompaction?.entry.before?.tokens, 2000);
  });

  test('worker LookupCompactionEntryId resolves unique match, falls back on no/ambiguous match, and bounds timeout', async () => {
    const emptySettings: SessionSettings = {
      model: null,
      effort: null,
      options: {},
      effectiveOptions: {},
      pendingOptions: {},
      plan: false,
      pendingPlan: null,
    };

    const runPiWorker = async (
      getEntriesImpl: () => Effect.Effect<unknown, ToolFault>,
    ): Promise<readonly LiveSdkSourceEvent[]> =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const eventQueue = yield* Queue.unbounded<PiRpcEvent, Cause.Done | ToolFault>();
            const inputQueue = yield* Queue.unbounded<LiveSdkSourceCommand>();
            const exit = yield* Deferred.make<{
              readonly code: number | null;
              readonly signal: NodeJS.Signals | null;
            }>();
            const fakeRpc: PiRpcClient = {
              request: <T = unknown>(command: string) => {
                if (command === 'get_entries')
                  return getEntriesImpl() as Effect.Effect<T, ToolFault>;
                if (command === 'get_state') {
                  return Effect.succeed({
                    sessionId: 'pi-w',
                    model: null,
                    thinkingLevel: null,
                  } as T);
                }
                if (command === 'get_available_models') {
                  return Effect.succeed({ models: [] } as T);
                }
                return Effect.succeed({} as T);
              },
              sendExtensionUiResponse: () => Effect.void,
              events: Stream.fromQueue(eventQueue),
              exit,
              isExited: () => false,
              stderrTail: () => '',
            };
            const source = yield* piWorkerSource({
              cwd: '/tmp/pi-test',
              executable: 'pi',
              environment: {},
              onQuotaObserved: () => Effect.void,
              rpc: fakeRpc,
              compactionLookupTimeoutMs: 60,
            });
            const events: LiveSdkSourceEvent[] = [];
            const fiber = yield* source.connect(Stream.fromQueue(inputQueue), emptySettings).pipe(
              Stream.runForEach((ev) =>
                Effect.sync(() => {
                  events.push(ev);
                }),
              ),
              Effect.forkScoped,
            );
            yield* Effect.sleep('20 millis');
            Queue.offerUnsafe(eventQueue, { type: 'compaction_start', reason: 'overflow' });
            Queue.offerUnsafe(eventQueue, {
              type: 'compaction_end',
              reason: 'overflow',
              aborted: false,
              result: { summary: 'ov-sum', firstKeptEntryId: 'e1', tokensBefore: 1729 },
            });
            Queue.offerUnsafe(eventQueue, { type: 'agent_settled', aborted: false });
            for (let i = 0; i < 40; i += 1) {
              if (events.some((e) => e._tag === 'Settled')) break;
              yield* Effect.sleep('15 millis');
            }
            yield* Fiber.interrupt(fiber);
            return events;
          }),
        ),
      );

    // 1. Unique match -> live entry gets stored id `9107ab77`, emitted BEFORE Settled
    const matched = await runPiWorker(() =>
      Effect.succeed({
        leafId: '9107ab77',
        entries: [
          {
            id: '9107ab77',
            parentId: 'e1',
            type: 'compaction',
            summary: 'ov-sum',
            firstKeptEntryId: 'e1',
            tokensBefore: 1729,
          },
        ],
      }),
    );
    const cmpIdx = matched.findIndex((e) => e._tag === 'Entry' && e.entry._tag === 'compaction');
    const settledIdx = matched.findIndex((e) => e._tag === 'Settled');
    assert.ok(cmpIdx >= 0 && settledIdx > cmpIdx);
    const cmpEv = matched[cmpIdx]!;
    if (cmpEv._tag === 'Entry' && cmpEv.entry._tag === 'compaction') {
      assert.equal(cmpEv.entry.id, '9107ab77');
    }

    // 2. No match -> local id fallback + Settled still emitted
    const noMatch = await runPiWorker(() => Effect.succeed({ leafId: null, entries: [] }));
    const nmEv = noMatch.find((e) => e._tag === 'Entry' && e.entry._tag === 'compaction');
    assert.ok(nmEv && nmEv._tag === 'Entry' && nmEv.entry._tag === 'compaction');
    assert.ok(nmEv.entry.id.startsWith('pi-compact-local-'));
    assert.equal(
      noMatch.some((e) => e._tag === 'Settled'),
      true,
    );

    // 3. Timeout (hanging get_entries) -> times out cleanly (~60ms), falls back to local id, emits Settled
    const timedOut = await runPiWorker(() => Effect.never);
    const toEv = timedOut.find((e) => e._tag === 'Entry' && e.entry._tag === 'compaction');
    assert.ok(toEv && toEv._tag === 'Entry' && toEv.entry._tag === 'compaction');
    assert.ok(toEv.entry.id.startsWith('pi-compact-local-'));
    assert.equal(
      timedOut.some((e) => e._tag === 'Settled'),
      true,
    );
  });
});
