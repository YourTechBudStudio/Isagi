import { Effect } from 'effect';
import type { FastifyInstance } from 'fastify';

import { apiEndpoints, type AgentConversationUnavailableReason } from '@isagi/shared/contracts';

import { describeOperationalCause } from '../../platform/diagnostics/index.js';
import { registerApiEndpoint, type RouteRuntime } from '../../platform/http/index.js';
import { sessionLaunchRejection } from '../surfaces/api.js';
import { AgentSessionAttentionProjection } from './attention.js';
import { AgentSessionService } from './service.js';

export function registerAgentSessionsApi(
  fastify: FastifyInstance,
  runtime: RouteRuntime<AgentSessionAttentionProjection | AgentSessionService>,
) {
  registerApiEndpoint(fastify, runtime, apiEndpoints.agentSessions.list, (request) =>
    AgentSessionService.use((agents) => agents.list(request.query)).pipe(
      Effect.map((agentSessions) => ({ agentSessions })),
    ),
  );

  registerApiEndpoint(fastify, runtime, apiEndpoints.agentSessions.activity, (request) =>
    AgentSessionAttentionProjection.use((projection) => projection.workingAgentCount).pipe(
      Effect.map((workingAgentCount) => ({ workingAgentCount })),
      // The client gets a fixed message; the runtime log names the failed operation.
      Effect.catchTag('DatabaseError', (error) =>
        Effect.logError('Agent session activity read failed').pipe(
          Effect.annotateLogs({ cause: describeOperationalCause(error) }),
          Effect.andThen(
            request.reject({
              code: 'agent_session_activity_unavailable',
              status: 500,
              message: 'Agent session activity could not be read.',
            }),
          ),
        ),
      ),
    ),
  );

  registerApiEndpoint(fastify, runtime, apiEndpoints.agentSessions.getStatus, (request) =>
    AgentSessionService.use((agents) =>
      agents.getStatus({
        agentSessionId: request.params.agentSessionId,
        since: request.query.since,
      }),
    ).pipe(
      Effect.catchTags({
        AgentSessionError: (error) => {
          switch (error.code) {
            case 'session_not_found':
              return request.reject({
                code: 'agent_session_not_found',
                status: 404,
                message: error.message,
              });
            case 'active_process_missing':
            case 'active_process_not_running':
            case 'process_incarnation_stale':
            case 'harness_metadata_missing':
            case 'harness_metadata_invalid':
            case 'session_not_placed':
            case 'session_deleting':
            case 'not_in_terminal_mode':
            case 'interaction_changed':
              return Effect.die(error);
          }
        },
      }),
    ),
  );

  registerApiEndpoint(fastify, runtime, apiEndpoints.agentSessions.sendPrompt, (request) =>
    AgentSessionService.use((agents) =>
      agents.sendPrompt({
        agentSessionId: request.params.agentSessionId,
        prompt: request.body.prompt,
        modifiers: request.body.modifiers,
        readyTimeoutMs: request.body.readyTimeoutMs,
      }),
    ).pipe(
      Effect.catchTags({
        PromptInputError: (error) =>
          request.reject({
            code: 'invalid_prompt_input',
            status: 400,
            message: error.message,
            data: {
              reason: error.reason,
              ...(error.modifierIndex !== undefined ? { modifierIndex: error.modifierIndex } : {}),
              ...(error.modifierKind !== undefined ? { modifierKind: error.modifierKind } : {}),
              ...(error.modifierName !== undefined ? { modifierName: error.modifierName } : {}),
            },
          }),
        AgentSessionError: (error) => {
          switch (error.code) {
            case 'session_not_found':
              return request.reject({
                code: 'agent_session_not_found',
                status: 404,
                message: error.message,
              });
            case 'not_in_terminal_mode':
              return request.reject({
                code: 'not_in_terminal_mode',
                status: 409,
                message: error.message,
              });
            case 'interaction_changed':
              return request.reject({
                code: 'agent_interaction_changed',
                status: 409,
                message: error.message,
              });
            case 'active_process_missing':
            case 'active_process_not_running':
              return request.reject({
                code: 'agent_not_running',
                status: 409,
                message: error.message,
                data: { reason: error.code },
              });
            case 'process_incarnation_stale':
            case 'harness_metadata_missing':
            case 'harness_metadata_invalid':
            case 'session_not_placed':
            case 'session_deleting':
              return Effect.die(error);
          }
        },
        PromptAdmissionError: (error) => {
          switch (error.reason) {
            case 'readiness_timeout':
            case 'program_status_unreported':
            case 'capture_gap':
            case 'harness_unavailable':
              return request.reject({
                code: 'agent_not_ready',
                status: 409,
                message: error.message,
                data: { reason: error.reason },
              });
            case 'working':
            case 'blocked':
            case 'capture_advanced':
              return request.reject({
                code: 'agent_busy',
                status: 409,
                message: error.message,
                data: { reason: error.reason },
              });
          }
        },
        AgentInputWriteError: () =>
          request.reject({
            code: 'agent_input_write_failed',
            status: 500,
            message: 'Writing to the agent session terminal failed.',
          }),
      }),
    ),
  );

  registerApiEndpoint(fastify, runtime, apiEndpoints.agentSessions.getConversation, (request) =>
    AgentSessionService.use((agents) =>
      agents.readConversation({
        agentSessionId: request.params.agentSessionId,
        query: request.query,
      }),
    ).pipe(
      Effect.catchTags({
        AgentSessionError: (error) => {
          switch (error.code) {
            case 'session_not_found':
              return request.reject({
                code: 'agent_session_not_found',
                status: 404,
                message: error.message,
              });
            case 'active_process_missing':
            case 'active_process_not_running':
            case 'process_incarnation_stale':
            case 'harness_metadata_missing':
            case 'harness_metadata_invalid':
            case 'session_not_placed':
            case 'session_deleting':
            case 'not_in_terminal_mode':
            case 'interaction_changed':
              return Effect.die(error);
          }
        },
        ConversationUnavailable: (error) =>
          request.reject({
            code: 'conversation_unavailable',
            status: 409,
            message: conversationUnavailableMessage(error.reason),
            data: { reason: error.reason },
          }),
      }),
    ),
  );

  registerApiEndpoint(fastify, runtime, apiEndpoints.agentSessions.interrupt, (request) =>
    AgentSessionService.use((agents) => agents.interrupt(request.params.agentSessionId)).pipe(
      Effect.catchTags({
        AgentSessionError: (error) => {
          switch (error.code) {
            case 'session_not_found':
              return request.reject({
                code: 'agent_session_not_found',
                status: 404,
                message: error.message,
              });
            case 'not_in_terminal_mode':
              return request.reject({
                code: 'not_in_terminal_mode',
                status: 409,
                message: error.message,
              });
            case 'interaction_changed':
              return request.reject({
                code: 'agent_interaction_changed',
                status: 409,
                message: error.message,
              });
            case 'active_process_missing':
            case 'active_process_not_running':
              return request.reject({
                code: 'agent_not_running',
                status: 409,
                message: error.message,
                data: { reason: error.code },
              });
            case 'process_incarnation_stale':
            case 'harness_metadata_missing':
            case 'harness_metadata_invalid':
            case 'session_not_placed':
            case 'session_deleting':
              return Effect.die(error);
          }
        },
        PromptAdmissionError: (error) => {
          switch (error.reason) {
            case 'readiness_timeout':
            case 'program_status_unreported':
            case 'capture_gap':
            case 'harness_unavailable':
              return request.reject({
                code: 'agent_not_ready',
                status: 409,
                message: error.message,
                data: { reason: error.reason },
              });
            case 'working':
            case 'blocked':
            case 'capture_advanced':
              return Effect.die(error);
          }
        },
        AgentInputWriteError: () =>
          request.reject({
            code: 'agent_input_write_failed',
            status: 500,
            message: 'Writing to the agent session terminal failed.',
          }),
      }),
    ),
  );

  registerApiEndpoint(fastify, runtime, apiEndpoints.agentSessions.setInteractionMode, (request) =>
    AgentSessionService.use((agents) =>
      agents.setInteractionMode({
        agentSessionId: request.params.agentSessionId,
        mode: request.body.mode,
        from: request.body.from,
      }),
    ).pipe(
      Effect.catchTags({
        AgentSessionError: (error) => {
          switch (error.code) {
            // A session no pane holds is gone as far as the user is concerned.
            case 'session_not_found':
            case 'session_not_placed':
              return request.reject({
                code: 'agent_session_not_found',
                status: 404,
                message: error.message,
              });
            case 'session_deleting':
              return request.reject({
                code: 'agent_session_deleting',
                status: 409,
                message: error.message,
              });
            case 'interaction_changed':
              return request.reject({
                code: 'agent_interaction_changed',
                status: 409,
                message: error.message,
              });
            case 'harness_metadata_missing':
            case 'harness_metadata_invalid':
              return request.reject({
                code: 'agent_session_metadata_unusable',
                status: 409,
                message: error.message,
                data: { reason: error.code },
              });
            // Attach and send codes: a mode change never raises them. Switches launch directly,
            // never through the terminal-mode gate.
            case 'active_process_missing':
            case 'active_process_not_running':
            case 'process_incarnation_stale':
            case 'not_in_terminal_mode':
              return Effect.die(error);
          }
        },
        HarnessLaunchBlocked: (blocked) => request.reject(sessionLaunchRejection(blocked)),
        HarnessAdapterError: (error) => Effect.die(error),
        AgentTerminalStopFailed: (error) =>
          request.reject({
            code: 'agent_terminal_stop_failed',
            status: 500,
            message: `The agent's terminal could not be stopped, so Fluidcast was not started: ${error.diagnostic}.`,
          }),
        FluidcastUnavailable: (error) =>
          request.reject({
            code: 'fluidcast_unavailable',
            status: 409,
            message: `Fluidcast is unavailable: ${error.reason}.`,
            data: { reason: error.reason },
          }),
        FluidcastSessionUnreadable: (error) =>
          request.reject({
            code: 'fluidcast_session_unreadable',
            status: 422,
            message: `The agent's native session could not be attached: ${error.reason}.`,
            data: { reason: error.reason },
          }),
        FluidcastStartFailed: (error) =>
          request.reject({
            code: 'fluidcast_start_failed',
            status: 500,
            message: `The Fluidcast session could not be started: ${error.reason}.`,
            data: { reason: error.reason },
          }),
      }),
    ),
  );
}

function conversationUnavailableMessage(reason: AgentConversationUnavailableReason): string {
  switch (reason) {
    case 'harness_unavailable':
      return 'The agent session harness is unavailable in this runtime.';
    case 'observation_unavailable':
      return 'The agent session observation could not be refreshed.';
    case 'turn_not_ended':
      return 'The latest agent turn has not ended yet.';
    case 'reply_not_found':
      return 'No assistant reply was found for this agent session.';
    case 'native_source_unreadable':
      return 'The agent session native conversation source could not be read.';
  }
}
