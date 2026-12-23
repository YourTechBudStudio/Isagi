import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { COMPACTION_NOTICE_CODES } from '../../drivers/sdk/index.js';
import {
  contextFromPiSessionStats,
  estimatePiMessagesContext,
  parsePiSessionStats,
} from './capabilities.js';
import { createInitialPiTurnState, stepPiTurn } from './turn.js';

describe('Pi live compaction deduplication, late start, and context estimates (Phase 2)', () => {
  test('emits exactly one notice for duplicate rejection in BOTH orders and maps Already compacted to nothing_to_compact', () => {
    const s0 = createInitialPiTurnState({
      sessionId: 'ses-1',
      isResume: false,
      activeModelContextWindow: 200_000,
    });
    const started = stepPiTurn(s0, { _tag: 'ManualCompactionStarted', nowMs: 100 });

    // Order 1: ManualCompactionFinished BEFORE compaction_end ("Already compacted")
    const r1 = stepPiTurn(started.state, {
      _tag: 'ManualCompactionFinished',
      ok: false,
      errorMessage: 'PiRpcError(compact): Already compacted',
      nowMs: 200,
    });
    const r2 = stepPiTurn(r1.state, {
      _tag: 'RpcEvent',
      event: {
        type: 'compaction_end',
        aborted: false,
        errorMessage: 'Compaction failed: Already compacted',
      },
      nowMs: 210,
    });
    const noticesOrder1 = [...r1.events, ...r2.events].filter((e) => e._tag === 'Notice');
    assert.equal(noticesOrder1.length, 1);
    assert.equal(
      noticesOrder1[0]?._tag === 'Notice' && noticesOrder1[0].code,
      COMPACTION_NOTICE_CODES.nothingToCompact,
    );
    assert.equal(noticesOrder1[0]?._tag === 'Notice' && noticesOrder1[0].text, '');

    // Order 2: compaction_end BEFORE ManualCompactionFinished
    const s1 = stepPiTurn(s0, { _tag: 'ManualCompactionStarted', nowMs: 300 });
    const e1 = stepPiTurn(s1.state, {
      _tag: 'RpcEvent',
      event: {
        type: 'compaction_end',
        aborted: false,
        errorMessage: 'Compaction failed: Summarization failed: 500',
      },
      nowMs: 400,
    });
    const e2 = stepPiTurn(e1.state, {
      _tag: 'ManualCompactionFinished',
      ok: false,
      errorMessage: 'Summarization failed: 500',
      nowMs: 410,
    });
    const noticesOrder2 = [...e1.events, ...e2.events].filter((e) => e._tag === 'Notice');
    assert.equal(noticesOrder2.length, 1);
    assert.equal(
      noticesOrder2[0]?._tag === 'Notice' && noticesOrder2[0].code,
      COMPACTION_NOTICE_CODES.failed,
    );
    assert.equal(noticesOrder2[0]?._tag === 'Notice' && noticesOrder2[0].text, '');
  });

  test('ignores a late compaction_start arriving after Settled', () => {
    const s0 = createInitialPiTurnState({
      sessionId: 'ses-1',
      isResume: false,
      activeModelContextWindow: 200_000,
    });
    const started = stepPiTurn(s0, { _tag: 'ManualCompactionStarted', nowMs: 100 });
    const finished = stepPiTurn(started.state, {
      _tag: 'ManualCompactionFinished',
      ok: false,
      errorMessage: 'Nothing to compact',
      nowMs: 150,
    });
    const lateStart = stepPiTurn(finished.state, {
      _tag: 'RpcEvent',
      event: { type: 'compaction_start', reason: 'manual' },
      nowMs: 200,
    });
    assert.deepEqual(lateStart.events, []);
  });

  test('estimatePiMessagesContext and contextFromPiSessionStats build groups and avoid 0 after compaction', () => {
    const messagesEstimate = estimatePiMessagesContext({
      messages: [
        {
          role: 'system',
          sections: {
            base: 'a'.repeat(4_000),
            project_context: 'm'.repeat(800),
          },
          toolsAdded: [{ name: 'read', schema: 't'.repeat(2_000) }],
        },
        { role: 'user', content: 'u'.repeat(1_200) },
      ],
    });
    assert.ok(messagesEstimate !== null);
    assert.ok(messagesEstimate.totalTokens > 1_500);

    const stats = parsePiSessionStats({
      sessionId: 's1',
      tokens: { input: 1_000, output: 100, cacheRead: 0, cacheWrite: 0, total: 1_100 },
      cost: 0.01,
      contextUsage: { tokens: null, contextWindow: 100_000, percent: null },
    });
    assert.ok(stats !== null);

    const payload = contextFromPiSessionStats(stats, 100_000, { messagesEstimate });
    assert.ok(payload !== null);
    assert.equal(payload.context.usedTokens, messagesEstimate.totalTokens);
    assert.equal(payload.context.estimated, true);
    assert.ok(payload.context.groups !== null);
    assert.equal(
      payload.context.groups.items.reduce((sum, g) => sum + g.tokens, 0),
      messagesEstimate.totalTokens,
    );
  });
});
