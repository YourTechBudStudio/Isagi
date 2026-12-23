import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { parseAgyTranscript } from '../transcript.js';
import type { AcpSessionUpdate } from './acp-updates.js';
import { alignAntigravityReplayWithSteps } from './compaction-align.js';
import { extractReplayTurnAnchors, replayToHistory } from './fluidcast-transcript.js';

const userChunk = (text: string): AcpSessionUpdate => ({
  kind: 'user_message_chunk',
  text,
  content: { type: 'text', text },
});

const agentChunk = (text: string, messageId: string): AcpSessionUpdate => ({
  kind: 'agent_message_chunk',
  text,
  content: { type: 'text', text },
  messageId,
});

const stepLog = (rows: readonly Record<string, unknown>[]) =>
  parseAgyTranscript(rows.map((r) => JSON.stringify(r)).join('\n'));

describe('Antigravity compaction alignment with transcript.jsonl', () => {
  test('splits glued /compact chunks, keeps /compact <text> prompt after entry, handles cancelled, two in a row, auto, and trailing', () => {
    const steps = stepLog([
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-23T07:16:00Z',
        content: '<USER_REQUEST>\nRemember PELICAN\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-23T07:16:02Z',
        input_tokens: 2000,
        cache_read_tokens: 8000,
        output_tokens: 20,
        content: 'ok',
      },
      // Manual /compact #1 (completed)
      {
        step_index: 2,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-23T07:16:10Z',
        content: '<USER_REQUEST>\n/compact\n</USER_REQUEST>',
      },
      {
        step_index: 3,
        source: 'SYSTEM',
        type: 'CHECKPOINT',
        status: 'DONE',
        created_at: '2026-12-23T07:16:15Z',
        input_tokens: 3000,
        cache_read_tokens: 10_000,
        output_tokens: 300,
        content: 'summary 1',
      },
      // Cancelled /compact immediately after (no CHECKPOINT -> dropped, no entry)
      {
        step_index: 4,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-23T07:16:20Z',
        content: '<USER_REQUEST>\n/compact\n</USER_REQUEST>',
      },
      // Next real prompt
      {
        step_index: 5,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-23T07:16:25Z',
        content: '<USER_REQUEST>\nWhat was the word?\n</USER_REQUEST>',
      },
      // Auto compaction before reply!
      {
        step_index: 6,
        source: 'SYSTEM',
        type: 'CHECKPOINT',
        status: 'DONE',
        created_at: '2026-12-23T07:16:28Z',
        input_tokens: 4000,
        cache_read_tokens: 12_000,
        output_tokens: 250,
        content: 'auto summary',
      },
      {
        step_index: 7,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-23T07:16:30Z',
        input_tokens: 2500,
        cache_read_tokens: 6000,
        output_tokens: 10,
        content: 'PELICAN',
      },
      // /compact <text> (compacts, then keeps <text> as user message after entry)
      {
        step_index: 8,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-23T07:16:40Z',
        content: '<USER_REQUEST>\n/compact Reply post-compact\n</USER_REQUEST>',
      },
      {
        step_index: 9,
        source: 'SYSTEM',
        type: 'CHECKPOINT',
        status: 'DONE',
        created_at: '2026-12-23T07:16:44Z',
        input_tokens: 3500,
        cache_read_tokens: 9000,
        output_tokens: 200,
        content: 'summary 3',
      },
      {
        step_index: 10,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-23T07:16:46Z',
        input_tokens: 1800,
        cache_read_tokens: 5000,
        output_tokens: 15,
        content: 'post-compact',
      },
      // Trailing /compact (nothing after -> after: null)
      {
        step_index: 11,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-23T07:16:50Z',
        content: '<USER_REQUEST>\n/compact\n</USER_REQUEST>',
      },
      {
        step_index: 12,
        source: 'SYSTEM',
        type: 'CHECKPOINT',
        status: 'DONE',
        created_at: '2026-12-23T07:16:54Z',
        input_tokens: 2200,
        cache_read_tokens: 4800,
        output_tokens: 180,
        content: 'summary 4',
      },
    ]);

    const updates: AcpSessionUpdate[] = [
      userChunk('Remember PELICAN'),
      agentChunk('ok', 'step-1'),
      userChunk('/compact'),
      userChunk('/compact'),
      userChunk('What was the word?'),
      agentChunk('PELICAN', 'step-7'),
      userChunk('/compact'),
      userChunk(' Reply post-compact'),
      agentChunk('post-compact', 'step-10'),
      userChunk('/compact'),
    ];

    const history = replayToHistory({
      rootSessionId: 'agy-1',
      updates,
      subagents: [],
      rootSteps: steps,
    });

    assert.deepEqual(
      history.map((e) =>
        e._tag === 'prompt'
          ? `prompt:${e.text}`
          : e._tag === 'text'
            ? `text:${e.text}`
            : e._tag === 'compaction'
              ? `compaction:${e.id}:${e.trigger}:${e.before?.tokens ?? 'null'}->${e.after?.tokens ?? 'null'}:${e.after?.estimated ?? 'null'}`
              : e._tag,
      ),
      [
        'prompt:Remember PELICAN',
        'text:ok',
        // checkpoint-3 has after=null because checkpoint-6 comes before step-7!
        'compaction:checkpoint-3:manual:13000->null:null',
        'prompt:What was the word?',
        // checkpoint-6 (auto) has after=8500 from step-7 (estimated)
        'compaction:checkpoint-6:auto:16000->8500:true',
        'text:PELICAN',
        // checkpoint-9 (manual) from `/compact Reply post-compact` -> entry BEFORE user prompt!
        'compaction:checkpoint-9:manual:12500->6800:true',
        'prompt:Reply post-compact',
        'text:post-compact',
        // trailing checkpoint-12
        'compaction:checkpoint-12:manual:7000->null:null',
      ],
    );
  });

  test('missing or ambiguous step log falls back to unmodified replay with no compaction entry', () => {
    const updates: AcpSessionUpdate[] = [
      userChunk('/compact'),
      userChunk('Hello'),
      agentChunk('Hi', 'step-3'),
    ];

    // Missing step log -> noop
    assert.deepEqual(alignAntigravityReplayWithSteps(updates, []), { status: 'noop' });

    // Ambiguous step log (different prompt text -> refuses alignment with reason)
    const mismatchedSteps = stepLog([
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        content: '<USER_REQUEST>\n/compact\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'SYSTEM',
        type: 'CHECKPOINT',
        status: 'DONE',
        content: 'summary',
      },
      {
        step_index: 2,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        content: '<USER_REQUEST>\nCompletely different prompt\n</USER_REQUEST>',
      },
    ]);
    assert.equal(alignAntigravityReplayWithSteps(updates, mismatchedSteps).status, 'ambiguous');

    const fallback = replayToHistory({
      rootSessionId: 'agy-fallback',
      updates,
      subagents: [],
      rootSteps: mismatchedSteps,
    });
    assert.equal(
      fallback.some((e) => e._tag === 'compaction'),
      false,
    );
    assert.equal(fallback[0]?._tag, 'prompt');
  });

  test('every displayed prompt ID maps 1-to-1 to its own turn anchor after alignment (including empty-session answered /compact)', () => {
    const steps = stepLog([
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        content: '<USER_REQUEST>\nPrompt A\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        content: '<USER_REQUEST>\nPrompt B\n</USER_REQUEST>',
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'Reply B',
      },
      {
        step_index: 3,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        content: '<USER_REQUEST>\n/compact\n</USER_REQUEST>',
      },
      {
        step_index: 4,
        source: 'SYSTEM',
        type: 'CHECKPOINT',
        status: 'DONE',
        input_tokens: 1000,
        cache_read_tokens: 2000,
        content: 'summary',
      },
      {
        step_index: 5,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        content: '<USER_REQUEST>\nPrompt C\n</USER_REQUEST>',
      },
      {
        step_index: 6,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'Reply C',
      },
      {
        step_index: 7,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        content: '<USER_REQUEST>\nPrompt D\n</USER_REQUEST>',
      },
      {
        step_index: 8,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'Reply D',
      },
    ]);
    const updates: AcpSessionUpdate[] = [
      userChunk('Prompt A'),
      userChunk('Prompt B'),
      agentChunk('Reply B', 'step-2'),
      userChunk('/compact'),
      userChunk('Prompt C'),
      agentChunk('Reply C', 'step-6'),
      userChunk('Prompt D'),
      agentChunk('Reply D', 'step-8'),
    ];

    const history = replayToHistory({
      rootSessionId: 'agy-anchors',
      updates,
      subagents: [],
      rootSteps: steps,
    });
    const anchors = extractReplayTurnAnchors(updates, steps);
    const displayedPrompts = history.filter(
      (e): e is Extract<typeof e, { _tag: 'prompt' }> => e._tag === 'prompt',
    );

    assert.deepEqual(
      displayedPrompts.map((p) => [p.id, p.text]),
      [
        ['agy-replay-1', 'Prompt A'],
        ['agy-replay-2', 'Prompt B'],
        ['agy-replay-3', 'Prompt C'],
        ['agy-replay-4', 'Prompt D'],
      ],
    );
    assert.deepEqual(anchors, [
      { promptId: 'agy-replay-1', lastAgentMessageId: null },
      { promptId: 'agy-replay-2', lastAgentMessageId: 'step-2' },
      { promptId: 'agy-replay-3', lastAgentMessageId: 'step-6' },
      { promptId: 'agy-replay-4', lastAgentMessageId: 'step-8' },
    ]);

    // Empty-session `/compact` answered by the model as a normal prompt stays anchored to its reply
    const emptyCompactSteps = stepLog([
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        content: '<USER_REQUEST>\n/compact\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'Nothing to compact yet.',
      },
    ]);
    const emptyCompactUpdates: AcpSessionUpdate[] = [
      userChunk('/compact'),
      agentChunk('Nothing to compact yet.', 'step-1'),
    ];
    const emptyHist = replayToHistory({
      rootSessionId: 'agy-empty',
      updates: emptyCompactUpdates,
      subagents: [],
      rootSteps: emptyCompactSteps,
    });
    const emptyAnchors = extractReplayTurnAnchors(emptyCompactUpdates, emptyCompactSteps);
    assert.equal(emptyHist[0]?._tag, 'prompt');
    assert.equal(emptyHist[1]?._tag, 'text');
    assert.deepEqual(emptyAnchors, [{ promptId: 'agy-replay-1', lastAgentMessageId: 'step-1' }]);
  });
});
