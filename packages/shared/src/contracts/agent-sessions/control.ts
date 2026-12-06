import { Schema } from 'effect';

import { attentionStateSchema } from '../runtime-events/types.js';
import { isoTimestampSchema, nonNegativeInteger, positiveInteger } from '../scalars.js';
import { agentHarnessSchema } from '../surfaces/types.js';

export const agentPromptReadyTimeoutDefaultMs = 30_000;
export const agentPromptReadyTimeoutMaxMs = 300_000;

export const agentBlockedKindSchema = Schema.Literals(['permission', 'question', 'auth']);
export const agentSessionActivitySchema = Schema.Literals([
  'idle',
  'working',
  'blocked',
  'interrupted',
  'error',
  'unknown',
]);
export const agentTurnFailedReasonSchema = Schema.Literals([
  'harness_error',
  'new_start_supersedes',
  'session_died',
]);

export const agentTurnEndSchema = Schema.Union([
  Schema.Struct({ at: Schema.String, outcome: Schema.Literal('ended') }),
  Schema.Struct({
    at: Schema.String,
    outcome: Schema.Literal('failed'),
    reason: agentTurnFailedReasonSchema,
  }),
  Schema.Struct({ at: Schema.String, outcome: Schema.Literal('ambiguous') }),
]);

export const agentSessionTurnSchema = Schema.Struct({
  seq: positiveInteger,
  startedAt: Schema.String,
  end: Schema.NullOr(agentTurnEndSchema),
  interrupted: Schema.Boolean,
});

/** Runtime-derived ADR 0009 latest-turn classification anchored to `?since` (or all turns when omitted). */
export const agentLatestTurnSchema = Schema.Union([
  Schema.Struct({ status: Schema.Literal('none') }),
  Schema.Struct({ status: Schema.Literal('died_before_start'), recordedAt: Schema.String }),
  Schema.Struct({ status: Schema.Literal('gapped'), turn: agentSessionTurnSchema }),
  Schema.Struct({ status: Schema.Literal('open'), turn: agentSessionTurnSchema }),
  Schema.Struct({ status: Schema.Literal('ambiguous'), turn: agentSessionTurnSchema }),
  Schema.Struct({ status: Schema.Literal('ended'), turn: agentSessionTurnSchema }),
  Schema.Struct({
    status: Schema.Literal('failed'),
    turn: agentSessionTurnSchema,
    reason: agentTurnFailedReasonSchema,
  }),
]);

export const agentSessionStatusQuerySchema = Schema.Struct({
  since: Schema.optional(isoTimestampSchema),
});

export const agentSessionStatusOutputSchema = Schema.Struct({
  agentSessionId: positiveInteger,
  harness: agentHarnessSchema,
  worktreeId: positiveInteger,
  surfaceId: Schema.NullOr(positiveInteger),
  paneId: Schema.NullOr(positiveInteger),
  live: Schema.Boolean,
  activity: agentSessionActivitySchema,
  attention: attentionStateSchema,
  blockedKind: Schema.NullOr(agentBlockedKindSchema),
  turns: Schema.Array(agentSessionTurnSchema),
  latestTurn: agentLatestTurnSchema,
});

/** Shape-only wire modifier; content rules (non-empty, no sigil/whitespace, command exclusivity) belong to `normalizeHarnessPrompt`. */
export const agentPromptModifierSchema = Schema.Struct({
  kind: Schema.Literals(['skill', 'command']),
  name: Schema.String,
});

export const sendAgentPromptInputSchema = Schema.Struct({
  prompt: Schema.optional(Schema.String),
  modifiers: Schema.optional(Schema.Array(agentPromptModifierSchema)),
  readyTimeoutMs: Schema.optional(
    nonNegativeInteger.check(Schema.isLessThanOrEqualTo(agentPromptReadyTimeoutMaxMs)),
  ),
});

export const sendAgentPromptOutputSchema = Schema.Struct({
  agentSessionId: positiveInteger,
  sentAt: Schema.String,
});

export const agentConversationRoleSchema = Schema.Literals(['system', 'user', 'assistant']);

export const agentConversationMessageSchema = Schema.Struct({
  role: agentConversationRoleSchema,
  text: Schema.String,
});

/** Rejects `since` when `scope === 'all'` so callers cannot pass a silently ignored filter. */
export const agentSessionConversationQuerySchema = Schema.Union([
  Schema.Struct({
    scope: Schema.Literal('latest'),
    since: Schema.optional(isoTimestampSchema),
  }),
  Schema.Struct({
    scope: Schema.Literal('all'),
    since: Schema.optional(Schema.Undefined),
  }),
]);

export const agentSessionConversationOutputSchema = Schema.Union([
  Schema.Struct({
    agentSessionId: positiveInteger,
    scope: Schema.Literal('latest'),
    reply: Schema.String,
    turn: Schema.NullOr(agentSessionTurnSchema),
  }),
  Schema.Struct({
    agentSessionId: positiveInteger,
    scope: Schema.Literal('all'),
    messages: Schema.Array(agentConversationMessageSchema),
  }),
]);

export const interruptAgentSessionOutputSchema = Schema.Struct({
  agentSessionId: positiveInteger,
  interrupted: Schema.Literal(true),
});

export type AgentBlockedKind = typeof agentBlockedKindSchema.Type;
export type AgentSessionActivity = typeof agentSessionActivitySchema.Type;
export type AgentTurnFailedReason = typeof agentTurnFailedReasonSchema.Type;
export type AgentTurnEnd = typeof agentTurnEndSchema.Type;
export type AgentSessionTurn = typeof agentSessionTurnSchema.Type;
export type AgentLatestTurn = typeof agentLatestTurnSchema.Type;
export type AgentSessionStatusQuery = typeof agentSessionStatusQuerySchema.Type;
export type AgentSessionStatusOutput = typeof agentSessionStatusOutputSchema.Type;
export type AgentPromptModifier = typeof agentPromptModifierSchema.Type;
export type SendAgentPromptInput = typeof sendAgentPromptInputSchema.Type;
export type SendAgentPromptOutput = typeof sendAgentPromptOutputSchema.Type;
export type AgentConversationRole = typeof agentConversationRoleSchema.Type;
export type AgentConversationMessage = typeof agentConversationMessageSchema.Type;
export type AgentSessionConversationQuery = typeof agentSessionConversationQuerySchema.Type;
export type AgentSessionConversationOutput = typeof agentSessionConversationOutputSchema.Type;
export type InterruptAgentSessionOutput = typeof interruptAgentSessionOutputSchema.Type;
