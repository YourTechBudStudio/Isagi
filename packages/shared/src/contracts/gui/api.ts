import { Schema } from 'effect';

import {
  agentInteractionChangedErrorSchema,
  agentSessionDeletingErrorSchema,
  agentSessionNotFoundErrorSchema,
  guiSessionStartFailedErrorSchema,
  guiSessionUnreadableErrorSchema,
  guiUnavailableErrorSchema,
  invalidPromptInputErrorSchema,
} from '../agent-sessions/api.js';
import {
  runtimeDatabaseFailedErrorSchema,
  sessionLaunchRejectedErrorSchema,
} from '../api/errors.js';
import { apiInfrastructureErrorSchema } from '../api/responses.js';
import type {
  ApiBinaryUploadEndpoint,
  ApiContentEndpoint,
  ApiEndpoint,
  ApiEventStreamEndpoint,
} from '../api/types.js';
import { agentSessionRouteParamsSchema, composerOptionKeySchema } from '../surfaces/types.js';
import {
  artifactUnreadableReasonSchema,
  attachmentRefSchema,
  compactGuiSessionInputSchema,
  compactGuiSessionOutputSchema,
  deleteQueuedPromptOutputSchema,
  guiAttachmentAllowedMediaTypes,
  guiAttachmentMaxBytes,
  guiAttachmentRouteParamsSchema,
  guiCompactRefusalReasonSchema,
  guiInteractionRouteParamsSchema,
  guiQueuedPromptRouteParamsSchema,
  guiSpawnRouteParamsSchema,
  guiUploadAttachmentQuerySchema,
  guiWorkflowAgentRouteParamsSchema,
  guiRewindRefusalReasonSchema,
  interactionResponseSchema,
  interruptGuiSessionOutputSchema,
  listResumableGuiSessionsOutputSchema,
  messageGuiSubagentInputSchema,
  messageGuiSubagentOutputSchema,
  openGuiArtifactInputSchema,
  openGuiArtifactOutputSchema,
  openGuiSessionInputSchema,
  openGuiSessionOutputSchema,
  previewGuiRewindInputSchema,
  previewGuiRewindOutputSchema,
  probeGuiArtifactsInputSchema,
  probeGuiArtifactsOutputSchema,
  readGuiArtifactInputSchema,
  readGuiArtifactOutputSchema,
  resetGuiSessionInputSchema,
  respondGuiInteractionOutputSchema,
  resumeGuiSessionInputSchema,
  resumeGuiSessionOutputSchema,
  rewindGuiSessionInputSchema,
  rewindGuiSessionOutputSchema,
  sendGuiMessageInputSchema,
  sendGuiMessageOutputSchema,
  sendNextQueuedPromptOutputSchema,
  stopGuiSpawnOutputSchema,
  stopGuiSwarmOutputSchema,
  updateGuiSettingsInputSchema,
  updateGuiSettingsOutputSchema,
  updateQueuedPromptInputSchema,
  updateQueuedPromptOutputSchema,
  workflowAgentTranscriptOutputSchema,
} from './types.js';

const errorEnvelopeFields = { message: Schema.String, requestId: Schema.String } as const;

export const guiModeRequiredErrorSchema = Schema.Struct({
  code: Schema.Literal('gui_mode_required'),
  status: Schema.Literal(409),
  ...errorEnvelopeFields,
});

export const queuedPromptNotFoundErrorSchema = Schema.Struct({
  code: Schema.Literal('queued_prompt_not_found'),
  status: Schema.Literal(404),
  ...errorEnvelopeFields,
});

export const guiSessionNotLiveErrorSchema = Schema.Struct({
  code: Schema.Literal('gui_session_not_live'),
  status: Schema.Literal(409),
  ...errorEnvelopeFields,
});

export const guiSessionFaultedErrorSchema = Schema.Struct({
  code: Schema.Literal('gui_session_faulted'),
  status: Schema.Literal(409),
  ...errorEnvelopeFields,
  data: Schema.optional(Schema.Struct({ code: Schema.String, detail: Schema.String })),
});

export {
  guiSessionStartFailedErrorSchema,
  guiSessionUnreadableErrorSchema,
  guiUnavailableErrorSchema,
};

export const guiActionFailedErrorSchema = Schema.Struct({
  code: Schema.Literal('gui_action_failed'),
  status: Schema.Literal(500),
  ...errorEnvelopeFields,
});

export const guiResetFailedErrorSchema = Schema.Struct({
  code: Schema.Literal('gui_reset_failed'),
  status: Schema.Literal(500),
  ...errorEnvelopeFields,
});

export const steerUnsupportedErrorSchema = Schema.Struct({
  code: Schema.Literal('steer_unsupported'),
  status: Schema.Literal(409),
  ...errorEnvelopeFields,
});

export const invalidAttachmentErrorSchema = Schema.Struct({
  code: Schema.Literal('invalid_attachment'),
  status: Schema.Literal(400),
  ...errorEnvelopeFields,
});

export const attachmentTooLargeErrorSchema = Schema.Struct({
  code: Schema.Literal('attachment_too_large'),
  status: Schema.Literal(413),
  ...errorEnvelopeFields,
  data: Schema.Struct({ maxBytes: Schema.Number }),
});

export const attachmentWriteFailedErrorSchema = Schema.Struct({
  code: Schema.Literal('attachment_write_failed'),
  status: Schema.Literal(500),
  ...errorEnvelopeFields,
});

export const attachmentNotFoundErrorSchema = Schema.Struct({
  code: Schema.Literal('attachment_not_found'),
  status: Schema.Literal(404),
  ...errorEnvelopeFields,
});

export const invalidInteractionResponseErrorSchema = Schema.Struct({
  code: Schema.Literal('invalid_interaction_response'),
  status: Schema.Literal(400),
  ...errorEnvelopeFields,
});

export const interactionNotFoundErrorSchema = Schema.Struct({
  code: Schema.Literal('interaction_not_found'),
  status: Schema.Literal(404),
  ...errorEnvelopeFields,
});

export const invalidGuiSettingErrorSchema = Schema.Struct({
  code: Schema.Literal('invalid_gui_setting'),
  status: Schema.Literal(400),
  ...errorEnvelopeFields,
});

export const optionUnavailableErrorSchema = Schema.Struct({
  code: Schema.Literal('option_unavailable'),
  status: Schema.Literal(409),
  ...errorEnvelopeFields,
  data: Schema.Struct({ key: composerOptionKeySchema }),
});

export const planUnsupportedErrorSchema = Schema.Struct({
  code: Schema.Literal('plan_unsupported'),
  status: Schema.Literal(409),
  ...errorEnvelopeFields,
});

export const spawnNotFoundErrorSchema = Schema.Struct({
  code: Schema.Literal('spawn_not_found'),
  status: Schema.Literal(404),
  ...errorEnvelopeFields,
});

export const spawnActionUnsupportedErrorSchema = Schema.Struct({
  code: Schema.Literal('spawn_action_unsupported'),
  status: Schema.Literal(409),
  ...errorEnvelopeFields,
});

export const swarmActionUnsupportedErrorSchema = Schema.Struct({
  code: Schema.Literal('swarm_action_unsupported'),
  status: Schema.Literal(409),
  ...errorEnvelopeFields,
});

export const guiSessionBusyErrorSchema = Schema.Struct({
  code: Schema.Literal('gui_session_busy'),
  status: Schema.Literal(409),
  ...errorEnvelopeFields,
});

export const guiResumeSessionInUseErrorSchema = Schema.Struct({
  code: Schema.Literal('gui_resume_session_in_use'),
  status: Schema.Literal(409),
  ...errorEnvelopeFields,
});

export const guiResumeSessionNotFoundErrorSchema = Schema.Struct({
  code: Schema.Literal('gui_resume_session_not_found'),
  status: Schema.Literal(404),
  ...errorEnvelopeFields,
});

export const guiResumeUnsupportedErrorSchema = Schema.Struct({
  code: Schema.Literal('gui_resume_unsupported'),
  status: Schema.Literal(409),
  ...errorEnvelopeFields,
});

export const guiResumeListingUnavailableErrorSchema = Schema.Struct({
  code: Schema.Literal('gui_resume_listing_unavailable'),
  status: Schema.Literal(503),
  ...errorEnvelopeFields,
  data: Schema.Struct({
    reason: Schema.Literals(['probe_failed', 'store_unreadable']),
  }),
});

export const guiRewindRefusedErrorSchema = Schema.Struct({
  code: Schema.Literal('gui_rewind_refused'),
  status: Schema.Literal(409),
  ...errorEnvelopeFields,
  data: Schema.Struct({
    reason: guiRewindRefusalReasonSchema,
  }),
});

export const guiCompactRefusedErrorSchema = Schema.Struct({
  code: Schema.Literal('gui_compact_refused'),
  status: Schema.Literal(409),
  ...errorEnvelopeFields,
  data: Schema.Struct({
    reason: guiCompactRefusalReasonSchema,
  }),
});

export const artifactNotFoundErrorSchema = Schema.Struct({
  code: Schema.Literal('artifact_not_found'),
  status: Schema.Literal(404),
  ...errorEnvelopeFields,
});

export const artifactTooLargeErrorSchema = Schema.Struct({
  code: Schema.Literal('artifact_too_large'),
  status: Schema.Literal(413),
  ...errorEnvelopeFields,
  data: Schema.Struct({ maxBytes: Schema.Number }),
});

export const artifactUnreadableErrorSchema = Schema.Struct({
  code: Schema.Literal('artifact_unreadable'),
  status: Schema.Literal(422),
  ...errorEnvelopeFields,
  data: Schema.Struct({ reason: artifactUnreadableReasonSchema }),
});

export const openGuiSessionApiErrorSchema = Schema.Union([
  apiInfrastructureErrorSchema,
  runtimeDatabaseFailedErrorSchema,
  agentSessionNotFoundErrorSchema,
  agentSessionDeletingErrorSchema,
  guiModeRequiredErrorSchema,
  guiSessionFaultedErrorSchema,
  sessionLaunchRejectedErrorSchema,
  guiSessionUnreadableErrorSchema,
  guiSessionStartFailedErrorSchema,
]);

export const resetGuiSessionApiErrorSchema = Schema.Union([
  apiInfrastructureErrorSchema,
  runtimeDatabaseFailedErrorSchema,
  agentSessionNotFoundErrorSchema,
  agentSessionDeletingErrorSchema,
  guiModeRequiredErrorSchema,
  agentInteractionChangedErrorSchema,
  sessionLaunchRejectedErrorSchema,
  guiResetFailedErrorSchema,
  guiSessionUnreadableErrorSchema,
  guiSessionStartFailedErrorSchema,
]);

export const guiEventsApiErrorSchema = Schema.Union([
  apiInfrastructureErrorSchema,
  runtimeDatabaseFailedErrorSchema,
  agentSessionNotFoundErrorSchema,
  guiModeRequiredErrorSchema,
  guiSessionNotLiveErrorSchema,
  guiSessionFaultedErrorSchema,
]);

export const sendGuiMessageApiErrorSchema = Schema.Union([
  apiInfrastructureErrorSchema,
  invalidPromptInputErrorSchema,
  invalidAttachmentErrorSchema,
  agentSessionNotFoundErrorSchema,
  guiModeRequiredErrorSchema,
  guiSessionNotLiveErrorSchema,
  guiSessionFaultedErrorSchema,
  steerUnsupportedErrorSchema,
  guiActionFailedErrorSchema,
]);

export const updateQueuedPromptApiErrorSchema = Schema.Union([
  apiInfrastructureErrorSchema,
  invalidPromptInputErrorSchema,
  agentSessionNotFoundErrorSchema,
  guiModeRequiredErrorSchema,
  guiSessionNotLiveErrorSchema,
  guiSessionFaultedErrorSchema,
  queuedPromptNotFoundErrorSchema,
  guiActionFailedErrorSchema,
]);

export const deleteQueuedPromptApiErrorSchema = Schema.Union([
  apiInfrastructureErrorSchema,
  agentSessionNotFoundErrorSchema,
  guiModeRequiredErrorSchema,
  guiSessionNotLiveErrorSchema,
  guiSessionFaultedErrorSchema,
  queuedPromptNotFoundErrorSchema,
  guiActionFailedErrorSchema,
]);

export const interruptGuiSessionApiErrorSchema = Schema.Union([
  apiInfrastructureErrorSchema,
  agentSessionNotFoundErrorSchema,
  guiModeRequiredErrorSchema,
  guiSessionNotLiveErrorSchema,
  guiSessionFaultedErrorSchema,
  guiActionFailedErrorSchema,
]);

export const compactGuiSessionApiErrorSchema = Schema.Union([
  apiInfrastructureErrorSchema,
  agentSessionNotFoundErrorSchema,
  guiModeRequiredErrorSchema,
  guiSessionNotLiveErrorSchema,
  guiSessionFaultedErrorSchema,
  guiCompactRefusedErrorSchema,
  guiActionFailedErrorSchema,
]);

export const previewGuiRewindApiErrorSchema = Schema.Union([
  apiInfrastructureErrorSchema,
  agentSessionNotFoundErrorSchema,
  guiModeRequiredErrorSchema,
  guiSessionNotLiveErrorSchema,
  guiSessionFaultedErrorSchema,
  guiRewindRefusedErrorSchema,
  guiActionFailedErrorSchema,
]);

export const rewindGuiSessionApiErrorSchema = Schema.Union([
  apiInfrastructureErrorSchema,
  agentSessionNotFoundErrorSchema,
  guiModeRequiredErrorSchema,
  guiSessionNotLiveErrorSchema,
  guiSessionFaultedErrorSchema,
  agentInteractionChangedErrorSchema,
  guiRewindRefusedErrorSchema,
  guiActionFailedErrorSchema,
]);

export const respondGuiInteractionApiErrorSchema = Schema.Union([
  apiInfrastructureErrorSchema,
  invalidInteractionResponseErrorSchema,
  interactionNotFoundErrorSchema,
  agentSessionNotFoundErrorSchema,
  guiModeRequiredErrorSchema,
  guiSessionNotLiveErrorSchema,
  guiSessionFaultedErrorSchema,
  guiActionFailedErrorSchema,
]);

export const updateGuiSettingsApiErrorSchema = Schema.Union([
  apiInfrastructureErrorSchema,
  invalidGuiSettingErrorSchema,
  agentSessionNotFoundErrorSchema,
  optionUnavailableErrorSchema,
  planUnsupportedErrorSchema,
  guiModeRequiredErrorSchema,
  guiSessionNotLiveErrorSchema,
  guiSessionFaultedErrorSchema,
  guiActionFailedErrorSchema,
]);

export const messageGuiSubagentApiErrorSchema = Schema.Union([
  apiInfrastructureErrorSchema,
  invalidPromptInputErrorSchema,
  agentSessionNotFoundErrorSchema,
  guiModeRequiredErrorSchema,
  guiSessionNotLiveErrorSchema,
  guiSessionFaultedErrorSchema,
  spawnNotFoundErrorSchema,
  spawnActionUnsupportedErrorSchema,
  guiActionFailedErrorSchema,
]);

export const stopGuiSpawnApiErrorSchema = Schema.Union([
  apiInfrastructureErrorSchema,
  agentSessionNotFoundErrorSchema,
  guiModeRequiredErrorSchema,
  guiSessionNotLiveErrorSchema,
  guiSessionFaultedErrorSchema,
  spawnNotFoundErrorSchema,
  spawnActionUnsupportedErrorSchema,
  guiActionFailedErrorSchema,
]);

export const stopGuiSwarmApiErrorSchema = Schema.Union([
  apiInfrastructureErrorSchema,
  agentSessionNotFoundErrorSchema,
  guiModeRequiredErrorSchema,
  guiSessionNotLiveErrorSchema,
  guiSessionFaultedErrorSchema,
  swarmActionUnsupportedErrorSchema,
  guiActionFailedErrorSchema,
]);

export const workflowAgentTranscriptApiErrorSchema = Schema.Union([
  apiInfrastructureErrorSchema,
  agentSessionNotFoundErrorSchema,
  guiModeRequiredErrorSchema,
  guiSessionNotLiveErrorSchema,
  guiSessionFaultedErrorSchema,
  spawnNotFoundErrorSchema,
  guiActionFailedErrorSchema,
]);

export const listResumableGuiSessionsApiErrorSchema = Schema.Union([
  apiInfrastructureErrorSchema,
  runtimeDatabaseFailedErrorSchema,
  agentSessionNotFoundErrorSchema,
  guiModeRequiredErrorSchema,
  guiResumeUnsupportedErrorSchema,
  guiResumeListingUnavailableErrorSchema,
  guiActionFailedErrorSchema,
]);

export const resumeGuiSessionApiErrorSchema = Schema.Union([
  apiInfrastructureErrorSchema,
  runtimeDatabaseFailedErrorSchema,
  agentSessionNotFoundErrorSchema,
  agentSessionDeletingErrorSchema,
  agentInteractionChangedErrorSchema,
  guiModeRequiredErrorSchema,
  guiSessionBusyErrorSchema,
  guiResumeUnsupportedErrorSchema,
  guiResumeListingUnavailableErrorSchema,
  guiResumeSessionNotFoundErrorSchema,
  guiResumeSessionInUseErrorSchema,
  sessionLaunchRejectedErrorSchema,
  guiSessionUnreadableErrorSchema,
  guiSessionStartFailedErrorSchema,
  guiActionFailedErrorSchema,
]);

export const uploadGuiAttachmentApiErrorSchema = Schema.Union([
  apiInfrastructureErrorSchema,
  invalidAttachmentErrorSchema,
  attachmentTooLargeErrorSchema,
  agentSessionNotFoundErrorSchema,
  attachmentWriteFailedErrorSchema,
]);

export const getGuiAttachmentApiErrorSchema = Schema.Union([
  apiInfrastructureErrorSchema,
  attachmentNotFoundErrorSchema,
]);

export const probeGuiArtifactsApiErrorSchema = Schema.Union([
  apiInfrastructureErrorSchema,
  agentSessionNotFoundErrorSchema,
]);

export const readGuiArtifactApiErrorSchema = Schema.Union([
  apiInfrastructureErrorSchema,
  agentSessionNotFoundErrorSchema,
  artifactNotFoundErrorSchema,
  artifactTooLargeErrorSchema,
  artifactUnreadableErrorSchema,
]);

export const openGuiArtifactApiErrorSchema = Schema.Union([
  apiInfrastructureErrorSchema,
  agentSessionNotFoundErrorSchema,
  guiModeRequiredErrorSchema,
  guiSessionNotLiveErrorSchema,
  guiSessionFaultedErrorSchema,
  guiActionFailedErrorSchema,
]);

export const guiEndpoints = {
  open: {
    id: 'gui.open',
    method: 'POST',
    path: '/agent-sessions/:agentSessionId/gui/open',
    params: agentSessionRouteParamsSchema,
    body: openGuiSessionInputSchema,
    output: openGuiSessionOutputSchema,
    errors: openGuiSessionApiErrorSchema,
  },
  reset: {
    id: 'gui.reset',
    method: 'POST',
    path: '/agent-sessions/:agentSessionId/gui/reset',
    params: agentSessionRouteParamsSchema,
    body: resetGuiSessionInputSchema,
    output: openGuiSessionOutputSchema,
    errors: resetGuiSessionApiErrorSchema,
  },
  send: {
    id: 'gui.send',
    method: 'POST',
    path: '/agent-sessions/:agentSessionId/gui/messages',
    params: agentSessionRouteParamsSchema,
    body: sendGuiMessageInputSchema,
    output: sendGuiMessageOutputSchema,
    errors: sendGuiMessageApiErrorSchema,
  },
  interrupt: {
    id: 'gui.interrupt',
    method: 'POST',
    path: '/agent-sessions/:agentSessionId/gui/interrupt',
    params: agentSessionRouteParamsSchema,
    output: interruptGuiSessionOutputSchema,
    errors: interruptGuiSessionApiErrorSchema,
  },
  compact: {
    id: 'gui.compact',
    method: 'POST',
    path: '/agent-sessions/:agentSessionId/gui/compact',
    params: agentSessionRouteParamsSchema,
    body: compactGuiSessionInputSchema,
    output: compactGuiSessionOutputSchema,
    errors: compactGuiSessionApiErrorSchema,
  },
  respond: {
    id: 'gui.respond',
    method: 'POST',
    path: '/agent-sessions/:agentSessionId/gui/interactions/:requestId/respond',
    params: guiInteractionRouteParamsSchema,
    body: interactionResponseSchema,
    output: respondGuiInteractionOutputSchema,
    errors: respondGuiInteractionApiErrorSchema,
  },
  updateSettings: {
    id: 'gui.update-settings',
    method: 'PATCH',
    path: '/agent-sessions/:agentSessionId/gui/settings',
    params: agentSessionRouteParamsSchema,
    body: updateGuiSettingsInputSchema,
    output: updateGuiSettingsOutputSchema,
    errors: updateGuiSettingsApiErrorSchema,
  },
  messageSubagent: {
    id: 'gui.message-subagent',
    method: 'POST',
    path: '/agent-sessions/:agentSessionId/gui/spawns/:spawnId/messages',
    params: guiSpawnRouteParamsSchema,
    body: messageGuiSubagentInputSchema,
    output: messageGuiSubagentOutputSchema,
    errors: messageGuiSubagentApiErrorSchema,
  },
  stopSpawn: {
    id: 'gui.stop-spawn',
    method: 'POST',
    path: '/agent-sessions/:agentSessionId/gui/spawns/:spawnId/stop',
    params: guiSpawnRouteParamsSchema,
    output: stopGuiSpawnOutputSchema,
    errors: stopGuiSpawnApiErrorSchema,
  },
  stopSwarm: {
    id: 'gui.stop-swarm',
    method: 'POST',
    path: '/agent-sessions/:agentSessionId/gui/swarm/stop',
    params: agentSessionRouteParamsSchema,
    output: stopGuiSwarmOutputSchema,
    errors: stopGuiSwarmApiErrorSchema,
  },
  workflowAgentTranscript: {
    id: 'gui.workflow-agent-transcript',
    method: 'GET',
    path: '/agent-sessions/:agentSessionId/gui/spawns/:spawnId/agents/:agentId/transcript',
    params: guiWorkflowAgentRouteParamsSchema,
    output: workflowAgentTranscriptOutputSchema,
    errors: workflowAgentTranscriptApiErrorSchema,
  },
  listResumableSessions: {
    id: 'gui.list-resumable-sessions',
    method: 'GET',
    path: '/agent-sessions/:agentSessionId/gui/resumable-sessions',
    params: agentSessionRouteParamsSchema,
    output: listResumableGuiSessionsOutputSchema,
    errors: listResumableGuiSessionsApiErrorSchema,
  },
  resume: {
    id: 'gui.resume',
    method: 'POST',
    path: '/agent-sessions/:agentSessionId/gui/resume',
    params: agentSessionRouteParamsSchema,
    body: resumeGuiSessionInputSchema,
    output: resumeGuiSessionOutputSchema,
    errors: resumeGuiSessionApiErrorSchema,
  },
  previewRewind: {
    id: 'gui.rewind.preview',
    method: 'POST',
    path: '/agent-sessions/:agentSessionId/gui/rewind/preview',
    params: agentSessionRouteParamsSchema,
    body: previewGuiRewindInputSchema,
    output: previewGuiRewindOutputSchema,
    errors: previewGuiRewindApiErrorSchema,
  },
  rewind: {
    id: 'gui.rewind',
    method: 'POST',
    path: '/agent-sessions/:agentSessionId/gui/rewind',
    params: agentSessionRouteParamsSchema,
    body: rewindGuiSessionInputSchema,
    output: rewindGuiSessionOutputSchema,
    errors: rewindGuiSessionApiErrorSchema,
  },
  updateQueuedPrompt: {
    id: 'gui.queue.update',
    method: 'PATCH',
    path: '/agent-sessions/:agentSessionId/gui/queue/:promptId',
    params: guiQueuedPromptRouteParamsSchema,
    body: updateQueuedPromptInputSchema,
    output: updateQueuedPromptOutputSchema,
    errors: updateQueuedPromptApiErrorSchema,
  },
  deleteQueuedPrompt: {
    id: 'gui.queue.delete',
    method: 'DELETE',
    path: '/agent-sessions/:agentSessionId/gui/queue/:promptId',
    params: guiQueuedPromptRouteParamsSchema,
    output: deleteQueuedPromptOutputSchema,
    errors: deleteQueuedPromptApiErrorSchema,
  },
  sendNextQueuedPrompt: {
    id: 'gui.queue.send-next',
    method: 'POST',
    path: '/agent-sessions/:agentSessionId/gui/queue/send-next',
    params: agentSessionRouteParamsSchema,
    output: sendNextQueuedPromptOutputSchema,
    errors: deleteQueuedPromptApiErrorSchema,
  },
  probeArtifacts: {
    id: 'gui.artifacts.probe',
    method: 'POST',
    path: '/agent-sessions/:agentSessionId/gui/artifacts/probe',
    params: agentSessionRouteParamsSchema,
    body: probeGuiArtifactsInputSchema,
    output: probeGuiArtifactsOutputSchema,
    errors: probeGuiArtifactsApiErrorSchema,
  },
  readArtifact: {
    id: 'gui.artifacts.read',
    method: 'POST',
    path: '/agent-sessions/:agentSessionId/gui/artifacts/read',
    params: agentSessionRouteParamsSchema,
    body: readGuiArtifactInputSchema,
    output: readGuiArtifactOutputSchema,
    errors: readGuiArtifactApiErrorSchema,
  },
  openArtifact: {
    id: 'gui.artifacts.open',
    method: 'POST',
    path: '/agent-sessions/:agentSessionId/gui/artifacts/open',
    params: agentSessionRouteParamsSchema,
    body: openGuiArtifactInputSchema,
    output: openGuiArtifactOutputSchema,
    errors: openGuiArtifactApiErrorSchema,
  },
} as const satisfies {
  readonly open: ApiEndpoint<
    typeof openGuiSessionInputSchema,
    typeof openGuiSessionOutputSchema,
    typeof openGuiSessionApiErrorSchema,
    typeof agentSessionRouteParamsSchema
  >;
  readonly reset: ApiEndpoint<
    typeof resetGuiSessionInputSchema,
    typeof openGuiSessionOutputSchema,
    typeof resetGuiSessionApiErrorSchema,
    typeof agentSessionRouteParamsSchema
  >;
  readonly send: ApiEndpoint<
    typeof sendGuiMessageInputSchema,
    typeof sendGuiMessageOutputSchema,
    typeof sendGuiMessageApiErrorSchema,
    typeof agentSessionRouteParamsSchema
  >;
  readonly interrupt: ApiEndpoint<
    undefined,
    typeof interruptGuiSessionOutputSchema,
    typeof interruptGuiSessionApiErrorSchema,
    typeof agentSessionRouteParamsSchema
  >;
  readonly compact: ApiEndpoint<
    typeof compactGuiSessionInputSchema,
    typeof compactGuiSessionOutputSchema,
    typeof compactGuiSessionApiErrorSchema,
    typeof agentSessionRouteParamsSchema
  >;
  readonly respond: ApiEndpoint<
    typeof interactionResponseSchema,
    typeof respondGuiInteractionOutputSchema,
    typeof respondGuiInteractionApiErrorSchema,
    typeof guiInteractionRouteParamsSchema
  >;
  readonly updateSettings: ApiEndpoint<
    typeof updateGuiSettingsInputSchema,
    typeof updateGuiSettingsOutputSchema,
    typeof updateGuiSettingsApiErrorSchema,
    typeof agentSessionRouteParamsSchema
  >;
  readonly messageSubagent: ApiEndpoint<
    typeof messageGuiSubagentInputSchema,
    typeof messageGuiSubagentOutputSchema,
    typeof messageGuiSubagentApiErrorSchema,
    typeof guiSpawnRouteParamsSchema
  >;
  readonly stopSpawn: ApiEndpoint<
    undefined,
    typeof stopGuiSpawnOutputSchema,
    typeof stopGuiSpawnApiErrorSchema,
    typeof guiSpawnRouteParamsSchema
  >;
  readonly stopSwarm: ApiEndpoint<
    undefined,
    typeof stopGuiSwarmOutputSchema,
    typeof stopGuiSwarmApiErrorSchema,
    typeof agentSessionRouteParamsSchema
  >;
  readonly workflowAgentTranscript: ApiEndpoint<
    undefined,
    typeof workflowAgentTranscriptOutputSchema,
    typeof workflowAgentTranscriptApiErrorSchema,
    typeof guiWorkflowAgentRouteParamsSchema
  >;
  readonly listResumableSessions: ApiEndpoint<
    undefined,
    typeof listResumableGuiSessionsOutputSchema,
    typeof listResumableGuiSessionsApiErrorSchema,
    typeof agentSessionRouteParamsSchema
  >;
  readonly resume: ApiEndpoint<
    typeof resumeGuiSessionInputSchema,
    typeof resumeGuiSessionOutputSchema,
    typeof resumeGuiSessionApiErrorSchema,
    typeof agentSessionRouteParamsSchema
  >;
  readonly previewRewind: ApiEndpoint<
    typeof previewGuiRewindInputSchema,
    typeof previewGuiRewindOutputSchema,
    typeof previewGuiRewindApiErrorSchema,
    typeof agentSessionRouteParamsSchema
  >;
  readonly rewind: ApiEndpoint<
    typeof rewindGuiSessionInputSchema,
    typeof rewindGuiSessionOutputSchema,
    typeof rewindGuiSessionApiErrorSchema,
    typeof agentSessionRouteParamsSchema
  >;
  readonly updateQueuedPrompt: ApiEndpoint<
    typeof updateQueuedPromptInputSchema,
    typeof updateQueuedPromptOutputSchema,
    typeof updateQueuedPromptApiErrorSchema,
    typeof guiQueuedPromptRouteParamsSchema
  >;
  readonly deleteQueuedPrompt: ApiEndpoint<
    undefined,
    typeof deleteQueuedPromptOutputSchema,
    typeof deleteQueuedPromptApiErrorSchema,
    typeof guiQueuedPromptRouteParamsSchema
  >;
  readonly sendNextQueuedPrompt: ApiEndpoint<
    undefined,
    typeof sendNextQueuedPromptOutputSchema,
    typeof deleteQueuedPromptApiErrorSchema,
    typeof agentSessionRouteParamsSchema
  >;
  readonly probeArtifacts: ApiEndpoint<
    typeof probeGuiArtifactsInputSchema,
    typeof probeGuiArtifactsOutputSchema,
    typeof probeGuiArtifactsApiErrorSchema,
    typeof agentSessionRouteParamsSchema
  >;
  readonly readArtifact: ApiEndpoint<
    typeof readGuiArtifactInputSchema,
    typeof readGuiArtifactOutputSchema,
    typeof readGuiArtifactApiErrorSchema,
    typeof agentSessionRouteParamsSchema
  >;
  readonly openArtifact: ApiEndpoint<
    typeof openGuiArtifactInputSchema,
    typeof openGuiArtifactOutputSchema,
    typeof openGuiArtifactApiErrorSchema,
    typeof agentSessionRouteParamsSchema
  >;
};

export const guiEventStreamEndpoints = {
  events: {
    id: 'gui.events',
    method: 'GET',
    path: '/agent-sessions/:agentSessionId/gui/events',
    params: agentSessionRouteParamsSchema,
    errors: guiEventsApiErrorSchema,
  },
} as const satisfies {
  readonly events: ApiEventStreamEndpoint<
    typeof guiEventsApiErrorSchema,
    typeof agentSessionRouteParamsSchema
  >;
};

export const guiBinaryUploadEndpoints = {
  uploadAttachment: {
    id: 'gui.upload-attachment',
    method: 'POST',
    path: '/agent-sessions/:agentSessionId/gui/attachments',
    params: agentSessionRouteParamsSchema,
    query: guiUploadAttachmentQuerySchema,
    allowedMediaTypes: guiAttachmentAllowedMediaTypes,
    maxBytes: guiAttachmentMaxBytes,
    output: attachmentRefSchema,
    errors: uploadGuiAttachmentApiErrorSchema,
  },
} as const satisfies {
  readonly uploadAttachment: ApiBinaryUploadEndpoint<
    typeof attachmentRefSchema,
    typeof uploadGuiAttachmentApiErrorSchema,
    typeof agentSessionRouteParamsSchema,
    typeof guiUploadAttachmentQuerySchema
  >;
};

export const guiContentEndpoints = {
  attachment: {
    id: 'gui.attachment',
    method: 'GET',
    path: '/agent-sessions/:agentSessionId/gui/attachments/:attachmentId',
    params: guiAttachmentRouteParamsSchema,
    errors: getGuiAttachmentApiErrorSchema,
  },
} as const satisfies {
  readonly attachment: ApiContentEndpoint<
    typeof getGuiAttachmentApiErrorSchema,
    typeof guiAttachmentRouteParamsSchema
  >;
};
