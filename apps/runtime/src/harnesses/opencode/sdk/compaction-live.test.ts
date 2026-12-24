import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { Effect } from 'effect';

import { COMPACTION_NOTICE_CODES } from '../../drivers/sdk/index.js';
import type { OpenCodeClient } from './client.js';
import { hydrateOpenCodeSession } from './hydrate.js';
import { createInitialOpenCodeTurnState, stepOpenCodeTurn } from './turn.js';

const baseSettings = {
  model: null,
  effort: null,
  options: {},
  effectiveOptions: {},
  pendingOptions: {},
  plan: false,
  pendingPlan: null,
};

describe('OpenCode live compaction outcomes, scaled after-size, and crash reload (Phase 2)', () => {
  test('classifies session.compaction.failed error.type into interrupted, nothing_to_compact, and failed with empty text', () => {
    const runFailure = (errType: string, message: string) => {
      const s0 = createInitialOpenCodeTurnState({
        rootSessionId: 'ses_1',
        settings: baseSettings,
      });
      const r1 = stepOpenCodeTurn(s0, {
        _tag: 'SseEvent',
        event: {
          type: 'session.compaction.started',
          created: 1000,
          data: { sessionID: 'ses_1', reason: 'manual', inputID: 'msg_1' },
        },
        nowMs: 1000,
      });
      return stepOpenCodeTurn(r1.state, {
        _tag: 'SseEvent',
        event: {
          type: 'session.compaction.failed',
          created: 1500,
          data: { sessionID: 'ses_1', error: { type: errType, message } },
        },
        nowMs: 1500,
      });
    };

    const aborted = runFailure('aborted', 'Compaction cancelled');
    const abortedNotice = aborted.events.find((e) => e._tag === 'Notice');
    assert.ok(abortedNotice && abortedNotice._tag === 'Notice');
    assert.equal(abortedNotice.code, COMPACTION_NOTICE_CODES.interrupted);
    assert.equal(abortedNotice.text, '');

    const unavailable = runFailure('compaction.unavailable', 'Nothing to compact yet');
    const unavailableNotice = unavailable.events.find((e) => e._tag === 'Notice');
    assert.ok(unavailableNotice && unavailableNotice._tag === 'Notice');
    assert.equal(unavailableNotice.code, COMPACTION_NOTICE_CODES.nothingToCompact);
    assert.equal(unavailableNotice.text, '');

    const providerErr = runFailure('provider_error', 'HTTP 500 raw provider stack trace');
    const failedNotice = providerErr.events.find((e) => e._tag === 'Notice');
    assert.ok(failedNotice && failedNotice._tag === 'Notice');
    assert.equal(failedNotice.code, COMPACTION_NOTICE_CODES.failed);
    assert.equal(failedNotice.text, '');
  });

  test('emits CompactionUpdated when ContextFetched arrives after session.compaction.ended', () => {
    const s0 = createInitialOpenCodeTurnState({
      rootSessionId: 'ses_1',
      settings: baseSettings,
    });
    const r1 = stepOpenCodeTurn(s0, {
      _tag: 'SseEvent',
      event: {
        type: 'session.compaction.started',
        created: 1000,
        data: { sessionID: 'ses_1', reason: 'manual', inputID: 'msg_cmp_1' },
      },
      nowMs: 1000,
    });
    const r2 = stepOpenCodeTurn(r1.state, {
      _tag: 'SseEvent',
      event: {
        type: 'session.compaction.ended',
        created: 4000,
        data: { sessionID: 'ses_1', reason: 'manual' },
      },
      nowMs: 4000,
    });
    assert.ok(r2.effects.some((eff) => eff._tag === 'RefreshContext'));

    const r3 = stepOpenCodeTurn(r2.state, {
      _tag: 'ContextFetched',
      usage: {
        usedTokens: 8_632,
        estimated: true,
        maxTokens: 272_000,
        percentage: 3.2,
        groups: {
          estimated: true,
          items: [
            { kind: 'tools', tokens: 3_000 },
            { kind: 'system', tokens: 4_000 },
            { kind: 'summary', tokens: 1_632 },
          ],
        },
        autoCompactAtTokens: 231_200,
        mayCompactSooner: false,
        inputTokens: null,
        cachedTokens: null,
        outputTokens: null,
      },
      autoCompactAtTokens: 231_200,
      cacheHitRate: null,
    });

    const updated = r3.events.find((e) => e._tag === 'CompactionUpdated');
    assert.ok(updated && updated._tag === 'CompactionUpdated');
    assert.equal(updated.compaction.id, 'msg_cmp_1');
    assert.equal(updated.compaction.after?.tokens, 8_632);
    assert.equal(updated.compaction.after?.estimated, true);
  });

  test('hydrateOpenCodeSession does not mark a session killed mid-compaction (status: running) as rootExecuting', async () => {
    const fakeClient = {
      getSession: () =>
        Effect.succeed({
          id: 'ses_crash',
          parentID: null,
          model: null,
          busy: 5_000,
          idle: 1_000,
          archived: null,
        }),
      listMessages: () =>
        Effect.succeed({
          // OpenCode's GET /api/session/:id/message returns newest-first; fetchPaginatedOpenCodeMessages reverses it.
          data: [
            { type: 'compaction', id: 'cmp_stale', status: 'running', reason: 'manual' },
            { type: 'user', id: 'u1', content: 'hi' },
          ],
          nextCursor: null,
          previousCursor: null,
        }),
      listJobs: () => Effect.succeed([]),
      listPermissions: () => Effect.succeed([]),
      listForms: () => Effect.succeed([]),
      getContextUsage: () => Effect.succeed(null),
      listSessions: () => Effect.succeed([]),
      listChildSessions: () => Effect.succeed([]),
    } as unknown as OpenCodeClient;

    const hydrated = await Effect.runPromise(
      hydrateOpenCodeSession(fakeClient, 'ses_crash', { mode: 'resume' }),
    );
    assert.equal(hydrated.rootExecuting, false);
  });

  test('hydrateOpenCodeSession returns contextCalibration so resumed sessions scale post-compaction estimates', async () => {
    const fakeClient = {
      getSession: () =>
        Effect.succeed({
          id: 'ses_cal',
          parentID: null,
          model: null,
          busy: null,
          idle: 2_000,
          archived: null,
        }),
      listMessages: () => Effect.succeed({ data: [], nextCursor: null, previousCursor: null }),
      listJobs: () => Effect.succeed([]),
      listPermissions: () => Effect.succeed([]),
      listForms: () => Effect.succeed([]),
      getContextUsage: () =>
        Effect.succeed({
          windowLimit: 200_000,
          windowMeasured: 100_000,
          estimatedTotal: 120_000,
          compacted: false,
          compactionTrigger: 180_000,
          promptSystemTokens: 20_000,
          promptToolTokens: 4_000,
          buckets: [{ name: 'messages', tokens: 96_000 }],
          sessionInput: null,
          sessionCacheRead: null,
        }),
      listSessions: () => Effect.succeed([]),
      listChildSessions: () => Effect.succeed([]),
    } as unknown as OpenCodeClient;

    const hydrated = await Effect.runPromise(
      hydrateOpenCodeSession(fakeClient, 'ses_cal', { mode: 'resume' }),
    );
    assert.deepEqual(hydrated.contextCalibration, {
      measuredBefore: 100_000,
      estimatedTotalBefore: 120_000,
    });
  });
});
