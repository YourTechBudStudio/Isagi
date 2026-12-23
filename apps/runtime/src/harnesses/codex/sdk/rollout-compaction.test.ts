import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { Effect, Stream } from 'effect';

import { readCodexThreadHistory } from './attach.js';
import { parseCodexRolloutCompactionSizes } from './rollout-compaction.js';
import type { Rpc } from './rpc.js';
import { completedEntries } from './transcript.js';

const jsonl = (rows: readonly Record<string, unknown>[]): string =>
  rows.map((r) => JSON.stringify(r)).join('\n');

describe('Codex compaction history and rollout sizes', () => {
  test('parses rollout sizes by item_completed id, skips zero-input estimate, and never reads past next compaction', () => {
    const rollout = jsonl([
      // Compaction 1 (with real next input)
      {
        type: 'compacted',
        payload: {
          latest_token_usage_record: { usage: { input_tokens: 27_842, output_tokens: 108 } },
        },
      },
      // Immediate zero-input estimate (must be skipped!)
      {
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { last_token_usage: { input_tokens: 0, output_tokens: 0, total_tokens: 16_249 } },
        },
      },
      {
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          item: { type: 'ContextCompaction', id: 'cmp-1' },
        },
      },
      // Next real input
      {
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: { input_tokens: 13_609, output_tokens: 20, total_tokens: 13_629 },
          },
        },
      },
      // Compaction 2 (followed immediately by Compaction 3 with no reply between -> after must be null)
      {
        type: 'compacted',
        payload: {
          latest_token_usage_record: { usage: { input_tokens: 13_705, output_tokens: 40 } },
        },
      },
      {
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          item: { type: 'ContextCompaction', id: 'cmp-2' },
        },
      },
      // Compaction 3 (trailing, nothing after)
      {
        type: 'compacted',
        payload: {
          latest_token_usage_record: { usage: { input_tokens: 13_720, output_tokens: 35 } },
        },
      },
      {
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          item: { type: 'ContextCompaction', id: 'cmp-3' },
        },
      },
    ]);

    const sizes = parseCodexRolloutCompactionSizes(rollout, ['cmp-1', 'cmp-2', 'cmp-3']);
    assert.deepEqual(sizes.get('cmp-1'), {
      before: { tokens: 27_842, estimated: false, groups: null },
      after: { tokens: 13_609, estimated: true, groups: null },
    });
    assert.deepEqual(sizes.get('cmp-2'), {
      before: { tokens: 13_705, estimated: false, groups: null },
      after: null,
    });
    assert.deepEqual(sizes.get('cmp-3'), {
      before: { tokens: 13_720, estimated: false, groups: null },
      after: null,
    });
  });

  test('legacy threads match by ordinal only when counts match, else null sizes (excluded from live-to-reload id parity)', () => {
    const legacyRollout = jsonl([
      {
        type: 'compacted',
        payload: {
          latest_token_usage_record: { usage: { input_tokens: 15_000, output_tokens: 50 } },
        },
      },
      {
        type: 'event_msg',
        payload: { type: 'context_compacted' },
      },
    ]);

    // Matching count (1 === 1) -> ordinal match works
    const matched = parseCodexRolloutCompactionSizes(legacyRollout, ['item-3']);
    assert.deepEqual(matched.get('item-3')?.before, {
      tokens: 15_000,
      estimated: false,
      groups: null,
    });

    // Mismatched count (1 !== 2) -> no guessing, returns empty
    const mismatched = parseCodexRolloutCompactionSizes(legacyRollout, ['item-3', 'item-7']);
    assert.equal(mismatched.size, 0);
  });

  test('readCodexThreadHistory projects manual, auto, legacy fallback duration, unreadable rollout fallback, and non-legacy live/reload id parity', async () => {
    const turns = [
      {
        id: 't1',
        durationMs: 500,
        items: [
          { type: 'userMessage', id: 'u1', content: [{ type: 'text', text: 'Hello' }] },
          { type: 'agentMessage', id: 'a1', text: 'Hi' },
        ],
      },
      // Manual compaction (alone in its turn)
      {
        id: 't2',
        durationMs: 5_679,
        items: [
          {
            type: 'contextCompaction',
            id: '01a2a1be-cmp-manual',
            startedAtMs: 1_700_000_000_000,
            completedAtMs: 1_700_000_005_484,
          },
        ],
      },
      // Auto compaction (shares turn with userMessage + agentMessage)
      {
        id: 't3',
        durationMs: 3_990,
        items: [
          { type: 'userMessage', id: 'u2', content: [{ type: 'text', text: 'Continue' }] },
          { type: 'contextCompaction', id: 'item-3', startedAtMs: null, completedAtMs: null },
          { type: 'agentMessage', id: 'a2', text: 'Done' },
        ],
      },
    ];

    const fakeRpc: Rpc = {
      request: (method) => {
        if (method === 'thread/turns/list') {
          return Effect.succeed({ data: turns, nextCursor: null });
        }
        return Effect.succeed({ thread: { cwd: '/tmp', path: '/tmp/missing.jsonl' } });
      },
      notify: () => Effect.void,
      notifications: Stream.empty,
    };

    // Unreadable rollout must NOT fail attach/rewind; yields null sizes
    const { history } = await Effect.runPromise(
      readCodexThreadHistory(fakeRpc, 'thread-1', {
        rolloutPath: '/tmp/missing.jsonl',
        readRolloutFile: async () => {
          throw new Error('ENOENT');
        },
      }),
    );

    assert.deepEqual(
      history.map((e) =>
        e._tag === 'prompt'
          ? `prompt:${e.text}`
          : e._tag === 'text'
            ? `text:${e.text}`
            : e._tag === 'compaction'
              ? `compaction:${e.id}:${e.trigger}:${e.durationMs}:${e.before === null}:${e.after === null}`
              : e._tag,
      ),
      [
        'prompt:Hello',
        'text:Hi',
        'compaction:01a2a1be-cmp-manual:manual:5484:true:true',
        'prompt:Continue',
        'compaction:item-3:auto:3990:true:true',
        'text:Done',
      ],
    );

    // Non-legacy live item produces the exact same id as restored history
    const liveEntries = completedEntries(
      {
        type: 'contextCompaction',
        id: '01a2a1be-cmp-manual',
        startedAtMs: 1_700_000_000_000,
        completedAtMs: 1_700_000_005_484,
      },
      null,
      false,
    );
    assert.equal(liveEntries[0]?._tag, 'compaction');
    if (liveEntries[0]?._tag === 'compaction') {
      assert.equal(liveEntries[0].id, '01a2a1be-cmp-manual');
      assert.equal(liveEntries[0].durationMs, 5_484);
    }
  });
});
