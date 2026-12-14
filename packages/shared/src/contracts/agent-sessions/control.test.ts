import assert from 'node:assert/strict';
import test from 'node:test';

import { Schema } from 'effect';

import type { WireSchema } from '../api/types.js';
import { isoTimestampSchema } from '../scalars.js';
import {
  agentBusyErrorSchema,
  agentInVoiceModeErrorSchema,
  agentInputWriteFailedErrorSchema,
  agentNotReadyErrorSchema,
  agentNotRunningErrorSchema,
  agentSessionsEndpoints,
  conversationUnavailableErrorSchema,
  invalidPromptInputErrorSchema,
} from './api.js';
import {
  agentPromptReadyTimeoutDefaultMs,
  agentPromptReadyTimeoutMaxMs,
  agentSessionConversationOutputSchema,
  agentSessionConversationQuerySchema,
  agentSessionStatusOutputSchema,
  agentSessionStatusQuerySchema,
  interruptAgentSessionOutputSchema,
  listAgentSessionsOutputSchema,
  listAgentSessionsQuerySchema,
  sendAgentPromptInputSchema,
  sendAgentPromptOutputSchema,
} from './control.js';

const decode = <S extends WireSchema>(schema: S, value: unknown): S['Type'] =>
  Schema.decodeUnknownSync(schema)(value);

const sampleTurn = {
  seq: 1,
  startedAt: '2026-12-06T12:00:00.000Z',
  end: { at: '2026-12-06T12:00:05.000Z', outcome: 'ended' as const },
  interrupted: false,
};

test('isoTimestampSchema accepts UTC and explicit offset timestamps and rejects invalid forms', () => {
  for (const valid of [
    '2026-12-06T12:00:00Z',
    '2026-12-06T12:00:00.123Z',
    '2026-12-06T12:00:00+02:00',
    '2026-12-06T12:00:00.5-07:00',
  ]) {
    assert.equal(decode(isoTimestampSchema, valid), valid);
  }

  for (const invalid of [
    '2026-13-01T00:00:00Z',
    '2026-12-32T00:00:00Z',
    '2026-12-06T25:00:00Z',
    '2026-12-06',
    '2026-12-06T12:00:00',
    '2026-12-06 12:00:00Z',
    'not-a-timestamp',
    '',
  ]) {
    assert.throws(
      () => decode(isoTimestampSchema, invalid),
      `"${invalid}" should not decode as isoTimestampSchema`,
    );
  }
});

test('sendAgentPromptInputSchema enforces readyTimeoutMs bounds and keeps modifiers shape-only', () => {
  assert.equal(agentPromptReadyTimeoutDefaultMs, 30_000);
  assert.equal(agentPromptReadyTimeoutMaxMs, 300_000);

  assert.deepEqual(decode(sendAgentPromptInputSchema, {}), {});
  assert.deepEqual(
    decode(sendAgentPromptInputSchema, {
      prompt: 'Fix the failing test',
      modifiers: [
        { kind: 'skill', name: '' },
        { kind: 'command', name: '/leading-sigil with spaces' },
      ],
      readyTimeoutMs: 0,
    }),
    {
      prompt: 'Fix the failing test',
      modifiers: [
        { kind: 'skill', name: '' },
        { kind: 'command', name: '/leading-sigil with spaces' },
      ],
      readyTimeoutMs: 0,
    },
  );
  assert.deepEqual(
    decode(sendAgentPromptInputSchema, { readyTimeoutMs: agentPromptReadyTimeoutMaxMs }),
    { readyTimeoutMs: 300_000 },
  );

  for (const badTimeout of [-1, 300_001, 1.5, '1000']) {
    assert.throws(() => decode(sendAgentPromptInputSchema, { readyTimeoutMs: badTimeout }));
  }
  assert.throws(() =>
    decode(sendAgentPromptInputSchema, { modifiers: [{ kind: 'other', name: 'x' }] }),
  );
  assert.throws(() => decode(sendAgentPromptInputSchema, { modifiers: [{ kind: 'skill' }] }));
});

test('agentSessionConversationQuerySchema rejects since when scope=all and validates it when scope=latest', () => {
  assert.deepEqual(decode(agentSessionConversationQuerySchema, { scope: 'all' }), {
    scope: 'all',
  });
  assert.deepEqual(decode(agentSessionConversationQuerySchema, { scope: 'latest' }), {
    scope: 'latest',
  });
  assert.deepEqual(
    decode(agentSessionConversationQuerySchema, {
      scope: 'latest',
      since: '2026-12-06T12:00:00Z',
    }),
    { scope: 'latest', since: '2026-12-06T12:00:00Z' },
  );

  assert.throws(() =>
    decode(agentSessionConversationQuerySchema, {
      scope: 'all',
      since: '2026-12-06T12:00:00Z',
    }),
  );
  assert.throws(() =>
    decode(agentSessionConversationQuerySchema, { scope: 'latest', since: 'not-iso' }),
  );
  assert.throws(() => decode(agentSessionConversationQuerySchema, {}));
  assert.throws(() => decode(agentSessionConversationQuerySchema, { scope: 'recent' }));
});

test('agentSessionStatusQuerySchema and agentSessionStatusOutputSchema decode nullable placement and all latestTurn variants', () => {
  assert.deepEqual(decode(agentSessionStatusQuerySchema, {}), {});
  assert.deepEqual(decode(agentSessionStatusQuerySchema, { since: '2026-12-06T12:00:00Z' }), {
    since: '2026-12-06T12:00:00Z',
  });
  assert.throws(() => decode(agentSessionStatusQuerySchema, { since: '2026-12-06' }));

  const latestTurnVariants = [
    { status: 'none' as const },
    { status: 'died_before_start' as const, recordedAt: '2026-12-06T12:00:01Z' },
    { status: 'gapped' as const, turn: sampleTurn },
    { status: 'open' as const, turn: { ...sampleTurn, end: null, interrupted: true } },
    {
      status: 'ambiguous' as const,
      turn: { ...sampleTurn, end: { at: '2026-12-06T12:00:02Z', outcome: 'ambiguous' as const } },
    },
    { status: 'ended' as const, turn: sampleTurn },
    {
      status: 'failed' as const,
      turn: {
        ...sampleTurn,
        end: {
          at: '2026-12-06T12:00:03Z',
          outcome: 'failed' as const,
          reason: 'session_died' as const,
        },
      },
      reason: 'session_died' as const,
    },
  ];

  for (const latestTurn of latestTurnVariants) {
    const output = {
      agentSessionId: 7,
      harness: 'claude' as const,
      harnessSessionId: null,
      cwd: '/repo',
      worktreeId: 2,
      mode: 'terminal' as const,
      surfaceId: null,
      paneId: null,
      live: true,
      activity: 'blocked' as const,
      attention: 'waiting' as const,
      blockedKind: 'permission' as const,
      turns: [sampleTurn],
      latestTurn,
    };
    assert.deepEqual(decode(agentSessionStatusOutputSchema, output), output);
  }
});

test('the agent list takes optional filters and requires each agent to be placed', () => {
  assert.deepEqual(decode(listAgentSessionsQuerySchema, {}), {});
  assert.deepEqual(
    decode(listAgentSessionsQuerySchema, { worktreeId: 2, surfaceId: 5, attention: 'waiting' }),
    { worktreeId: 2, surfaceId: 5, attention: 'waiting' },
  );
  assert.throws(() => decode(listAgentSessionsQuerySchema, { attention: 'sleeping' }));

  const agent = {
    agentSessionId: 7,
    harness: 'claude' as const,
    harnessSessionId: 'native-7',
    cwd: '/repo',
    worktreeId: 2,
    mode: 'fluidcast_failed' as const,
    surfaceId: 5,
    paneId: 9,
    live: false,
    activity: 'idle' as const,
    attention: 'idle' as const,
    blockedKind: null,
  };
  assert.deepEqual(decode(listAgentSessionsOutputSchema, { agentSessions: [agent] }), {
    agentSessions: [agent],
  });
  assert.throws(() =>
    decode(listAgentSessionsOutputSchema, { agentSessions: [{ ...agent, surfaceId: null }] }),
  );
});

test('conversation, sendPrompt, and interrupt output schemas decode valid payloads', () => {
  assert.deepEqual(
    decode(sendAgentPromptOutputSchema, {
      agentSessionId: 7,
      sentAt: '2026-12-06T12:00:00.000Z',
    }),
    { agentSessionId: 7, sentAt: '2026-12-06T12:00:00.000Z' },
  );
  assert.deepEqual(
    decode(agentSessionConversationOutputSchema, {
      agentSessionId: 7,
      scope: 'latest',
      reply: 'Done.',
      turn: sampleTurn,
    }),
    { agentSessionId: 7, scope: 'latest', reply: 'Done.', turn: sampleTurn },
  );
  assert.deepEqual(
    decode(agentSessionConversationOutputSchema, {
      agentSessionId: 7,
      scope: 'all',
      messages: [
        { role: 'user', text: 'Hi' },
        { role: 'assistant', text: 'Hello' },
      ],
    }),
    {
      agentSessionId: 7,
      scope: 'all',
      messages: [
        { role: 'user', text: 'Hi' },
        { role: 'assistant', text: 'Hello' },
      ],
    },
  );
  assert.deepEqual(
    decode(interruptAgentSessionOutputSchema, { agentSessionId: 7, interrupted: true }),
    { agentSessionId: 7, interrupted: true },
  );
  assert.throws(() =>
    decode(interruptAgentSessionOutputSchema, { agentSessionId: 7, interrupted: false }),
  );
});

test('all seven new agent-session error envelopes and endpoint descriptors decode cleanly', () => {
  const base = { message: 'diagnostic', requestId: 'req-1' };

  assert.deepEqual(
    decode(invalidPromptInputErrorSchema, {
      ...base,
      code: 'invalid_prompt_input',
      status: 400,
      data: {
        reason: 'invalid_modifier',
        modifierIndex: 0,
        modifierKind: 'command',
        modifierName: 'review',
      },
    }),
    {
      ...base,
      code: 'invalid_prompt_input',
      status: 400,
      data: {
        reason: 'invalid_modifier',
        modifierIndex: 0,
        modifierKind: 'command',
        modifierName: 'review',
      },
    },
  );
  assert.deepEqual(
    decode(agentInVoiceModeErrorSchema, {
      ...base,
      code: 'agent_in_voice_mode',
      status: 409,
      data: { agentSessionId: 7, mode: 'fluidcast' },
    }),
    {
      ...base,
      code: 'agent_in_voice_mode',
      status: 409,
      data: { agentSessionId: 7, mode: 'fluidcast' },
    },
  );
  assert.deepEqual(
    decode(agentNotRunningErrorSchema, {
      ...base,
      code: 'agent_not_running',
      status: 409,
      data: { reason: 'active_process_missing' },
    }),
    {
      ...base,
      code: 'agent_not_running',
      status: 409,
      data: { reason: 'active_process_missing' },
    },
  );
  assert.deepEqual(
    decode(agentNotReadyErrorSchema, {
      ...base,
      code: 'agent_not_ready',
      status: 409,
      data: { reason: 'readiness_timeout' },
    }),
    {
      ...base,
      code: 'agent_not_ready',
      status: 409,
      data: { reason: 'readiness_timeout' },
    },
  );
  assert.deepEqual(
    decode(agentBusyErrorSchema, {
      ...base,
      code: 'agent_busy',
      status: 409,
      data: { reason: 'capture_advanced' },
    }),
    {
      ...base,
      code: 'agent_busy',
      status: 409,
      data: { reason: 'capture_advanced' },
    },
  );
  assert.deepEqual(
    decode(conversationUnavailableErrorSchema, {
      ...base,
      code: 'conversation_unavailable',
      status: 409,
      data: { reason: 'native_source_unreadable' },
    }),
    {
      ...base,
      code: 'conversation_unavailable',
      status: 409,
      data: { reason: 'native_source_unreadable' },
    },
  );
  assert.deepEqual(
    decode(agentInputWriteFailedErrorSchema, {
      ...base,
      code: 'agent_input_write_failed',
      status: 500,
    }),
    { ...base, code: 'agent_input_write_failed', status: 500 },
  );

  assert.equal(agentSessionsEndpoints.getStatus.id, 'agent-sessions.get-status');
  assert.equal(agentSessionsEndpoints.sendPrompt.id, 'agent-sessions.send-prompt');
  assert.equal(agentSessionsEndpoints.getConversation.id, 'agent-sessions.get-conversation');
  assert.equal(agentSessionsEndpoints.interrupt.id, 'agent-sessions.interrupt');
});
