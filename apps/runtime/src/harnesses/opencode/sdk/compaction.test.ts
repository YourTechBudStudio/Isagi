import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { Cause, Deferred, Effect, Fiber, Queue, Stream } from 'effect';

import type {
  LiveSdkSourceCommand,
  LiveSdkSourceEvent,
  SessionSettings,
} from '../../drivers/sdk/contract.js';
import type { DetachedProcessExit } from '../../drivers/sdk/process.js';
import type { OpenCodeClient, OpenCodeSessionInfo, OpenCodeV2Event } from './client.js';
import { projectOpenCodeMessagesToEntries } from './hydrate.js';
import { createInitialOpenCodeTurnState, stepOpenCodeTurn } from './turn.js';
import { openCodeWorkerSource } from './worker.js';

const baseSettings: SessionSettings = {
  model: null,
  effort: null,
  options: {},
  effectiveOptions: {},
  pendingOptions: {},
  plan: false,
  pendingPlan: null,
};

describe('OpenCode compaction history and live lookup ordering', () => {
  test('projects completed manual/auto/consecutive/trailing compactions, skips failed/running, never reads after past next compaction', () => {
    const messages = [
      { type: 'user', id: 'u1', text: 'First prompt', time: { created: 1000 } },
      {
        type: 'assistant',
        id: 'a1',
        time: { created: 1100, completed: 1200 },
        content: [{ type: 'text', text: 'First reply' }],
        tokens: { input: 1000, output: 100, cache: { read: 7000, write: 460 } },
      },
      // Failed compaction (must be skipped!)
      {
        type: 'compaction',
        id: 'cmp-failed',
        status: 'failed',
        reason: 'manual',
        time: { created: 1300 },
      },
      // Running compaction (must be skipped!)
      {
        type: 'compaction',
        id: 'cmp-running',
        status: 'running',
        reason: 'manual',
        time: { created: 1400 },
      },
      // Completed manual compaction
      {
        type: 'compaction',
        id: 'msg_cmp1',
        status: 'completed',
        reason: 'manual',
        time: { created: 1500 },
      },
      { type: 'user', id: 'u2', text: 'Second prompt', time: { created: 2000 } },
      // Completed auto compaction between u2 and a2
      {
        type: 'compaction',
        id: 'msg_cmp2',
        status: 'completed',
        reason: 'auto',
        time: { created: 2100 },
      },
      {
        type: 'assistant',
        id: 'a2',
        time: { created: 2200, completed: 2300 },
        content: [{ type: 'text', text: 'Second reply' }],
        tokens: { input: 500, output: 50, cache: { read: 4000, write: 100 } },
      },
      // Trailing completed compaction (nothing after -> after: null)
      {
        type: 'compaction',
        id: 'msg_cmp3',
        status: 'completed',
        reason: 'manual',
        time: { created: 3000 },
      },
    ];

    const projected = projectOpenCodeMessagesToEntries(messages, 'resume');
    assert.deepEqual(
      projected.entries.map(({ entry }) =>
        entry._tag === 'prompt'
          ? `prompt:${entry.text}`
          : entry._tag === 'text'
            ? `text:${entry.text}`
            : entry._tag === 'compaction'
              ? `compaction:${entry.id}:${entry.trigger}:${entry.before?.tokens ?? 'null'}->${entry.after?.tokens ?? 'null'}:${entry.after?.estimated ?? 'null'}`
              : entry._tag,
      ),
      [
        'prompt:First prompt',
        'text:First reply',
        // msg_cmp1 has after=null because msg_cmp2 comes before a2!
        'compaction:msg_cmp1:manual:8460->null:null',
        'prompt:Second prompt',
        // msg_cmp2 has before=null (reset after msg_cmp1) and after=4600 (from a2, estimated)
        'compaction:msg_cmp2:auto:null->4600:true',
        'text:Second reply',
        'compaction:msg_cmp3:manual:4600->null:null',
      ],
    );
  });

  test('live manual compaction uses inputID matching restored message id', () => {
    let state = createInitialOpenCodeTurnState({
      rootSessionId: 'ses-1',
      settings: baseSettings,
    });
    const started = stepOpenCodeTurn(state, {
      _tag: 'SseEvent',
      event: {
        type: 'session.compaction.started',
        created: 1000,
        data: { sessionID: 'ses-1', reason: 'manual', inputID: 'msg_cmp1' },
      },
      nowMs: 1000,
    });
    state = started.state;
    assert.equal(started.effects.length, 0);

    const ended = stepOpenCodeTurn(state, {
      _tag: 'SseEvent',
      event: {
        type: 'session.compaction.ended',
        created: 4500,
        data: { sessionID: 'ses-1', reason: 'manual' },
      },
      nowMs: 4500,
    });
    const entryEv = ended.events.find((e) => e._tag === 'Entry');
    assert.ok(entryEv && entryEv._tag === 'Entry' && entryEv.entry._tag === 'compaction');
    if (entryEv && entryEv._tag === 'Entry' && entryEv.entry._tag === 'compaction') {
      assert.equal(entryEv.entry.id, 'msg_cmp1');
      assert.equal(entryEv.entry.trigger, 'manual');
      assert.equal(entryEv.entry.durationMs, 3500);
    }
  });

  test('live auto compaction starts lookup at started, holds reply and Settled while pending, and falls back to local id on lookup failure/timeout', () => {
    let state = createInitialOpenCodeTurnState({
      rootSessionId: 'ses-auto',
      settings: baseSettings,
    });

    // 1. session.compaction.started (auto, no inputID) triggers LookupAutoCompactionId immediately
    const started = stepOpenCodeTurn(state, {
      _tag: 'SseEvent',
      event: {
        type: 'session.compaction.started',
        created: 1000,
        data: { sessionID: 'ses-auto', reason: 'auto' },
      },
      nowMs: 1000,
    });
    state = started.state;
    const lookupEff = started.effects.find((e) => e._tag === 'LookupAutoCompactionId');
    assert.ok(lookupEff);

    // 2. session.compaction.ended arrives before lookup finishes -> entry held
    const ended = stepOpenCodeTurn(state, {
      _tag: 'SseEvent',
      event: {
        type: 'session.compaction.ended',
        created: 2500,
        data: { sessionID: 'ses-auto', reason: 'auto' },
      },
      nowMs: 2500,
    });
    state = ended.state;
    assert.equal(
      ended.events.some((e) => e._tag === 'Entry'),
      false,
    );

    // 3. A reply arrives while lookup is STILL pending -> held in order!
    const replyStep = stepOpenCodeTurn(state, {
      _tag: 'SseEvent',
      event: {
        type: 'session.text.delta',
        created: 2600,
        data: { sessionID: 'ses-auto', messageID: 'msg_a1', delta: 'Hello after compact' },
      },
      nowMs: 2600,
    });
    state = replyStep.state;
    assert.deepEqual(replyStep.events, []);

    // 4. Lookup resolves with stored id -> emits Entry(compaction) BEFORE the held TextDelta!
    const resolved = stepOpenCodeTurn(state, {
      _tag: 'AutoCompactionIdResolved',
      lookupId: lookupEff.lookupId,
      compactionId: 'msg_auto_stored',
      nowMs: 2700,
    });
    assert.equal(resolved.events[0]?._tag, 'Entry');
    if (resolved.events[0]?._tag === 'Entry' && resolved.events[0].entry._tag === 'compaction') {
      assert.equal(resolved.events[0].entry.id, 'msg_auto_stored');
      assert.equal(resolved.events[0].entry.trigger, 'auto');
      assert.equal(resolved.events[0].entry.durationMs, 1500);
    }
    assert.equal(resolved.events[1]?._tag, 'TextDelta');

    // 5. Timeout / failure (compactionId: null) falls back to local id and still releases held events
    let state2 = createInitialOpenCodeTurnState({
      rootSessionId: 'ses-timeout',
      settings: baseSettings,
    });
    const s2 = stepOpenCodeTurn(state2, {
      _tag: 'SseEvent',
      event: {
        type: 'session.compaction.started',
        created: 5000,
        data: { sessionID: 'ses-timeout', reason: 'auto' },
      },
      nowMs: 5000,
    });
    const l2 = s2.effects.find((e) => e._tag === 'LookupAutoCompactionId');
    assert.ok(l2);
    const e2 = stepOpenCodeTurn(s2.state, {
      _tag: 'SseEvent',
      event: {
        type: 'session.compaction.ended',
        created: 6000,
        data: { sessionID: 'ses-timeout', reason: 'auto' },
      },
      nowMs: 6000,
    });
    const r2 = stepOpenCodeTurn(e2.state, {
      _tag: 'AutoCompactionIdResolved',
      lookupId: l2.lookupId,
      compactionId: null,
      nowMs: 8000,
    });
    assert.equal(r2.events[0]?._tag, 'Entry');
    if (r2.events[0]?._tag === 'Entry' && r2.events[0].entry._tag === 'compaction') {
      assert.ok(r2.events[0].entry.id.startsWith('opencode-compact-local-'));
    }
  });

  test('overlapping compactions flush prior pending entry + held events without losing them, and started null retries once at ended', () => {
    let state = createInitialOpenCodeTurnState({
      rootSessionId: 'ses-ov',
      settings: baseSettings,
    });

    // Compaction 1 starts and ends while lookup is pending, then a reply arrives
    const s1 = stepOpenCodeTurn(state, {
      _tag: 'SseEvent',
      event: {
        type: 'session.compaction.started',
        created: 1000,
        data: { sessionID: 'ses-ov', reason: 'auto' },
      },
      nowMs: 1000,
    });
    const e1 = stepOpenCodeTurn(s1.state, {
      _tag: 'SseEvent',
      event: {
        type: 'session.compaction.ended',
        created: 1500,
        data: { sessionID: 'ses-ov', reason: 'auto' },
      },
      nowMs: 1500,
    });
    const r1 = stepOpenCodeTurn(e1.state, {
      _tag: 'SseEvent',
      event: {
        type: 'session.text.delta',
        created: 1600,
        data: { sessionID: 'ses-ov', messageID: 'm1', delta: 'held-reply' },
      },
      nowMs: 1600,
    });
    assert.deepEqual(r1.events, []);

    // Second `session.compaction.started` while holding -> flushes first entry + held reply BEFORE starting #2!
    const s2 = stepOpenCodeTurn(r1.state, {
      _tag: 'SseEvent',
      event: {
        type: 'session.compaction.started',
        created: 1700,
        data: { sessionID: 'ses-ov', reason: 'auto' },
      },
      nowMs: 1700,
    });
    assert.equal(s2.events[0]?._tag, 'Entry');
    assert.equal(s2.events[1]?._tag, 'TextDelta');
    assert.equal(s2.events[2]?._tag, 'CompactionState');

    // `session.compaction.failed` while holding -> flushes held entry + reply and does NOT re-capture them!
    const failed = stepOpenCodeTurn(r1.state, {
      _tag: 'SseEvent',
      event: {
        type: 'session.compaction.failed',
        created: 1750,
        data: { sessionID: 'ses-ov', error: { message: 'boom' } },
      },
      nowMs: 1750,
    });
    assert.equal(failed.events[0]?._tag, 'Entry');
    assert.equal(failed.events[1]?._tag, 'TextDelta');
    assert.equal(
      failed.events.some((ev) => ev._tag === 'Notice'),
      true,
    );
    assert.deepEqual(failed.state.heldEvents, []);

    // Retry at `ended` when `started` lookup returned null before message was persisted
    const sRetry = stepOpenCodeTurn(state, {
      _tag: 'SseEvent',
      event: {
        type: 'session.compaction.started',
        created: 2000,
        data: { sessionID: 'ses-ov', reason: 'auto' },
      },
      nowMs: 2000,
    });
    const firstLookup = sRetry.effects.find((ef) => ef._tag === 'LookupAutoCompactionId')!;
    const nullAtStart = stepOpenCodeTurn(sRetry.state, {
      _tag: 'AutoCompactionIdResolved',
      lookupId: firstLookup.lookupId,
      compactionId: null,
      nowMs: 2050,
    });
    const endedRetry = stepOpenCodeTurn(nullAtStart.state, {
      _tag: 'SseEvent',
      event: {
        type: 'session.compaction.ended',
        created: 2500,
        data: { sessionID: 'ses-ov', reason: 'auto' },
      },
      nowMs: 2500,
    });
    const secondLookup = endedRetry.effects.find((ef) => ef._tag === 'LookupAutoCompactionId');
    assert.ok(secondLookup, 'expected retry LookupAutoCompactionId at ended');
    const resolvedRetry = stepOpenCodeTurn(endedRetry.state, {
      _tag: 'AutoCompactionIdResolved',
      lookupId: secondLookup.lookupId,
      compactionId: 'msg_retry_ok',
      nowMs: 2600,
    });
    assert.equal(
      resolvedRetry.events[0]?._tag === 'Entry' &&
        resolvedRetry.events[0].entry._tag === 'compaction'
        ? resolvedRetry.events[0].entry.id
        : null,
      'msg_retry_ok',
    );
  });

  test('worker LookupAutoCompactionId resolves unique match, falls back on ambiguous/no match, and bounds timeout', async () => {
    const runWorkerScenario = async (
      lookupMessagesImpl: OpenCodeClient['listMessages'],
    ): Promise<readonly LiveSdkSourceEvent[]> =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            let hydrated = false;
            const listMessagesImpl: OpenCodeClient['listMessages'] = (sid, opts) => {
              if (!hydrated) {
                hydrated = true;
                return Effect.succeed({ data: [], nextCursor: null, previousCursor: null });
              }
              return lookupMessagesImpl(sid, opts);
            };
            const sseQueue = yield* Queue.unbounded<OpenCodeV2Event, Cause.Done>();
            const inputQueue = yield* Queue.unbounded<LiveSdkSourceCommand>();
            const serverExit = yield* Deferred.make<DetachedProcessExit>();
            const fakeSession: OpenCodeSessionInfo = {
              id: 'ses-w',
              parentID: null,
              title: null,
              agent: null,
              model: null,
              directory: '/tmp/oc-test',
              created: 0,
              updated: 0,
              busy: null,
              idle: null,
              archived: null,
            };
            const fakeClient: OpenCodeClient = {
              getModels: () => Effect.succeed([]),
              getDefaultModel: () => Effect.succeed(null),
              getProviders: () => Effect.succeed([]),
              getAgents: () => Effect.succeed([]),
              getSkills: () => Effect.succeed([]),
              createSession: () => Effect.succeed(fakeSession),
              getSession: () => Effect.succeed(fakeSession),
              listChildSessions: () => Effect.succeed([]),
              listMessages: listMessagesImpl,
              prompt: () => Effect.succeed({ id: 'inb-1' }),
              compact: () => Effect.void,
              interrupt: () => Effect.void,
              setAgent: () => Effect.void,
              setModel: () => Effect.void,
              getContextUsage: () => Effect.succeed(null),
              listJobs: () => Effect.succeed([]),
              cancelJob: () => Effect.void,
              listPermissions: () => Effect.succeed([]),
              replyPermission: () => Effect.void,
              listForms: () => Effect.succeed([]),
              replyForm: () => Effect.void,
              cancelForm: () => Effect.void,
              getDiff: () => Effect.succeed([]),
              stageRevert: () => Effect.succeed({ messageID: 'm1', files: [], diff: [] }),
              commitRevert: () => Effect.void,
              clearRevert: () => Effect.void,
              streamEvents: () => Stream.fromQueue(sseQueue),
            };
            const source = yield* openCodeWorkerSource({
              cwd: '/tmp/oc-test',
              executable: 'opencode',
              environment: {},
              sessionId: 'ses-w',
              onQuotaObserved: () => Effect.void,
              server: {
                baseUrl: 'http://127.0.0.1:1',
                authHeader: 'Basic test',
                directory: '/tmp/oc-test',
                exit: serverExit,
                isExited: () => false,
                stderrTail: () => '',
              },
              client: fakeClient,
              compactionLookupTimeoutMs: 60,
            });
            const events: LiveSdkSourceEvent[] = [];
            const fiber = yield* source.connect(Stream.fromQueue(inputQueue), baseSettings).pipe(
              Stream.runForEach((ev) =>
                Effect.sync(() => {
                  events.push(ev);
                }),
              ),
              Effect.forkScoped,
            );
            yield* Effect.sleep('20 millis');
            yield* Queue.offer(sseQueue, {
              type: 'session.compaction.started',
              created: 1000,
              data: { sessionID: 'ses-w', reason: 'auto' },
            });
            yield* Queue.offer(sseQueue, {
              type: 'session.compaction.ended',
              created: 1200,
              data: { sessionID: 'ses-w', reason: 'auto' },
            });
            yield* Queue.offer(sseQueue, {
              type: 'session.execution.succeeded',
              created: 1250,
              data: { sessionID: 'ses-w' },
            });
            for (let i = 0; i < 40; i += 1) {
              if (events.some((e) => e._tag === 'Entry' && e.entry._tag === 'compaction')) break;
              yield* Effect.sleep('15 millis');
            }
            yield* Fiber.interrupt(fiber);
            return events;
          }),
        ),
      );

    // 1. Unique match -> live entry gets stored id `msg_auto_exact`
    const matched = await runWorkerScenario(() =>
      Effect.succeed({
        data: [{ type: 'compaction', id: 'msg_auto_exact', reason: 'auto', status: 'running' }],
        nextCursor: null,
        previousCursor: null,
      }),
    );
    const matchedEntry = matched.find((e) => e._tag === 'Entry' && e.entry._tag === 'compaction');
    assert.ok(
      matchedEntry && matchedEntry._tag === 'Entry' && matchedEntry.entry._tag === 'compaction',
    );
    assert.equal(matchedEntry.entry.id, 'msg_auto_exact');

    // 2. Ambiguous (2 candidates) -> falls back to local id
    const ambiguous = await runWorkerScenario(() =>
      Effect.succeed({
        data: [
          { type: 'compaction', id: 'msg_a', reason: 'auto', status: 'completed' },
          { type: 'compaction', id: 'msg_b', reason: 'auto', status: 'running' },
        ],
        nextCursor: null,
        previousCursor: null,
      }),
    );
    const ambEntry = ambiguous.find((e) => e._tag === 'Entry' && e.entry._tag === 'compaction');
    assert.ok(ambEntry && ambEntry._tag === 'Entry' && ambEntry.entry._tag === 'compaction');
    assert.ok(ambEntry.entry.id.startsWith('opencode-compact-local-'));

    // 3. Timeout (hanging listMessages) -> times out cleanly (~60ms) and falls back to local id
    const timedOut = await runWorkerScenario(() => Effect.never);
    const toEntry = timedOut.find((e) => e._tag === 'Entry' && e.entry._tag === 'compaction');
    assert.ok(toEntry && toEntry._tag === 'Entry' && toEntry.entry._tag === 'compaction');
    assert.ok(toEntry.entry.id.startsWith('opencode-compact-local-'));
  });
});
