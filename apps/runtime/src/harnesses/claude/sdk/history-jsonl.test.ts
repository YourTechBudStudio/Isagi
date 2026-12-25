import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { SessionMessage } from '@anthropic-ai/claude-agent-sdk';
import { Effect } from 'effect';

import { attachWith, type SessionStore } from './attach.js';
import {
  extractClaudeSkillText,
  isCompletedLocalCommandRow,
  stitchClaudeSessionJsonl,
} from './history-jsonl.js';
import { isEligibleClaudePrompt, resolveClaudeRewindCut } from './rewind-state.js';
import { historyWithSpawns } from './transcript.js';
import { initialTurnState, step } from './turn.js';

const sdkMsg = (fields: Record<string, unknown>): SessionMessage =>
  fields as unknown as SessionMessage;

const jsonl = (rows: readonly Record<string, unknown>[]): string =>
  rows.map((r) => JSON.stringify(r)).join('\n');

describe('Claude compaction history, JSONL stitching, and rewind separation', () => {
  test('isCompletedLocalCommandRow reads the undocumented SDK flag only when strictly true', () => {
    assert.equal(isCompletedLocalCommandRow(sdkMsg({ isCompletedLocalCommand: true })), true);
    assert.equal(isCompletedLocalCommandRow(sdkMsg({ isCompletedLocalCommand: false })), false);
    assert.equal(isCompletedLocalCommandRow(sdkMsg({})), false);
  });

  test('restores pre-compaction turns across multiple compactions, drops command/bash/interrupt rows, unwraps skills, keeps pasted tags, excludes abandoned branches and preservedMessages', () => {
    const raw = jsonl([
      // Turn 1 (before compaction 1)
      {
        type: 'user',
        uuid: 'u1',
        parentUuid: null,
        timestamp: '2026-12-23T07:13:35.000Z',
        origin: { kind: 'human' },
        promptSource: 'typed',
        message: { role: 'user', content: 'Remember BANANA' },
      },
      {
        type: 'assistant',
        uuid: 'a1',
        parentUuid: 'u1',
        timestamp: '2026-12-23T07:13:36.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'ok-one' }],
          usage: {
            input_tokens: 10,
            cache_read_input_tokens: 20_000,
            cache_creation_input_tokens: 500,
          },
        },
      },
      // Abandoned branch off u1 (must never appear)
      {
        type: 'assistant',
        uuid: 'a-abandoned',
        parentUuid: 'u1',
        timestamp: '2026-12-23T07:13:36.500Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'abandoned reply' }] },
      },
      // Compaction 1 (manual, with instructions, postTokens must be ignored!)
      {
        type: 'system',
        subtype: 'compact_boundary',
        uuid: 'cb-1',
        parentUuid: null,
        logicalParentUuid: 'a1',
        timestamp: '2026-12-23T07:13:45.000Z',
        compactMetadata: {
          trigger: 'manual',
          preTokens: 31_885,
          postTokens: 9_164,
          durationMs: 2_345,
          preservedMessages: { anchorUuid: 'sum-1', uuids: ['a1'], allUuids: ['a1'] },
        },
      },
      {
        type: 'user',
        uuid: 'sum-1',
        parentUuid: 'cb-1',
        isCompactSummary: true,
        isMeta: true,
        rowSource: 'local',
        message: { role: 'user', content: 'Summary 1' },
      },
      {
        type: 'user',
        uuid: 'cav-1',
        parentUuid: 'sum-1',
        isMeta: true,
        rowSource: 'harness',
        message: { role: 'user', content: '<local-command-caveat>caveat</local-command-caveat>' },
      },
      {
        type: 'user',
        uuid: 'cmd-1',
        parentUuid: 'cav-1',
        rowSource: 'local',
        message: {
          role: 'user',
          content:
            '<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args>keep BANANA</command-args>',
        },
      },
      {
        type: 'user',
        uuid: 'out-1',
        parentUuid: 'cmd-1',
        rowSource: 'local',
        message: {
          role: 'user',
          content: '<local-command-stdout>Compacted</local-command-stdout>',
        },
      },
      // Turn 2 (between compaction 1 and compaction 2)
      {
        type: 'user',
        uuid: 'u2',
        parentUuid: 'out-1',
        timestamp: '2026-12-23T07:14:00.000Z',
        origin: { kind: 'human' },
        promptSource: 'typed',
        message: { role: 'user', content: 'Reply ok-two' },
      },
      {
        type: 'assistant',
        uuid: 'a2',
        parentUuid: 'u2',
        timestamp: '2026-12-23T07:14:01.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'ok-two' }],
          usage: {
            input_tokens: 4,
            cache_read_input_tokens: 15_000,
            cache_creation_input_tokens: 1_000,
          },
        },
      },
      // Compaction 2 (auto, nothing after it yet -> after must be null)
      {
        type: 'system',
        subtype: 'compact_boundary',
        uuid: 'cb-2',
        parentUuid: null,
        logicalParentUuid: 'a2',
        timestamp: '2026-12-23T07:14:08.000Z',
        compactMetadata: {
          trigger: 'auto',
          preTokens: 16_500,
          postTokens: 8_000,
          durationMs: 3_100,
          preservedMessages: { anchorUuid: 'sum-2', uuids: ['a2'], allUuids: ['a2'] },
        },
      },
      {
        type: 'user',
        uuid: 'sum-2',
        parentUuid: 'cb-2',
        isCompactSummary: true,
        isMeta: true,
        message: { role: 'user', content: 'Summary 2' },
      },
      // Bash rows (dropped)
      {
        type: 'user',
        uuid: 'bash-in',
        parentUuid: 'sum-2',
        rowSource: 'local',
        message: { role: 'user', content: '<bash-input>echo hi</bash-input>' },
      },
      {
        type: 'user',
        uuid: 'bash-out',
        parentUuid: 'bash-in',
        rowSource: 'local',
        message: {
          role: 'user',
          content: '<bash-stdout>hi</bash-stdout><bash-stderr></bash-stderr>',
        },
      },
      // Interrupt row (dropped)
      {
        type: 'user',
        uuid: 'int-1',
        parentUuid: 'bash-out',
        rowSource: 'local',
        message: { role: 'user', content: '[Request interrupted by user]' },
      },
      // Skill typed as command (unwrapped!)
      {
        type: 'user',
        uuid: 'skill-1',
        parentUuid: 'int-1',
        origin: { kind: 'human' },
        message: {
          role: 'user',
          content:
            '<command-message>probe-skill</command-message>\n<command-name>/probe-skill</command-name>\n<command-args>some args</command-args>',
        },
      },
      // Pasted command tags (must stay visible verbatim!)
      {
        type: 'user',
        uuid: 'pasted-1',
        parentUuid: 'skill-1',
        origin: { kind: 'human' },
        promptSource: 'typed',
        message: {
          role: 'user',
          content: '<command-name>/compact</command-name> pasted by user',
        },
      },
    ]);

    // SDK getSessionMessages only returns post-cb-2 messages
    const sdkMessages = [
      sdkMsg({
        type: 'user',
        uuid: 'sum-2',
        parent_tool_use_id: null,
        isCompactSummary: true,
        is_meta: true,
        message: { role: 'user', content: 'Summary 2' },
      }),
      sdkMsg({
        type: 'user',
        uuid: 'pasted-1',
        parent_tool_use_id: null,
        message: { role: 'user', content: '<command-name>/compact</command-name> pasted by user' },
      }),
    ];

    const stitched = stitchClaudeSessionJsonl(raw, sdkMessages);
    assert.equal(stitched.ok, true);
    if (!stitched.ok) return;

    const { history } = historyWithSpawns(stitched.messages, [], {
      rowKinds: stitched.rowKinds,
      compactionsByUuid: stitched.compactionsByUuid,
    });
    const visible = history.filter((e) => !(e._tag === 'prompt' && e.isMeta));

    assert.deepEqual(
      visible.map((e) =>
        e._tag === 'prompt'
          ? `prompt:${e.text}`
          : e._tag === 'text'
            ? `text:${e.text}`
            : e._tag === 'compaction'
              ? `compaction:${e.id}:${e.trigger}:${e.before?.tokens ?? 'null'}->${e.after?.tokens ?? 'null'}:${e.after?.estimated ?? 'null'}:${e.instructions ?? 'null'}`
              : e._tag,
      ),
      [
        'prompt:Remember BANANA',
        'text:ok-one',
        'compaction:cb-1:manual:31885->16004:true:keep BANANA',
        'prompt:Reply ok-two',
        'text:ok-two',
        'compaction:cb-2:auto:16500->null:null:null',
        'prompt:/probe-skill some args',
        'prompt:<command-name>/compact</command-name> pasted by user',
      ],
    );
    assert.equal(extractClaudeSkillText('<command-name>/foo</command-name>'), '/foo');
  });

  test('broken JSONL falls back to SDK messages without showing half-joined history', async () => {
    const sdkMessages = [
      sdkMsg({
        type: 'user',
        uuid: 'cmd-1',
        parent_tool_use_id: null,
        isCompletedLocalCommand: true,
        message: { role: 'user', content: '<command-name>/compact</command-name>' },
      }),
      sdkMsg({
        type: 'user',
        uuid: 'u-live',
        parent_tool_use_id: null,
        message: { role: 'user', content: 'Still visible' },
      }),
    ];

    const store: SessionStore = {
      getSessionInfo: async () => ({ sessionId: 's1', cwd: '/tmp/proj' }) as never,
      getSessionMessages: async () => sdkMessages,
      listSubagents: async () => [],
      getSubagentMessages: async () => [],
      // Broken chain: parentUuid points to missing row
      readSessionJsonl: async () =>
        jsonl([
          {
            type: 'user',
            uuid: 'u-live',
            parentUuid: 'missing-parent',
            message: { role: 'user', content: 'Still visible' },
          },
        ]),
    };

    const attached = await Effect.runPromise(attachWith(store, '/tmp/proj')('s1'));
    assert.deepEqual(
      attached.history.map((e) => (e._tag === 'prompt' ? e.text : e._tag)),
      ['Still visible'],
    );
  });

  test('rewind separates targets from resume points: manual compaction allows first post-compact prompt; auto-compaction refuses instead of resetting', () => {
    const summary = sdkMsg({
      type: 'user',
      uuid: 'sum-1',
      parent_tool_use_id: null,
      isCompactSummary: true,
      is_meta: true,
      message: { role: 'user', content: 'Summary' },
    });
    const cmdRow = sdkMsg({
      type: 'user',
      uuid: 'cmd-1',
      parent_tool_use_id: null,
      isCompletedLocalCommand: true,
      message: { role: 'user', content: '<command-name>/compact</command-name>' },
    });
    const nextPrompt = sdkMsg({
      type: 'user',
      uuid: 'u-after',
      parent_tool_use_id: null,
      message: { role: 'user', content: 'After compaction' },
    });

    // Command row is NOT an eligible rewind target
    assert.equal(isEligibleClaudePrompt(cmdRow), false);
    assert.equal(isEligibleClaudePrompt(nextPrompt), true);

    // Manual compaction: command row stays a valid resumeSessionAt point!
    const manualCut = resolveClaudeRewindCut([summary, cmdRow, nextPrompt], 'u-after', undefined);
    assert.equal(manualCut.ok, true);
    if (manualCut.ok) {
      assert.equal(manualCut.resumeSessionAt, 'cmd-1');
    }

    // Auto compaction (no command row): walking backward finds only summary -> must refuse instead of returning undefined!
    const autoCut = resolveClaudeRewindCut([summary, nextPrompt], 'u-after', undefined);
    assert.equal(autoCut.ok, false);

    // Pre-compaction prompt (absent from getSessionMessages) -> refuses with ok: false
    const preCut = resolveClaudeRewindCut([summary, cmdRow, nextPrompt], 'u-before', undefined);
    assert.equal(preCut.ok, false);
  });

  test('live compact_boundary produces same id and metadata as restored JSONL', () => {
    const [, outputs] = step(initialTurnState(false), {
      _tag: 'Frame',
      frame: {
        type: 'system',
        subtype: 'compact_boundary',
        uuid: 'cb-live-1',
        compact_metadata: {
          trigger: 'manual',
          pre_tokens: 25_847,
          post_tokens: 8_226,
          duration_ms: 4_753,
        },
      } as never,
    });
    const entryEv = outputs.find((o) => o._tag === 'Entry');
    assert.ok(entryEv && entryEv._tag === 'Entry' && entryEv.entry._tag === 'compaction');
    if (entryEv && entryEv._tag === 'Entry' && entryEv.entry._tag === 'compaction') {
      assert.equal(entryEv.entry.id, 'cb-live-1');
      assert.equal(entryEv.entry.trigger, 'manual');
      assert.deepEqual(entryEv.entry.before, { tokens: 25_847, estimated: false, groups: null });
      assert.equal(entryEv.entry.after, null);
      assert.equal(entryEv.entry.durationMs, 4_753);
    }
  });

  test('recovers parallel tool calls before compaction, after compaction, and without compaction while excluding abandoned branches', () => {
    const raw = jsonl([
      // Pre-compaction turn with two parallel tool calls (branching tool_results!)
      {
        type: 'user',
        uuid: 'u1',
        parentUuid: null,
        origin: { kind: 'human' },
        promptSource: 'typed',
        message: { role: 'user', content: 'Run two commands' },
      },
      {
        type: 'assistant',
        uuid: 'a1-preA',
        parentUuid: 'u1',
        message: {
          id: 'msg-pre',
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'tu-preA', name: 'Bash', input: { command: 'echo A' } },
          ],
        },
      },
      {
        type: 'assistant',
        uuid: 'a1-preB',
        parentUuid: 'a1-preA',
        message: {
          id: 'msg-pre',
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'tu-preB', name: 'Bash', input: { command: 'echo B' } },
          ],
        },
      },
      // Off-spine tool_result for preA (parent is a1-preA)
      {
        type: 'user',
        uuid: 'tr-preA',
        parentUuid: 'a1-preA',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tu-preA', content: 'A' }],
        },
      },
      // On-spine tool_result for preB (parent is a1-preB)
      {
        type: 'user',
        uuid: 'tr-preB',
        parentUuid: 'a1-preB',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tu-preB', content: 'B' }],
        },
      },
      // Abandoned branch off u1 (different message.id, must stay excluded)
      {
        type: 'assistant',
        uuid: 'a-abandoned',
        parentUuid: 'u1',
        message: {
          id: 'msg-abandoned',
          role: 'assistant',
          content: [{ type: 'text', text: 'nope' }],
        },
      },
      {
        type: 'assistant',
        uuid: 'a1-done',
        parentUuid: 'tr-preB',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Pre done' }] },
      },
      // Compaction boundary
      {
        type: 'system',
        subtype: 'compact_boundary',
        uuid: 'cb-par',
        parentUuid: null,
        logicalParentUuid: 'a1-done',
        timestamp: '2026-12-23T07:20:00.000Z',
        compactMetadata: { trigger: 'manual', preTokens: 20_000, durationMs: 1_500 },
      },
      {
        type: 'user',
        uuid: 'sum-par',
        parentUuid: 'cb-par',
        isCompactSummary: true,
        isMeta: true,
        message: { role: 'user', content: 'Summary' },
      },
      // Post-compaction turn with two parallel tool calls
      {
        type: 'user',
        uuid: 'u2',
        parentUuid: 'sum-par',
        origin: { kind: 'human' },
        promptSource: 'typed',
        message: { role: 'user', content: 'Run two more' },
      },
      {
        type: 'assistant',
        uuid: 'a2-postA',
        parentUuid: 'u2',
        message: {
          id: 'msg-post',
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'tu-postA', name: 'Bash', input: { command: 'echo C' } },
          ],
        },
      },
      {
        type: 'assistant',
        uuid: 'a2-postB',
        parentUuid: 'a2-postA',
        message: {
          id: 'msg-post',
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'tu-postB', name: 'Bash', input: { command: 'echo D' } },
          ],
        },
      },
      {
        type: 'user',
        uuid: 'tr-postA',
        parentUuid: 'a2-postA',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tu-postA', content: 'C' }],
        },
      },
      {
        type: 'user',
        uuid: 'tr-postB',
        parentUuid: 'a2-postB',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tu-postB', content: 'D' }],
        },
      },
      {
        type: 'assistant',
        uuid: 'a2-done',
        parentUuid: 'tr-postB',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Post done' }] },
      },
    ]);

    // SDK returns post-compaction messages including off-spine `tr-postA`
    const sdkMessages = [
      sdkMsg({
        type: 'user',
        uuid: 'sum-par',
        parent_tool_use_id: null,
        isCompactSummary: true,
        is_meta: true,
        message: { role: 'user', content: 'Summary' },
      }),
      sdkMsg({
        type: 'user',
        uuid: 'u2',
        parent_tool_use_id: null,
        message: { role: 'user', content: 'Run two more' },
      }),
      sdkMsg({
        type: 'assistant',
        uuid: 'a2-postA',
        parent_tool_use_id: null,
        message: {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'tu-postA', name: 'Bash', input: { command: 'echo C' } },
          ],
        },
      }),
      sdkMsg({
        type: 'assistant',
        uuid: 'a2-postB',
        parent_tool_use_id: null,
        message: {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'tu-postB', name: 'Bash', input: { command: 'echo D' } },
          ],
        },
      }),
      sdkMsg({
        type: 'user',
        uuid: 'tr-postA',
        parent_tool_use_id: null,
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tu-postA', content: 'C' }],
        },
      }),
      sdkMsg({
        type: 'user',
        uuid: 'tr-postB',
        parent_tool_use_id: null,
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tu-postB', content: 'D' }],
        },
      }),
      sdkMsg({
        type: 'assistant',
        uuid: 'a2-done',
        parent_tool_use_id: null,
        message: { role: 'assistant', content: [{ type: 'text', text: 'Post done' }] },
      }),
    ];

    const stitched = stitchClaudeSessionJsonl(raw, sdkMessages);
    assert.equal(stitched.ok, true);
    if (!stitched.ok) return;

    const { history } = historyWithSpawns(stitched.messages, [], {
      rowKinds: stitched.rowKinds,
      compactionsByUuid: stitched.compactionsByUuid,
    });
    const summary = history
      .filter((e) => !(e._tag === 'prompt' && e.isMeta))
      .map((e) =>
        e._tag === 'toolCall'
          ? `call:${e.toolUseId}`
          : e._tag === 'toolResult'
            ? `res:${e.toolUseId}`
            : e._tag === 'compaction'
              ? `cmp:${e.id}`
              : e._tag === 'text'
                ? `text:${e.text}`
                : e._tag === 'prompt'
                  ? `prompt:${e.text}`
                  : e._tag,
      );

    assert.deepEqual(summary, [
      'prompt:Run two commands',
      'call:tu-preA',
      'res:tu-preA',
      'call:tu-preB',
      'res:tu-preB',
      'text:Pre done',
      'cmp:cb-par',
      'prompt:Run two more',
      'call:tu-postA',
      'res:tu-postA',
      'call:tu-postB',
      'res:tu-postB',
      'text:Post done',
    ]);

    // Also verify parallel tool calls with NO compaction at all stitch cleanly
    const noCompactStitched = stitchClaudeSessionJsonl(
      jsonl([
        { type: 'user', uuid: 'u1', parentUuid: null, message: { role: 'user', content: 'Go' } },
        {
          type: 'assistant',
          uuid: 'a1',
          parentUuid: 'u1',
          message: {
            id: 'm1',
            role: 'assistant',
            content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }],
          },
        },
        {
          type: 'assistant',
          uuid: 'a2',
          parentUuid: 'a1',
          message: {
            id: 'm1',
            role: 'assistant',
            content: [{ type: 'tool_use', id: 't2', name: 'Bash', input: {} }],
          },
        },
        {
          type: 'user',
          uuid: 'r1',
          parentUuid: 'a1',
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 't1', content: '1' }],
          },
        },
        {
          type: 'user',
          uuid: 'r2',
          parentUuid: 'a2',
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 't2', content: '2' }],
          },
        },
      ]),
      [
        sdkMsg({
          type: 'user',
          uuid: 'u1',
          parent_tool_use_id: null,
          message: { role: 'user', content: 'Go' },
        }),
        sdkMsg({
          type: 'user',
          uuid: 'r1',
          parent_tool_use_id: null,
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 't1', content: '1' }],
          },
        }),
        sdkMsg({
          type: 'user',
          uuid: 'r2',
          parent_tool_use_id: null,
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 't2', content: '2' }],
          },
        }),
      ],
    );
    assert.equal(noCompactStitched.ok, true);
  });

  test('rewind refuses triggering prompt from captured automatic compaction order (summary -> preserved reply -> triggering prompt -> new reply)', () => {
    // Exact shape from sdk-auto-stored.txt
    const capturedAuto = [
      sdkMsg({
        type: 'user',
        uuid: 'ff5c4180-sum',
        parent_tool_use_id: null,
        isCompactSummary: true,
        is_meta: true,
        timestamp: '2026-12-23T07:24:07.330Z',
        message: { role: 'user', content: 'Summary' },
      }),
      sdkMsg({
        type: 'assistant',
        uuid: 'b1a0cbce-preserved',
        parent_tool_use_id: null,
        timestamp: '2026-12-23T07:24:03.634Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'ok-two' }] },
      }),
      sdkMsg({
        type: 'user',
        uuid: 'd68a3a73-trigger',
        parent_tool_use_id: null,
        timestamp: '2026-12-23T07:24:03.657Z',
        message: { role: 'user', content: 'Reply only: ok-three' },
      }),
      sdkMsg({
        type: 'assistant',
        uuid: '0190cc0f-reply',
        parent_tool_use_id: null,
        timestamp: '2026-12-23T07:24:07.991Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'ok-three' }] },
      }),
      sdkMsg({
        type: 'user',
        uuid: 'post-prompt',
        parent_tool_use_id: null,
        timestamp: '2026-12-23T07:24:15.000Z',
        message: { role: 'user', content: 'Turn after auto compact' },
      }),
    ];

    // Refuses triggering prompt (even without preBoundaryUuids!) because its timestamp & resume point precede the summary
    assert.equal(resolveClaudeRewindCut(capturedAuto, 'd68a3a73-trigger', undefined).ok, false);

    // Refuses triggering prompt with preBoundaryUuids too
    assert.equal(
      resolveClaudeRewindCut(capturedAuto, 'd68a3a73-trigger', undefined, {
        preBoundaryUuids: new Set(['b1a0cbce-preserved', 'd68a3a73-trigger']),
      }).ok,
      false,
    );

    // A genuinely post-compaction prompt (after the new reply) IS allowed and resumes at the new reply
    const postCut = resolveClaudeRewindCut(capturedAuto, 'post-prompt', undefined, {
      preBoundaryUuids: new Set(['b1a0cbce-preserved', 'd68a3a73-trigger']),
    });
    assert.equal(postCut.ok, true);
    if (postCut.ok) {
      assert.equal(postCut.resumeSessionAt, '0190cc0f-reply');
    }
  });

  test('treats turnOrigin SDK prompts without promptSource as real prompts rather than local commands or bash', () => {
    const raw = jsonl([
      {
        type: 'user',
        uuid: 'caveat',
        parentUuid: null,
        isMeta: true,
        message: { role: 'user', content: '<local-command-caveat>local</local-command-caveat>' },
      },
      {
        type: 'user',
        uuid: 'sdk-prompt',
        parentUuid: 'caveat',
        rowSource: 'local',
        turnOrigin: 'sdk',
        message: { role: 'user', content: '<bash-input>pasted by user</bash-input>' },
      },
      {
        type: 'assistant',
        uuid: 'a1',
        parentUuid: 'sdk-prompt',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Understood.' }] },
      },
    ]);
    const sdkMessages = [
      sdkMsg({
        type: 'user',
        uuid: 'sdk-prompt',
        parent_tool_use_id: null,
        message: { role: 'user', content: '<bash-input>pasted by user</bash-input>' },
      }),
      sdkMsg({
        type: 'assistant',
        uuid: 'a1',
        parent_tool_use_id: null,
        message: { role: 'assistant', content: [{ type: 'text', text: 'Understood.' }] },
      }),
    ];

    const stitched = stitchClaudeSessionJsonl(raw, sdkMessages);
    assert.equal(stitched.ok, true);
    if (!stitched.ok) return;
    assert.equal(stitched.rowKinds.get('sdk-prompt'), undefined);
  });
});
