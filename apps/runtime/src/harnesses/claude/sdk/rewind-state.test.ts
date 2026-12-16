import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import type { SessionMessage } from '@anthropic-ai/claude-agent-sdk';
import { Effect } from 'effect';

import { attachWith } from './attach.js';
import {
  clearClaudeRewindPoint,
  isEligibleClaudePrompt,
  readClaudeRewindPoint,
  readClaudeRewindPointResult,
  resolveClaudeRewindCut,
  resolveClaudeRewindPoint,
  writeClaudeRewindPoint,
} from './rewind-state.js';

const msg = (
  type: 'user' | 'assistant',
  uuid: string,
  content: unknown,
  extra: Record<string, unknown> = {},
): SessionMessage =>
  ({
    type,
    uuid,
    session_id: 'sess-1',
    parent_tool_use_id: null,
    message: { role: type, content },
    ...extra,
  }) as unknown as SessionMessage;

describe('Claude rewind-state helpers', () => {
  it('validates eligible top-level non-meta user prompts and skips meta when computing resumeSessionAt', () => {
    const messages = [
      msg('user', 'u1', 'First prompt'),
      msg('assistant', 'a1', [{ type: 'text', text: 'First reply' }]),
      msg('user', 'm1', '<local-command-caveat>meta</local-command-caveat>', { isMeta: true }),
      msg('user', 'u2', 'Second prompt'),
      msg('assistant', 'a2', [{ type: 'text', text: 'Second reply' }]),
      msg('user', 'sub-u', 'Subagent prompt', { parent_tool_use_id: 'call_1' }),
    ];

    assert.equal(isEligibleClaudePrompt(messages[0]!), true);
    assert.equal(isEligibleClaudePrompt(messages[1]!), false);
    assert.equal(isEligibleClaudePrompt(messages[2]!), false);
    assert.equal(isEligibleClaudePrompt(messages[5]!), false);

    // Rewinding to u2 skips meta m1 and lands resumeSessionAt on a1.
    const cut2 = resolveClaudeRewindCut(messages, 'u2', undefined);
    assert.equal(cut2.ok, true);
    if (cut2.ok) {
      assert.equal(cut2.resumeSessionAt, 'a1');
      assert.equal(cut2.keptMessages.length, 3);
    }

    // With activeResumeSessionAt = 'a1', u2 is no longer in the active prefix.
    const cutStale = resolveClaudeRewindCut(messages, 'u2', 'a1');
    assert.equal(cutStale.ok, false);

    // Rewinding turn 1 yields resumeSessionAt = undefined and empty keptMessages.
    const cut1 = resolveClaudeRewindCut(messages, 'u1', 'a1');
    assert.equal(cut1.ok, true);
    if (cut1.ok) {
      assert.equal(cut1.resumeSessionAt, undefined);
      assert.equal(cut1.keptMessages.length, 0);
    }

    // Assistant or meta UUIDs are rejected.
    assert.equal(resolveClaudeRewindCut(messages, 'a1', undefined).ok, false);
    assert.equal(resolveClaudeRewindCut(messages, 'm1', undefined).ok, false);
    assert.equal(resolveClaudeRewindCut(messages, 'sub-u', undefined).ok, false);
  });

  it('persists, reads, and clears the rewind-point sidecar atomically', () => {
    const dir = mkdtempSync(join(tmpdir(), 'isagi-claude-rewind-'));
    const path = join(dir, 'claude-rewind-point.json');
    try {
      assert.equal(readClaudeRewindPoint(path, 'sess-1'), undefined);
      writeClaudeRewindPoint(path, { sessionId: 'sess-1', resumeSessionAt: 'a1' });
      assert.equal(readClaudeRewindPoint(path, 'sess-1'), 'a1');
      assert.equal(readClaudeRewindPoint(path, 'other-session'), undefined);
      clearClaudeRewindPoint(path);
      assert.equal(readClaudeRewindPoint(path, 'sess-1'), undefined);

      // Corrupt JSON sidecar surfaces Corrupt instead of silently returning Ok(undefined).
      writeFileSync(path, '{not-json', 'utf8');
      const corrupt = readClaudeRewindPointResult(path, 'sess-1');
      assert.equal(corrupt._tag, 'Corrupt');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('attachWith honours rewindPoint until new entries move past tailUuid, then self-invalidates (R13)', async () => {
    const messages = [
      msg('user', 'u1', 'First'),
      msg('assistant', 'a1', [{ type: 'text', text: 'Reply 1' }]),
      msg('user', 'u2', 'Second'),
      msg('assistant', 'a2', [{ type: 'text', text: 'Reply 2' }]),
    ];
    let currentMessages = messages;
    const store = {
      getSessionInfo: async () => ({
        sessionId: 'sess-1',
        summary: 's',
        lastModified: 0,
        cwd: '/repo',
      }),
      getSessionMessages: async () => currentMessages,
      listSubagents: async () => [],
      getSubagentMessages: async () => [],
    };
    const point = { sessionId: 'sess-1', resumeSessionAt: 'a1', tailUuid: 'a2' };

    // Before any new prompt lands, leaf matches tailUuid -> truncated at a1.
    const truncated = await Effect.runPromise(
      attachWith(store, '/repo', undefined, point)('sess-1'),
    );
    assert.equal(truncated.history.length, 2);
    assert.equal(truncated.supersededRewindPoint, undefined);

    // Once a new turn is appended (e.g. via TUI or SDK), leaf moves past a2 -> self-invalidates
    // and loads the full new chain.
    currentMessages = [
      ...messages,
      msg('user', 'u3', 'Third'),
      msg('assistant', 'a3', [{ type: 'text', text: 'Reply 3' }]),
    ];
    const superseded = await Effect.runPromise(
      attachWith(store, '/repo', undefined, point)('sess-1'),
    );
    assert.equal(superseded.history.length, 6);
    assert.equal(superseded.supersededRewindPoint, true);

    // resolveClaudeRewindPoint keeps the sidecar when leaf === tailUuid and deletes it once leaf moves.
    const dir = mkdtempSync(join(tmpdir(), 'isagi-claude-self-inv-'));
    const path = join(dir, 'rewind-point.json');
    try {
      writeClaudeRewindPoint(path, point);
      const stillActive = resolveClaudeRewindPoint(path, 'sess-1', 'a2');
      assert.equal(stillActive._tag, 'Active');
      assert.equal(readClaudeRewindPoint(path, 'sess-1'), 'a1');

      const cleared = resolveClaudeRewindPoint(path, 'sess-1', 'a3');
      assert.equal(cleared._tag, 'Superseded');
      assert.equal(readClaudeRewindPoint(path, 'sess-1'), undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
