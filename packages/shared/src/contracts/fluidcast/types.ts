import { Schema } from 'effect';

import { apiInfrastructureErrorSchema } from '../api/responses.js';

/**
 * Fluidcast session payloads (commands, subscription messages, worker summaries, transcripts and
 * skills) are the Fluidcast SDK's own protocol. They stay opaque here and are decoded with the
 * SDK's schemas at either end.
 */

export const fluidcastSessionRouteParamsSchema = Schema.Struct({
  fluidcastSessionId: Schema.String,
});

export const fluidcastSpeechRouteParamsSchema = Schema.Struct({
  fluidcastSessionId: Schema.String,
  actionId: Schema.String,
});

export const fluidcastPromptRouteParamsSchema = Schema.Struct({
  fluidcastSessionId: Schema.String,
  requestId: Schema.String,
});

const errorEnvelopeFields = { message: Schema.String, requestId: Schema.String } as const;

/** The session is unknown or stopped: a request meant for an earlier session never reaches a replacement. */
export const fluidcastSessionNotFoundErrorSchema = Schema.Struct({
  code: Schema.Literal('fluidcast_session_not_found'),
  status: Schema.Literal(404),
  ...errorEnvelopeFields,
  data: Schema.Struct({ fluidcastSessionId: Schema.String }),
});

/** The body is not a Fluidcast command. */
export const fluidcastCommandInvalidErrorSchema = Schema.Struct({
  code: Schema.Literal('fluidcast_command_invalid'),
  status: Schema.Literal(400),
  ...errorEnvelopeFields,
});

/** The session refused the command; `rejection` is the SDK-encoded `CommandRejected` or `ToolCommandRejected`. */
export const fluidcastCommandRejectedErrorSchema = Schema.Struct({
  code: Schema.Literal('fluidcast_command_rejected'),
  status: Schema.Literal(409),
  ...errorEnvelopeFields,
  data: Schema.Struct({ rejection: Schema.Unknown }),
});

/** The action is not a speak line the session currently holds. */
export const fluidcastSpeechNotFoundErrorSchema = Schema.Struct({
  code: Schema.Literal('fluidcast_speech_not_found'),
  status: Schema.Literal(404),
  ...errorEnvelopeFields,
});

/** The speech service failed before the first byte; `reason` is the SDK's failure tag. */
export const fluidcastSpeechFailedErrorSchema = Schema.Struct({
  code: Schema.Literal('fluidcast_speech_failed'),
  status: Schema.Literal(502),
  ...errorEnvelopeFields,
  data: Schema.Struct({ reason: Schema.String }),
});

/** The worker's skills could not be listed: the agent failed, or did not answer in time. */
export const fluidcastSkillsUnavailableErrorSchema = Schema.Struct({
  code: Schema.Literal('fluidcast_skills_unavailable'),
  status: Schema.Literal(502),
  ...errorEnvelopeFields,
  data: Schema.Struct({ reason: Schema.Literals(['Failed', 'TimedOut']) }),
});

/** The body is not a Fluidcast worker interaction response. */
export const fluidcastPromptResponseInvalidErrorSchema = Schema.Struct({
  code: Schema.Literal('fluidcast_prompt_response_invalid'),
  status: Schema.Literal(400),
  ...errorEnvelopeFields,
});

/** The worker refused the prompt response; `error` is the SDK-encoded `InteractionError`. */
export const fluidcastPromptRejectedErrorSchema = Schema.Struct({
  code: Schema.Literal('fluidcast_prompt_rejected'),
  status: Schema.Literal(409),
  ...errorEnvelopeFields,
  data: Schema.Struct({ error: Schema.Unknown }),
});

/** The worker faulted while handling the prompt response; `reason` is the `ToolFault` reason. */
export const fluidcastPromptFailedErrorSchema = Schema.Struct({
  code: Schema.Literal('fluidcast_prompt_failed'),
  status: Schema.Literal(502),
  ...errorEnvelopeFields,
  data: Schema.Struct({ reason: Schema.String }),
});

export const fluidcastStreamApiErrorSchema = Schema.Union([
  apiInfrastructureErrorSchema,
  fluidcastSessionNotFoundErrorSchema,
]);

export const fluidcastCommandApiErrorSchema = Schema.Union([
  apiInfrastructureErrorSchema,
  fluidcastSessionNotFoundErrorSchema,
  fluidcastCommandInvalidErrorSchema,
  fluidcastCommandRejectedErrorSchema,
]);

export const fluidcastSpeechApiErrorSchema = Schema.Union([
  apiInfrastructureErrorSchema,
  fluidcastSessionNotFoundErrorSchema,
  fluidcastSpeechNotFoundErrorSchema,
  fluidcastSpeechFailedErrorSchema,
]);

export const fluidcastSkillsApiErrorSchema = Schema.Union([
  apiInfrastructureErrorSchema,
  fluidcastSessionNotFoundErrorSchema,
  fluidcastSkillsUnavailableErrorSchema,
]);

export const fluidcastPromptResponseApiErrorSchema = Schema.Union([
  apiInfrastructureErrorSchema,
  fluidcastSessionNotFoundErrorSchema,
  fluidcastPromptResponseInvalidErrorSchema,
  fluidcastPromptRejectedErrorSchema,
  fluidcastPromptFailedErrorSchema,
]);

export type FluidcastSessionRouteParams = typeof fluidcastSessionRouteParamsSchema.Type;
export type FluidcastSpeechRouteParams = typeof fluidcastSpeechRouteParamsSchema.Type;
export type FluidcastPromptRouteParams = typeof fluidcastPromptRouteParamsSchema.Type;
