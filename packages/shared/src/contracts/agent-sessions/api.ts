import { Schema } from 'effect';

import {
  runtimeDatabaseFailedErrorSchema,
  sessionLaunchRejectedErrorSchema,
} from '../api/errors.js';
import { apiInfrastructureErrorSchema } from '../api/responses.js';
import type { ApiEndpoint } from '../api/types.js';
import { nonNegativeInteger, positiveInteger } from '../scalars.js';
import { agentSessionRouteParamsSchema } from '../surfaces/types.js';
import {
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
import {
  agentSessionActivityOutputSchema,
  fluidcastSessionUnreadableReasonSchema,
  fluidcastStartFailedReasonSchema,
  setAgentSessionInteractionModeInputSchema,
  setAgentSessionInteractionModeOutputSchema,
} from './types.js';

const errorEnvelopeFields = { message: Schema.String, requestId: Schema.String } as const;

export const agentSessionActivityUnavailableErrorSchema = Schema.Struct({
  code: Schema.Literal('agent_session_activity_unavailable'),
  status: Schema.Literal(500),
  message: Schema.String,
  requestId: Schema.String,
});

export const agentSessionActivityApiErrorSchema = Schema.Union([
  agentSessionActivityUnavailableErrorSchema,
  apiInfrastructureErrorSchema,
]);

/** The agent does not exist, or no pane holds it any more. */
export const agentSessionNotFoundErrorSchema = Schema.Struct({
  code: Schema.Literal('agent_session_not_found'),
  status: Schema.Literal(404),
  ...errorEnvelopeFields,
});

/** The agent's worktree or project is being deleted. */
export const agentSessionDeletingErrorSchema = Schema.Struct({
  code: Schema.Literal('agent_session_deleting'),
  status: Schema.Literal(409),
  ...errorEnvelopeFields,
});

/** The agent's harness metadata cannot identify its native session, so it is not replaced. */
export const agentSessionMetadataUnusableErrorSchema = Schema.Struct({
  code: Schema.Literal('agent_session_metadata_unusable'),
  status: Schema.Literal(409),
  ...errorEnvelopeFields,
  data: Schema.Struct({
    reason: Schema.Literals(['harness_metadata_missing', 'harness_metadata_invalid']),
  }),
});

/** Fluidcast is off or misconfigured, or the agent's harness has no SDK worker. */
export const fluidcastUnavailableErrorSchema = Schema.Struct({
  code: Schema.Literal('fluidcast_unavailable'),
  status: Schema.Literal(409),
  ...errorEnvelopeFields,
  data: Schema.Struct({
    reason: Schema.Literals(['disabled', 'invalid_config', 'harness_unsupported']),
  }),
});

/** GUI chat mode is not supported by the agent's harness. */
export const guiUnavailableErrorSchema = Schema.Struct({
  code: Schema.Literal('gui_unavailable'),
  status: Schema.Literal(409),
  ...errorEnvelopeFields,
  data: Schema.Struct({
    reason: Schema.Literal('harness_unsupported'),
  }),
});

/** The agent's native session could not be attached for GUI mode. */
export const guiSessionUnreadableErrorSchema = Schema.Struct({
  code: Schema.Literal('gui_session_unreadable'),
  status: Schema.Literal(422),
  ...errorEnvelopeFields,
});

/** The GUI SDK session could not be started. */
export const guiSessionStartFailedErrorSchema = Schema.Struct({
  code: Schema.Literal('gui_session_start_failed'),
  status: Schema.Literal(500),
  ...errorEnvelopeFields,
});

/** The agent's native session could not be attached; the terminal was stopped and nothing replaced it. */
export const fluidcastSessionUnreadableErrorSchema = Schema.Struct({
  code: Schema.Literal('fluidcast_session_unreadable'),
  status: Schema.Literal(422),
  ...errorEnvelopeFields,
  data: Schema.Struct({ reason: fluidcastSessionUnreadableReasonSchema }),
});

/** The Fluidcast session could not be built; the terminal was stopped and nothing replaced it. */
export const fluidcastStartFailedErrorSchema = Schema.Struct({
  code: Schema.Literal('fluidcast_start_failed'),
  status: Schema.Literal(500),
  ...errorEnvelopeFields,
  data: Schema.Struct({ reason: fluidcastStartFailedReasonSchema }),
});

/** The switch's `from` no longer names the agent's controller; nothing changed. */
export const agentInteractionChangedErrorSchema = Schema.Struct({
  code: Schema.Literal('agent_interaction_changed'),
  status: Schema.Literal(409),
  ...errorEnvelopeFields,
});

/** The terminal stop reported an error, so Fluidcast was not started; the message carries the diagnostic. */
export const agentTerminalStopFailedErrorSchema = Schema.Struct({
  code: Schema.Literal('agent_terminal_stop_failed'),
  status: Schema.Literal(500),
  ...errorEnvelopeFields,
});

export const agentInteractionModeApiErrorSchema = Schema.Union([
  apiInfrastructureErrorSchema,
  runtimeDatabaseFailedErrorSchema,
  agentSessionNotFoundErrorSchema,
  agentSessionDeletingErrorSchema,
  agentSessionMetadataUnusableErrorSchema,
  sessionLaunchRejectedErrorSchema,
  fluidcastUnavailableErrorSchema,
  fluidcastSessionUnreadableErrorSchema,
  fluidcastStartFailedErrorSchema,
  guiUnavailableErrorSchema,
  guiSessionUnreadableErrorSchema,
  guiSessionStartFailedErrorSchema,
  agentInteractionChangedErrorSchema,
  agentTerminalStopFailedErrorSchema,
]);

export const invalidPromptInputReasonSchema = Schema.Literals([
  'empty_input',
  'invalid_modifier',
  'invalid_prompt',
]);

export const agentNotRunningReasonSchema = Schema.Literals([
  'active_process_missing',
  'active_process_not_running',
]);

export const agentNotReadyReasonSchema = Schema.Literals([
  'readiness_timeout',
  'program_status_unreported',
  'capture_gap',
  'harness_unavailable',
]);

export const agentBusyReasonSchema = Schema.Literals(['working', 'blocked', 'capture_advanced']);

export const agentConversationUnavailableReasonSchema = Schema.Literals([
  'harness_unavailable',
  'observation_unavailable',
  'turn_not_ended',
  'reply_not_found',
  'native_source_unreadable',
]);

export const invalidPromptInputErrorSchema = Schema.Struct({
  code: Schema.Literal('invalid_prompt_input'),
  status: Schema.Literal(400),
  ...errorEnvelopeFields,
  data: Schema.Struct({
    reason: invalidPromptInputReasonSchema,
    modifierIndex: Schema.optional(nonNegativeInteger),
    modifierKind: Schema.optional(Schema.String),
    modifierName: Schema.optional(Schema.String),
  }),
});

export const agentInVoiceModeErrorSchema = Schema.Struct({
  code: Schema.Literal('agent_in_voice_mode'),
  status: Schema.Literal(409),
  ...errorEnvelopeFields,
  data: Schema.Struct({
    agentSessionId: positiveInteger,
    mode: Schema.Literals(['fluidcast', 'fluidcast_failed']),
  }),
});

export const agentNotRunningErrorSchema = Schema.Struct({
  code: Schema.Literal('agent_not_running'),
  status: Schema.Literal(409),
  ...errorEnvelopeFields,
  data: Schema.Struct({ reason: agentNotRunningReasonSchema }),
});

export const agentNotReadyErrorSchema = Schema.Struct({
  code: Schema.Literal('agent_not_ready'),
  status: Schema.Literal(409),
  ...errorEnvelopeFields,
  data: Schema.Struct({ reason: agentNotReadyReasonSchema }),
});

export const agentBusyErrorSchema = Schema.Struct({
  code: Schema.Literal('agent_busy'),
  status: Schema.Literal(409),
  ...errorEnvelopeFields,
  data: Schema.Struct({ reason: agentBusyReasonSchema }),
});

export const conversationUnavailableErrorSchema = Schema.Struct({
  code: Schema.Literal('conversation_unavailable'),
  status: Schema.Literal(409),
  ...errorEnvelopeFields,
  data: Schema.Struct({ reason: agentConversationUnavailableReasonSchema }),
});

export const agentInputWriteFailedErrorSchema = Schema.Struct({
  code: Schema.Literal('agent_input_write_failed'),
  status: Schema.Literal(500),
  ...errorEnvelopeFields,
});

export const listAgentSessionsApiErrorSchema = Schema.Union([
  apiInfrastructureErrorSchema,
  runtimeDatabaseFailedErrorSchema,
]);

export const agentSessionStatusApiErrorSchema = Schema.Union([
  apiInfrastructureErrorSchema,
  runtimeDatabaseFailedErrorSchema,
  agentSessionNotFoundErrorSchema,
]);

export const sendAgentPromptApiErrorSchema = Schema.Union([
  apiInfrastructureErrorSchema,
  runtimeDatabaseFailedErrorSchema,
  invalidPromptInputErrorSchema,
  agentSessionNotFoundErrorSchema,
  agentInVoiceModeErrorSchema,
  agentInteractionChangedErrorSchema,
  agentNotRunningErrorSchema,
  agentNotReadyErrorSchema,
  agentBusyErrorSchema,
  agentInputWriteFailedErrorSchema,
]);

export const agentSessionConversationApiErrorSchema = Schema.Union([
  apiInfrastructureErrorSchema,
  runtimeDatabaseFailedErrorSchema,
  agentSessionNotFoundErrorSchema,
  conversationUnavailableErrorSchema,
]);

export const interruptAgentSessionApiErrorSchema = Schema.Union([
  apiInfrastructureErrorSchema,
  runtimeDatabaseFailedErrorSchema,
  agentSessionNotFoundErrorSchema,
  agentInVoiceModeErrorSchema,
  agentInteractionChangedErrorSchema,
  agentNotRunningErrorSchema,
  agentNotReadyErrorSchema,
  agentInputWriteFailedErrorSchema,
]);

export const agentSessionsEndpoints = {
  /** Lists the agent sessions panes hold, with placement, native identity and live state. */
  list: {
    id: 'agent-sessions.list',
    method: 'GET',
    path: '/agent-sessions',
    query: listAgentSessionsQuerySchema,
    output: listAgentSessionsOutputSchema,
    errors: listAgentSessionsApiErrorSchema,
  },
  activity: {
    id: 'agent-sessions.activity',
    method: 'GET',
    path: '/agent-sessions/activity',
    output: agentSessionActivityOutputSchema,
    errors: agentSessionActivityApiErrorSchema,
  },
  /** Switches the agent between its terminal and a Fluidcast session; idempotent per mode. */
  setInteractionMode: {
    id: 'agent-sessions.set-interaction-mode',
    method: 'PUT',
    path: '/agent-sessions/:agentSessionId/interaction-mode',
    params: agentSessionRouteParamsSchema,
    body: setAgentSessionInteractionModeInputSchema,
    output: setAgentSessionInteractionModeOutputSchema,
    errors: agentInteractionModeApiErrorSchema,
  },
  /** Returns live session status, placement, turns, and read-derived ADR 0009 latest-turn classification. */
  getStatus: {
    id: 'agent-sessions.get-status',
    method: 'GET',
    path: '/agent-sessions/:agentSessionId',
    params: agentSessionRouteParamsSchema,
    query: agentSessionStatusQuerySchema,
    output: agentSessionStatusOutputSchema,
    errors: agentSessionStatusApiErrorSchema,
  },
  /** Validates and admits a prompt (with optional modifiers) into a running terminal agent session. */
  sendPrompt: {
    id: 'agent-sessions.send-prompt',
    method: 'POST',
    path: '/agent-sessions/:agentSessionId/prompts',
    params: agentSessionRouteParamsSchema,
    body: sendAgentPromptInputSchema,
    output: sendAgentPromptOutputSchema,
    errors: sendAgentPromptApiErrorSchema,
  },
  /** Reads the latest assistant reply or the flattened full conversation from the harness's native source. */
  getConversation: {
    id: 'agent-sessions.get-conversation',
    method: 'GET',
    path: '/agent-sessions/:agentSessionId/conversation',
    params: agentSessionRouteParamsSchema,
    query: agentSessionConversationQuerySchema,
    output: agentSessionConversationOutputSchema,
    errors: agentSessionConversationApiErrorSchema,
  },
  /** Delivers the harness's clean interrupt sequence to a running terminal agent session without exiting it. */
  interrupt: {
    id: 'agent-sessions.interrupt',
    method: 'POST',
    path: '/agent-sessions/:agentSessionId/interrupt',
    params: agentSessionRouteParamsSchema,
    output: interruptAgentSessionOutputSchema,
    errors: interruptAgentSessionApiErrorSchema,
  },
} as const satisfies {
  readonly list: ApiEndpoint<
    undefined,
    typeof listAgentSessionsOutputSchema,
    typeof listAgentSessionsApiErrorSchema,
    undefined,
    typeof listAgentSessionsQuerySchema
  >;
  readonly activity: ApiEndpoint<
    undefined,
    typeof agentSessionActivityOutputSchema,
    typeof agentSessionActivityApiErrorSchema
  >;
  readonly setInteractionMode: ApiEndpoint<
    typeof setAgentSessionInteractionModeInputSchema,
    typeof setAgentSessionInteractionModeOutputSchema,
    typeof agentInteractionModeApiErrorSchema,
    typeof agentSessionRouteParamsSchema
  >;
  readonly getStatus: ApiEndpoint<
    undefined,
    typeof agentSessionStatusOutputSchema,
    typeof agentSessionStatusApiErrorSchema,
    typeof agentSessionRouteParamsSchema,
    typeof agentSessionStatusQuerySchema
  >;
  readonly sendPrompt: ApiEndpoint<
    typeof sendAgentPromptInputSchema,
    typeof sendAgentPromptOutputSchema,
    typeof sendAgentPromptApiErrorSchema,
    typeof agentSessionRouteParamsSchema
  >;
  readonly getConversation: ApiEndpoint<
    undefined,
    typeof agentSessionConversationOutputSchema,
    typeof agentSessionConversationApiErrorSchema,
    typeof agentSessionRouteParamsSchema,
    typeof agentSessionConversationQuerySchema
  >;
  readonly interrupt: ApiEndpoint<
    undefined,
    typeof interruptAgentSessionOutputSchema,
    typeof interruptAgentSessionApiErrorSchema,
    typeof agentSessionRouteParamsSchema
  >;
};

export type AgentInteractionModeApiError = typeof agentInteractionModeApiErrorSchema.Type;
export type InvalidPromptInputReason = typeof invalidPromptInputReasonSchema.Type;
export type AgentNotRunningReason = typeof agentNotRunningReasonSchema.Type;
export type AgentNotReadyReason = typeof agentNotReadyReasonSchema.Type;
export type AgentBusyReason = typeof agentBusyReasonSchema.Type;
export type AgentConversationUnavailableReason =
  typeof agentConversationUnavailableReasonSchema.Type;
export type InvalidPromptInputError = typeof invalidPromptInputErrorSchema.Type;
export type AgentInVoiceModeError = typeof agentInVoiceModeErrorSchema.Type;
export type AgentNotRunningError = typeof agentNotRunningErrorSchema.Type;
export type AgentNotReadyError = typeof agentNotReadyErrorSchema.Type;
export type AgentBusyError = typeof agentBusyErrorSchema.Type;
export type ConversationUnavailableError = typeof conversationUnavailableErrorSchema.Type;
export type AgentInputWriteFailedError = typeof agentInputWriteFailedErrorSchema.Type;
export type ListAgentSessionsApiError = typeof listAgentSessionsApiErrorSchema.Type;
export type AgentSessionStatusApiError = typeof agentSessionStatusApiErrorSchema.Type;
export type SendAgentPromptApiError = typeof sendAgentPromptApiErrorSchema.Type;
export type AgentSessionConversationApiError = typeof agentSessionConversationApiErrorSchema.Type;
export type InterruptAgentSessionApiError = typeof interruptAgentSessionApiErrorSchema.Type;
