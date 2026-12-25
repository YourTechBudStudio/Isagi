import assert from 'node:assert/strict';
import test from 'node:test';

import { Deferred } from 'effect';

import type { SessionSettings } from '../../drivers/sdk/contract.js';
import {
  createInitialOpenCodeTurnState,
  OPENCODE_SETTLE_FALLBACK_MS,
  stepOpenCodeTurn,
  type InterruptDecision,
  type OpenCodeTurnAction,
  type OpenCodeTurnState,
  type OpenCodeChildState,
} from './turn.js';

const BASE_SETTINGS: SessionSettings = {
  model: 'mock/m1',
  effort: null,
  options: { agent: 'build' },
  effectiveOptions: { agent: 'build' },
  pendingOptions: {},
  plan: false,
  pendingPlan: null,
};

function makeState(rootSessionId = 'ses_root'): OpenCodeTurnState {
  return createInitialOpenCodeTurnState({
    rootSessionId,
    settings: BASE_SETTINGS,
    activeModelLimitContext: 100_000,
  });
}

function apply(state: OpenCodeTurnState, action: OpenCodeTurnAction) {
  return stepOpenCodeTurn(state, action);
}

test('signal-based settlement waits for RefreshJobs (descendants=true) and settles once after grandchild job finishes', () => {
  let s = makeState();
  s = apply(s, { _tag: 'PromptAccepted', cmdId: 'p1', inboxId: 'msg_1' }).state;
  s = apply(s, {
    _tag: 'SseEvent',
    event: { type: 'session.execution.started', data: { sessionID: 'ses_root' }, created: 1 },
    nowMs: 1,
  }).state;
  s = apply(s, {
    _tag: 'SseEvent',
    event: {
      type: 'session.inbox.delivered',
      data: { sessionID: 'ses_root', inboxID: 'msg_1' },
      created: 2,
    },
    nowMs: 2,
  }).state;

  // Root execution succeeds -> must request RefreshJobs instead of settling immediately
  const r1 = apply(s, {
    _tag: 'SseEvent',
    event: { type: 'session.execution.succeeded', data: { sessionID: 'ses_root' }, created: 3 },
    nowMs: 3,
  });
  s = r1.state;
  assert.equal(
    r1.events.some((e) => e._tag === 'Settled'),
    false,
  );
  assert.deepEqual(r1.effects, [
    { _tag: 'RefreshJobs', rootSessionId: 'ses_root', refreshId: s.jobsRefreshId },
  ]);

  // Refresh discovers a grandchild job still running -> does NOT settle and arms 5s re-poll fallback
  const r2 = apply(s, {
    _tag: 'JobsRefreshed',
    refreshId: s.jobsRefreshId,
    ok: true,
    runningJobIds: new Set(['sh_grandchild']),
    nowMs: 4,
  });
  s = r2.state;
  assert.equal(
    r2.events.some((e) => e._tag === 'Settled'),
    false,
  );
  assert.equal(s.descendantJobIds.has('sh_grandchild'), true);
  assert.ok(r2.effects.some((e) => e._tag === 'StartFallback'));

  // 5s timer fires while only refresh-known descendant job holds the turn -> reducer requests a new RefreshJobs!
  const rPoll = apply(s, { _tag: 'FallbackElapsed', fallbackId: s.fallbackId });
  s = rPoll.state;
  assert.deepEqual(rPoll.effects, [
    { _tag: 'RefreshJobs', rootSessionId: 'ses_root', refreshId: s.jobsRefreshId },
  ]);

  // Grandchild completes -> second refresh returns empty -> settles immediately!
  const r3 = apply(s, {
    _tag: 'JobsRefreshed',
    refreshId: s.jobsRefreshId,
    ok: true,
    runningJobIds: new Set(),
    nowMs: 5,
  });
  s = r3.state;
  assert.equal(
    r3.events.some((e) => e._tag === 'Settled'),
    true,
  );
  assert.equal(s.turnOpen, false);
  assert.equal(s.finalSettledEmitted, true);
});

test('PromptAccepted arms 5s fallback when root never starts executing, inbox.enqueued resets it, and FallbackElapsed settles', () => {
  let s = makeState();
  // Prompt accepted while root never starts executing -> immediately arms fallbackId=1
  const r0 = apply(s, { _tag: 'PromptAccepted', cmdId: 'p1', inboxId: 'msg_stuck' });
  s = r0.state;
  assert.deepEqual(r0.effects, [
    { _tag: 'StartFallback', fallbackId: 1, delayMs: OPENCODE_SETTLE_FALLBACK_MS },
  ]);

  // Another inbox.enqueued while still idle resets the fallback to fallbackId=2
  const rReset = apply(s, {
    _tag: 'SseEvent',
    event: {
      type: 'session.inbox.enqueued',
      data: {
        sessionID: 'ses_root',
        inboxID: 'msg_stuck_2',
        item: { type: 'user', payload: { text: 'steer' } },
      },
      created: 1,
    },
    nowMs: 1,
  });
  s = rReset.state;
  assert.deepEqual(rReset.effects, [
    { _tag: 'CancelFallback' },
    { _tag: 'StartFallback', fallbackId: 2, delayMs: OPENCODE_SETTLE_FALLBACK_MS },
  ]);

  // Stale fallbackId=1 is ignored
  const stale = apply(s, { _tag: 'FallbackElapsed', fallbackId: 1 });
  assert.equal(stale.events.length, 0);

  // Matching fallbackId=2 settles and emits LogFallbackSettled
  const fired = apply(s, { _tag: 'FallbackElapsed', fallbackId: 2 });
  assert.equal(
    fired.events.some((e) => e._tag === 'Settled'),
    true,
  );
  assert.equal(
    fired.effects.some((e) => e._tag === 'LogFallbackSettled'),
    true,
  );
  assert.equal(fired.state.finalSettledEmitted, true);
});

test('SSE session.inbox.delivered racing ahead of HTTP PromptAccepted emits Consumed immediately', () => {
  let s = makeState();
  const r1 = apply(s, {
    _tag: 'SseEvent',
    event: {
      type: 'session.inbox.delivered',
      data: { sessionID: 'ses_root', inboxID: 'msg_race' },
      created: 1,
    },
    nowMs: 1,
  });
  s = r1.state;
  assert.equal(s.deliveredUnmappedInboxIds.has('msg_race'), true);

  const r2 = apply(s, { _tag: 'PromptAccepted', cmdId: 'cmd_1', inboxId: 'msg_race' });
  assert.deepEqual(r2.events, [{ _tag: 'Consumed', ids: ['cmd_1'] }]);
  assert.equal(r2.state.emittedEntryKeys.has('prompt:msg_race'), true);
  assert.equal(r2.state.pendingRootInboxIds.has('msg_race'), false);
});

test('step.ended drives ContextUpdated (input + cache.read) while session.usage.updated updates cost/cacheHitRate ONLY', () => {
  let s = makeState();
  const r1 = apply(s, {
    _tag: 'SseEvent',
    event: {
      type: 'session.step.ended',
      data: {
        sessionID: 'ses_root',
        tokens: { input: 1000, output: 20, cache: { read: 200, write: 0 } },
      },
      created: 1,
    },
    nowMs: 1,
  });
  s = r1.state;
  const ctx1 = r1.events.find((e) => e._tag === 'ContextUpdated');
  assert.ok(ctx1 && ctx1._tag === 'ContextUpdated');
  assert.equal(ctx1.context.usedTokens, 1200);
  assert.equal(ctx1.context.percentage, 1.2);

  // Cumulative usage.updated has 50x bigger tokens -> must NOT touch usedTokens or percentage!
  const r2 = apply(s, {
    _tag: 'SseEvent',
    event: {
      type: 'session.usage.updated',
      data: {
        sessionID: 'ses_root',
        cost: 0.42,
        tokens: { input: 50_000, output: 1000, cache: { read: 50_000, write: 0 } },
      },
      created: 2,
    },
    nowMs: 2,
  });
  const ctx2 = r2.events.find((e) => e._tag === 'ContextUpdated');
  assert.ok(ctx2 && ctx2._tag === 'ContextUpdated');
  assert.equal(ctx2.context.usedTokens, 1200);
  assert.equal(ctx2.context.percentage, 1.2);
  assert.equal(ctx2.sessionCostUsd, 0.42);
  assert.equal(ctx2.cacheHitRate, 0.5);
});

test('child sessions isolate entries into SpawnRecord.entries (zero root Entry) and grandchildren are ignored', () => {
  let s = makeState();
  const r1 = apply(s, {
    _tag: 'SseEvent',
    event: {
      type: 'session.created',
      data: { sessionID: 'ses_child', parentID: 'ses_root', title: 'Research', agent: 'explore' },
      created: 1,
    },
    nowMs: 1,
  });
  s = r1.state;
  assert.equal(r1.events.length, 1);
  assert.equal(r1.events[0]?._tag, 'SpawnUpserted');

  // Grandchild is ignored
  const rGrand = apply(s, {
    _tag: 'SseEvent',
    event: {
      type: 'session.created',
      data: { sessionID: 'ses_grand', parentID: 'ses_child', title: 'Grandchild' },
      created: 2,
    },
    nowMs: 2,
  });
  assert.equal(rGrand.events.length, 0);
  assert.equal(rGrand.state.children.has('ses_grand'), false);

  // Child text.ended emits ONLY SpawnUpserted (never root Entry or TextDelta)
  const r2 = apply(s, {
    _tag: 'SseEvent',
    event: {
      type: 'session.text.ended',
      data: { sessionID: 'ses_child', assistantMessageID: 'm1', ordinal: 0, text: 'Found it' },
      created: 3,
    },
    nowMs: 3,
  });
  assert.equal(r2.events.length, 1);
  assert.equal(r2.events[0]?._tag, 'SpawnUpserted');
  assert.equal(r2.state.children.get('ses_child')?.entries.length, 1);
});

test('atomic InterruptRequested releases a held background-only turn locally with turnEnd(interrupted) + Settled', () => {
  let s = makeState();
  s = apply(s, { _tag: 'PromptAccepted', cmdId: 'p1', inboxId: 'msg_1' }).state;
  s = apply(s, {
    _tag: 'SseEvent',
    event: { type: 'session.execution.started', data: { sessionID: 'ses_root' }, created: 1 },
    nowMs: 1,
  }).state;
  s = apply(s, {
    _tag: 'SseEvent',
    event: {
      type: 'session.inbox.delivered',
      data: { sessionID: 'ses_root', inboxID: 'msg_1' },
      created: 2,
    },
    nowMs: 2,
  }).state;
  s = apply(s, {
    _tag: 'SseEvent',
    event: {
      type: 'experimental.job.updated',
      data: {
        info: {
          id: 'sh_1',
          kind: 'shell',
          sessionID: 'ses_root',
          status: 'running',
          title: 'sleep 30',
        },
      },
      created: 3,
    },
    nowMs: 3,
  }).state;
  s = apply(s, {
    _tag: 'SseEvent',
    event: { type: 'session.execution.succeeded', data: { sessionID: 'ses_root' }, created: 4 },
    nowMs: 4,
  }).state;

  // Held background-only turn: rootExecuting=false, turnOpen=true
  assert.equal(s.rootExecuting, false);
  assert.equal(s.turnOpen, true);

  const reply = Deferred.makeUnsafe<InterruptDecision>();
  const r = apply(s, { _tag: 'InterruptRequested', reply, nowMs: 100 });
  assert.equal(r.state.turnOpen, false);
  assert.equal(r.state.finalSettledEmitted, true);
  assert.equal(r.state.detachedJobIds.has('sh_1'), true);
  assert.ok(
    r.events.some(
      (e) => e._tag === 'Entry' && e.entry._tag === 'turnEnd' && e.entry.outcome === 'interrupted',
    ),
  );
  assert.ok(r.events.some((e) => e._tag === 'Settled'));
  assert.deepEqual(r.effects, [{ _tag: 'ResolveInterrupt', reply, decision: 'released_hold' }]);

  // Late root text.ended after finalSettledEmitted MUST be dropped (never emit root Entry after Settled)
  const late = apply(r.state, {
    _tag: 'SseEvent',
    event: {
      type: 'session.text.ended',
      data: { sessionID: 'ses_root', assistantMessageID: 'm_late', ordinal: 0, text: 'late' },
      created: 5,
    },
    nowMs: 5,
  });
  assert.equal(
    late.events.some((e) => e._tag === 'Entry'),
    false,
  );
});

test('rewindLatch suppresses session.revert.* and phantom session.execution.* events', () => {
  let s = makeState();
  s = apply(s, { _tag: 'RewindStarted' }).state;
  assert.equal(s.rewindLatch, true);

  const phantom = apply(s, {
    _tag: 'SseEvent',
    event: { type: 'session.execution.started', data: { sessionID: 'ses_root' }, created: 1 },
    nowMs: 1,
  });
  assert.equal(phantom.state.rootExecuting, false);
  assert.equal(phantom.state.turnOpen, false);

  const finished = apply(phantom.state, { _tag: 'RewindFinished' });
  assert.equal(finished.state.rewindLatch, false);
});

test('execution.failed triggers QuotaObserved on 429 rate limit and Notice on provider.no-route', () => {
  let s = makeState();
  s = apply(s, {
    _tag: 'SseEvent',
    event: { type: 'session.execution.started', data: { sessionID: 'ses_root' }, created: 1 },
    nowMs: 1,
  }).state;

  const rateLimit = apply(s, {
    _tag: 'SseEvent',
    event: {
      type: 'session.execution.failed',
      data: {
        sessionID: 'ses_root',
        error: {
          type: 'provider.rate_limit',
          message: '429 slow down',
          status: 429,
          retryAfterMs: 5000,
        },
      },
      created: 2,
    },
    nowMs: 1000,
  });
  assert.ok(rateLimit.effects.some((e) => e._tag === 'QuotaObserved' && e.rejected === true));
  assert.ok(
    rateLimit.events.some(
      (e) => e._tag === 'Entry' && e.entry._tag === 'turnEnd' && e.entry.outcome === 'usage_limit',
    ),
  );

  let s2 = makeState();
  s2 = apply(s2, {
    _tag: 'SseEvent',
    event: { type: 'session.execution.started', data: { sessionID: 'ses_root' }, created: 1 },
    nowMs: 1,
  }).state;
  const noRoute = apply(s2, {
    _tag: 'SseEvent',
    event: {
      type: 'session.execution.failed',
      data: {
        sessionID: 'ses_root',
        error: { type: 'provider.no-route', message: 'Model unavailable: mock/missing' },
      },
      created: 2,
    },
    nowMs: 2,
  });
  assert.ok(
    noRoute.events.some(
      (e) => e._tag === 'Entry' && e.entry._tag === 'turnEnd' && e.entry.outcome === 'api_error',
    ),
  );
  assert.ok(noRoute.events.some((e) => e._tag === 'Notice' && e.code === 'provider.no-route'));
});

test('PromptRejected during active execution emits only Notice and keeps the live turn open', () => {
  let s = makeState();
  s = apply(s, {
    _tag: 'SseEvent',
    event: { type: 'session.execution.started', data: { sessionID: 'ses_root' }, created: 1 },
    nowMs: 1,
  }).state;

  const rejected = apply(s, {
    _tag: 'PromptRejected',
    code: 'OpenCodePromptFailed',
    text: 'Steer rejected',
    nowMs: 2,
  });
  assert.equal(rejected.state.turnOpen, true);
  assert.equal(rejected.state.rootExecuting, true);
  assert.equal(rejected.state.finalSettledEmitted, false);
  assert.equal(rejected.events.length, 1);
  assert.equal(rejected.events[0]?._tag, 'Notice');
});

test('stale or failed JobsRefreshed never settles early or drops SSE-known root jobs', () => {
  let s = makeState();
  s = apply(s, {
    _tag: 'SseEvent',
    event: { type: 'session.execution.started', data: { sessionID: 'ses_root' }, created: 1 },
    nowMs: 1,
  }).state;
  const r1 = apply(s, {
    _tag: 'SseEvent',
    event: { type: 'session.execution.succeeded', data: { sessionID: 'ses_root' }, created: 2 },
    nowMs: 2,
  });
  s = r1.state;
  assert.equal(s.jobsRefreshPending, true);

  // Failed refresh arms 5s fallback instead of settling early
  const failed = apply(s, {
    _tag: 'JobsRefreshed',
    refreshId: s.jobsRefreshId,
    ok: false,
    runningJobIds: new Set(),
    nowMs: 3,
  });
  assert.equal(
    failed.events.some((e) => e._tag === 'Settled'),
    false,
  );
  assert.ok(failed.effects.some((e) => e._tag === 'StartFallback'));

  // Stale refreshId after a new execution.started is ignored
  let s2 = makeState();
  s2 = apply(s2, {
    _tag: 'SseEvent',
    event: { type: 'session.execution.started', data: { sessionID: 'ses_root' }, created: 1 },
    nowMs: 1,
  }).state;
  s2 = apply(s2, {
    _tag: 'SseEvent',
    event: { type: 'session.execution.succeeded', data: { sessionID: 'ses_root' }, created: 2 },
    nowMs: 2,
  }).state;
  const oldRefreshId = s2.jobsRefreshId;
  s2 = apply(s2, {
    _tag: 'SseEvent',
    event: { type: 'session.execution.started', data: { sessionID: 'ses_root' }, created: 3 },
    nowMs: 3,
  }).state;
  const staleRes = apply(s2, {
    _tag: 'JobsRefreshed',
    refreshId: oldRefreshId,
    ok: true,
    runningJobIds: new Set(),
    nowMs: 4,
  });
  assert.equal(staleRes.state.jobsVerifiedThisIdle, false);
  assert.equal(staleRes.events.length, 0);
});

test('HydratedDiff outside a turn never emits root Entry, and child permissions surface on the shelf with child sessionID', () => {
  const s = makeState();
  const diffRes = apply(s, {
    _tag: 'HydratedDiff',
    diff: {
      entries: [
        {
          key: 'text:m1:0',
          entry: { _tag: 'text', parentToolUseId: null, text: 'stale', createdAt: 1 },
        },
      ],
      spawns: [],
      children: new Map(),
      shells: new Map(),
      shellOutputUpdates: [],
      runningJobIds: new Set(),
      pendingPermissions: [],
      pendingForms: [],
      context: null,
      autoCompactAtTokens: null,
      cacheHitRate: null,
      rootExecuting: false,
    },
    nowMs: 10,
  });
  assert.equal(
    diffRes.events.some((e) => e._tag === 'Entry'),
    false,
  );

  // Child permission surfaces as InteractionRequested and tracks child sessionID
  let s2 = apply(s, {
    _tag: 'SseEvent',
    event: {
      type: 'session.created',
      data: { sessionID: 'ses_child', parentID: 'ses_root', title: 'Sub' },
      created: 1,
    },
    nowMs: 1,
  }).state;
  const permRes = apply(s2, {
    _tag: 'SseEvent',
    event: {
      type: 'permission.asked',
      data: {
        id: 'per_child_1',
        sessionID: 'ses_child',
        action: 'shell',
        resources: ['rm -rf /tmp/x'],
        save: [],
      },
      created: 2,
    },
    nowMs: 2,
  });
  assert.ok(
    permRes.events.some(
      (e) => e._tag === 'InteractionRequested' && e.interaction.requestId === 'per_child_1',
    ),
  );
  assert.equal(permRes.state.pendingPermissions.get('per_child_1')?.sessionID, 'ses_child');
});

test('jobsRefreshId is bumped on execution.interrupted, held InterruptRequested, and HydratedDiff so late refreshes are ignored', () => {
  const startInFlightRefresh = () => {
    let s = makeState();
    s = apply(s, {
      _tag: 'SseEvent',
      event: { type: 'session.execution.started', data: { sessionID: 'ses_root' }, created: 1 },
      nowMs: 1,
    }).state;
    s = apply(s, {
      _tag: 'SseEvent',
      event: { type: 'session.execution.succeeded', data: { sessionID: 'ses_root' }, created: 2 },
      nowMs: 2,
    }).state;
    assert.equal(s.jobsRefreshPending, true);
    return s;
  };

  // 1. HydratedDiff bumps jobsRefreshId
  const s1 = startInFlightRefresh();
  const oldId1 = s1.jobsRefreshId;
  const afterDiff = apply(s1, {
    _tag: 'HydratedDiff',
    diff: {
      entries: [],
      spawns: [],
      children: new Map(),
      shells: new Map(),
      shellOutputUpdates: [],
      runningJobIds: new Set(),
      pendingPermissions: [],
      pendingForms: [],
      context: null,
      autoCompactAtTokens: null,
      cacheHitRate: null,
      rootExecuting: false,
    },
    nowMs: 3,
  }).state;
  assert.notEqual(afterDiff.jobsRefreshId, oldId1);
  const late1 = apply(afterDiff, {
    _tag: 'JobsRefreshed',
    refreshId: oldId1,
    ok: true,
    runningJobIds: new Set(['sh_stale']),
    nowMs: 4,
  });
  assert.equal(late1.state.descendantJobIds.has('sh_stale'), false);

  // 2. Held InterruptRequested bumps jobsRefreshId
  const s2 = startInFlightRefresh();
  const oldId2 = s2.jobsRefreshId;
  const reply = Deferred.makeUnsafe<InterruptDecision>();
  const afterInt = apply(s2, { _tag: 'InterruptRequested', reply, nowMs: 3 }).state;
  assert.notEqual(afterInt.jobsRefreshId, oldId2);

  // 3. execution.interrupted bumps jobsRefreshId
  const s3 = startInFlightRefresh();
  const oldId3 = s3.jobsRefreshId;
  const afterExecInt = apply(s3, {
    _tag: 'SseEvent',
    event: { type: 'session.execution.interrupted', data: { sessionID: 'ses_root' }, created: 3 },
    nowMs: 3,
  }).state;
  assert.notEqual(afterExecInt.jobsRefreshId, oldId3);
});

test('InterruptRequested returns active_execution when root is running and idle when idle; non-live PromptRejected settles', () => {
  const sIdle = makeState();
  const idleReply = Deferred.makeUnsafe<InterruptDecision>();
  const rIdle = apply(sIdle, { _tag: 'InterruptRequested', reply: idleReply, nowMs: 1 });
  assert.deepEqual(rIdle.effects, [
    { _tag: 'ResolveInterrupt', reply: idleReply, decision: 'idle' },
  ]);

  const sRun = apply(sIdle, {
    _tag: 'SseEvent',
    event: { type: 'session.execution.started', data: { sessionID: 'ses_root' }, created: 2 },
    nowMs: 2,
  }).state;
  const runReply = Deferred.makeUnsafe<InterruptDecision>();
  const rRun = apply(sRun, { _tag: 'InterruptRequested', reply: runReply, nowMs: 3 });
  assert.deepEqual(rRun.effects, [
    { _tag: 'ResolveInterrupt', reply: runReply, decision: 'active_execution' },
  ]);

  const rejIdle = apply(sIdle, {
    _tag: 'PromptRejected',
    code: 'AttachmentUnreadable',
    text: 'Missing file',
    nowMs: 4,
  });
  assert.ok(rejIdle.events.some((e) => e._tag === 'Notice' && e.code === 'AttachmentUnreadable'));
  assert.ok(rejIdle.events.some((e) => e._tag === 'Settled'));
});

test('resumed child session revives to running, preserves original toolUseId, and completes with updated endedAt', () => {
  let s = makeState();

  // Turn 1: create child session and link initial toolUseId via session.tool.progress
  s = apply(s, {
    _tag: 'SseEvent',
    event: {
      type: 'session.created',
      data: { sessionID: 'ses_child', parentID: 'ses_root', title: 'Research', agent: 'explore' },
      created: 100,
    },
    nowMs: 100,
  }).state;
  const rLink = apply(s, {
    _tag: 'SseEvent',
    event: {
      type: 'session.tool.progress',
      data: { sessionID: 'ses_root', id: 'call_turn1', metadata: { sessionID: 'ses_child' } },
      created: 101,
    },
    nowMs: 101,
  });
  s = rLink.state;
  assert.equal(s.children.get('ses_child')?.toolUseId, 'call_turn1');
  assert.equal(rLink.events.length, 1);
  assert.equal(rLink.events[0]?._tag, 'SpawnUpserted');

  // Turn 1: child completes
  const rDone1 = apply(s, {
    _tag: 'SseEvent',
    event: { type: 'session.execution.succeeded', data: { sessionID: 'ses_child' }, created: 200 },
    nowMs: 200,
  });
  s = rDone1.state;
  assert.equal(s.children.get('ses_child')?.status, 'completed');
  assert.partialDeepStrictEqual(s.children.get('ses_child')?.stretches.at(-1), {
    state: 'ended',
    endedAt: 200,
  });
  const done1Spawn = rDone1.events.find((e) => e._tag === 'SpawnUpserted');
  assert.ok(done1Spawn && done1Spawn._tag === 'SpawnUpserted');
  assert.equal(done1Spawn.spawn.canStop, false);

  // Turn 2: session.tool.progress with a new toolUseId preserves call_turn1 and does not revive on its own
  const rProgress2 = apply(s, {
    _tag: 'SseEvent',
    event: {
      type: 'session.tool.progress',
      data: { sessionID: 'ses_root', id: 'call_turn2', metadata: { sessionID: 'ses_child' } },
      created: 300,
    },
    nowMs: 300,
  });
  s = rProgress2.state;
  assert.equal(s.children.get('ses_child')?.toolUseId, 'call_turn1');
  assert.equal(s.children.get('ses_child')?.status, 'completed');
  assert.equal(rProgress2.events.length, 0);

  // Turn 2: child session.execution.started revives the spawn while keeping call_turn1
  const rStart2 = apply(s, {
    _tag: 'SseEvent',
    event: { type: 'session.execution.started', data: { sessionID: 'ses_child' }, created: 301 },
    nowMs: 301,
  });
  s = rStart2.state;
  assert.equal(s.children.get('ses_child')?.toolUseId, 'call_turn1');
  assert.equal(s.children.get('ses_child')?.status, 'running');
  assert.equal(s.children.get('ses_child')?.stretches.at(-1)?.state, 'running');
  const reviveSpawn = rStart2.events.find((e) => e._tag === 'SpawnUpserted');
  assert.ok(reviveSpawn && reviveSpawn._tag === 'SpawnUpserted');
  assert.equal(reviveSpawn.spawn.toolUseId, 'call_turn1');
  assert.equal(reviveSpawn.spawn.status, 'running');
  assert.equal(reviveSpawn.spawn.stretches.at(-1)?.state, 'running');
  assert.equal(reviveSpawn.spawn.canStop, true);

  // Duplicate session.execution.started while already running is a no-op
  const rAlreadyRunning = apply(s, {
    _tag: 'SseEvent',
    event: { type: 'session.execution.started', data: { sessionID: 'ses_child' }, created: 302 },
    nowMs: 302,
  });
  s = rAlreadyRunning.state;
  assert.equal(rAlreadyRunning.events.length, 0);

  // Turn 2: child completes again with updated endedAt
  const rDone2 = apply(s, {
    _tag: 'SseEvent',
    event: { type: 'session.execution.succeeded', data: { sessionID: 'ses_child' }, created: 400 },
    nowMs: 400,
  });
  s = rDone2.state;
  assert.equal(s.children.get('ses_child')?.status, 'completed');
  assert.partialDeepStrictEqual(s.children.get('ses_child')?.stretches.at(-1), {
    state: 'ended',
    endedAt: 400,
  });

  // Late session.tool.progress arriving after completion must not flip the child back to running
  const rLateProgress = apply(s, {
    _tag: 'SseEvent',
    event: {
      type: 'session.tool.progress',
      data: { sessionID: 'ses_root', id: 'call_turn2', metadata: { sessionID: 'ses_child' } },
      created: 400,
    },
    nowMs: 400,
  });
  s = rLateProgress.state;
  assert.equal(s.children.get('ses_child')?.status, 'completed');
  assert.partialDeepStrictEqual(s.children.get('ses_child')?.stretches.at(-1), {
    state: 'ended',
    endedAt: 400,
  });
  assert.equal(rLateProgress.events.length, 0);

  // Turn 2: root session.tool.success for call_turn2 must not overwrite toolUseId
  const rToolSuccess2 = apply(s, {
    _tag: 'SseEvent',
    event: {
      type: 'session.tool.success',
      data: {
        sessionID: 'ses_root',
        id: 'call_turn2',
        content: [{ type: 'text', text: 'Done (sessionID: ses_child)' }],
        metadata: { sessionID: 'ses_child' },
      },
      created: 401,
    },
    nowMs: 401,
  });
  assert.equal(rToolSuccess2.state.children.get('ses_child')?.toolUseId, 'call_turn1');
  assert.equal(
    rToolSuccess2.events.some((e) => e._tag === 'SpawnUpserted'),
    false,
  );
});

test('hydrated completed or stopped child revives cleanly on session.execution.started', () => {
  for (const initialStatus of ['completed', 'stopped'] as const) {
    const s = createInitialOpenCodeTurnState({
      rootSessionId: 'ses_root',
      settings: BASE_SETTINGS,
      activeModelLimitContext: 100_000,
      children: new Map([
        [
          'ses_hydrated',
          {
            childSessionId: 'ses_hydrated',
            toolUseId: 'call_orig',
            title: 'Hydrated sub-agent',
            agent: 'explore',
            prompt: null,
            status: initialStatus,
            stretches: [{ state: 'ended', startedAt: 100, endedAt: 200 }],
            entries: [],
            streamingText: null,
            toolMeta: new Map(),
          },
        ],
      ]),
    });

    const rStart = apply(s, {
      _tag: 'SseEvent',
      event: {
        type: 'session.execution.started',
        data: { sessionID: 'ses_hydrated' },
        created: 500,
      },
      nowMs: 500,
    });
    assert.equal(rStart.state.children.get('ses_hydrated')?.status, 'running');
    assert.equal(rStart.state.children.get('ses_hydrated')?.stretches.at(-1)?.state, 'running');
    assert.equal(rStart.state.children.get('ses_hydrated')?.toolUseId, 'call_orig');
    const upserted = rStart.events.find((e) => e._tag === 'SpawnUpserted');
    assert.ok(upserted && upserted._tag === 'SpawnUpserted');
    assert.equal(upserted.spawn.status, 'running');
    assert.equal(upserted.spawn.stretches.at(-1)?.state, 'running');
    assert.equal(upserted.spawn.canStop, true);
    assert.equal(upserted.spawn.toolUseId, 'call_orig');
  }
});

test('a reconnect keeps what Isagi watched and adds only what happened while it was away', () => {
  type Stretches = OpenCodeChildState['stretches'];
  const child = (stretches: Stretches): OpenCodeChildState => ({
    childSessionId: 'ses_child',
    toolUseId: null,
    title: 'Research',
    agent: 'explore',
    prompt: null,
    status: stretches.at(-1)?.state === 'running' ? 'running' : 'completed',
    stretches,
    entries: [],
    streamingText: null,
    toolMeta: new Map(),
  });
  const reconnect = (watched: Stretches, stored: Stretches) => {
    const children = (stretches: Stretches) => new Map([['ses_child', child(stretches)]]);
    return apply(
      { ...makeState(), children: children(watched) },
      {
        _tag: 'HydratedDiff',
        diff: {
          entries: [],
          spawns: [],
          children: children(stored),
          shells: new Map(),
          shellOutputUpdates: [],
          runningJobIds: new Set(),
          pendingPermissions: [],
          pendingForms: [],
          context: null,
          autoCompactAtTokens: null,
          cacheHitRate: null,
          rootExecuting: false,
        },
        nowMs: 9_000_000,
      },
    ).state.children.get('ses_child')?.stretches;
  };
  const running = (startedAt: number) => ({ state: 'running', startedAt }) as const;
  const ended = (startedAt: number, endedAt: number) =>
    ({ state: 'ended', startedAt, endedAt }) as const;
  const unknown = (startedAt: number) =>
    ({ state: 'endUnknown', startedAt, lastSeenAt: null }) as const;

  assert.deepEqual(reconnect([running(1_100)], [ended(1_000, 61_000)]), [ended(1_100, 61_000)]);
  assert.deepEqual(reconnect([running(1_100)], [running(1_000)]), [running(1_100)]);
  // Finished before, prompted again unseen.
  assert.deepEqual(reconnect([ended(1_100, 5_000)], [unknown(1_000), ended(60_000, 70_000)]), [
    ended(1_100, 5_000),
    ended(60_000, 70_000),
  ]);
  // Finished and prompted again, both unseen: the time between is not work.
  for (const newest of [running(500_000), ended(500_000, 510_000)]) {
    assert.deepEqual(reconnect([running(1_100)], [unknown(1_000), newest]), [
      unknown(1_100),
      newest,
    ]);
  }
  // A message sent while it worked is not a new stretch.
  assert.deepEqual(reconnect([running(1_100)], [unknown(1_000), running(1_050)]), [running(1_100)]);
});

test("a child's work is timed by the server's event times, not by when Isagi hears of them", () => {
  let state = makeState();
  const hear = (type: string, created: number, nowMs: number) => {
    state = apply(state, {
      _tag: 'SseEvent',
      event: { type, data: { sessionID: 'ses_child', parentID: 'ses_root' }, created },
      nowMs,
    }).state;
  };
  hear('session.created', 1_000, 1_005);
  hear('session.execution.succeeded', 61_000, 9_000_000);
  assert.deepEqual(state.children.get('ses_child')?.stretches, [
    { state: 'ended', startedAt: 1_000, endedAt: 61_000 },
  ]);
});
