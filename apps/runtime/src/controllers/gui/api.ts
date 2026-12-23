import type { ToolFault } from '@yourtechbudstudio/fluidcast-harness';
import { Clock, Effect, Schema, Stream } from 'effect';
import type { FastifyInstance } from 'fastify';

import {
  guiBinaryUploadEndpoints,
  guiContentEndpoints,
  guiEndpoints,
  guiEventStreamEndpoints,
  liveSdkObservationSchema,
} from '@isagi/shared/contracts';

import type { AgentSessionError, GuiResumeError } from '../../environment/agent-sessions/errors.js';
import {
  AgentSessionService,
  sessionLaunchRejection,
  type OpenGuiSessionError,
  type ResetGuiSessionError,
} from '../../environment/index.js';
import type {
  LiveSdkObservation,
  LiveSdkSession,
  ResolvedAttachment,
} from '../../harnesses/index.js';
import {
  registerApiEndpoint,
  registerBinaryUploadEndpoint,
  registerContentEndpoint,
  registerEventStreamEndpoint,
  type Rejection,
  type RouteRuntime,
} from '../../platform/http/index.js';
import { DataDirectory, type DatabaseError } from '../../platform/persistence/index.js';
import { probeGuiArtifacts, readGuiArtifact } from './artifacts.js';
import {
  openGuiAttachmentContent,
  resolveGuiAttachment,
  saveGuiAttachment,
} from './attachments.js';

type GuiRouteServices = AgentSessionService | DataDirectory;

const nowIso = Effect.map(Clock.currentTimeMillis, (millis) => new Date(millis).toISOString());

export function registerGuiRoutes(
  fastify: FastifyInstance,
  runtime: RouteRuntime<GuiRouteServices>,
) {
  registerApiEndpoint(fastify, runtime, guiEndpoints.open, (request) =>
    AgentSessionService.use((agents) =>
      agents.openGuiSession({
        agentSessionId: request.params.agentSessionId,
        relaunchFaulted: request.body.relaunchFaulted ?? false,
      }),
    ).pipe(catchOpenGuiErrors(request.reject)),
  );

  registerApiEndpoint(fastify, runtime, guiEndpoints.reset, (request) =>
    AgentSessionService.use((agents) =>
      agents.resetGuiSession({
        agentSessionId: request.params.agentSessionId,
        executionId: request.body.executionId,
      }),
    ).pipe(catchResetGuiErrors(request.reject)),
  );

  registerApiEndpoint(fastify, runtime, guiEndpoints.listResumableSessions, (request) =>
    AgentSessionService.use((agents) =>
      agents.listResumableGuiSessions({
        agentSessionId: request.params.agentSessionId,
      }),
    ).pipe(catchListResumableGuiErrors(request.reject)),
  );

  registerApiEndpoint(fastify, runtime, guiEndpoints.resume, (request) =>
    AgentSessionService.use((agents) =>
      agents.resumeGuiSession({
        agentSessionId: request.params.agentSessionId,
        token: request.body.token,
        from: request.body.from,
        executionId: request.body.executionId,
      }),
    ).pipe(catchResumeGuiErrors(request.reject)),
  );

  // Pure read SSE: never spawns a process or acquires ProcessTokens.
  registerEventStreamEndpoint(fastify, runtime, guiEventStreamEndpoints.events, (request) =>
    Effect.map(
      requireLiveGuiSession(request.params.agentSessionId, request.reject),
      guiObservationStream,
    ),
  );

  registerApiEndpoint(fastify, runtime, guiEndpoints.send, (request) =>
    Effect.gen(function* () {
      const hosted = yield* requireLiveGuiSession(request.params.agentSessionId, request.reject);
      const attachmentIds = request.body.attachmentIds ?? [];
      if (
        request.body.prompt.trim().length === 0 &&
        request.body.modifiers.length === 0 &&
        attachmentIds.length === 0
      ) {
        return yield* request.reject({
          code: 'invalid_prompt_input',
          status: 400,
          message: 'Prompt text, modifiers, or attachments must be provided.',
          data: { reason: 'empty_input' },
        });
      }
      if (request.body.delivery === 'steer') {
        const capabilities = yield* hosted.capabilities;
        if (!capabilities.supportsSteer) {
          return yield* request.reject({
            code: 'steer_unsupported',
            status: 409,
            message: `Harness ${hosted.harness} does not support steering.`,
          });
        }
      }
      const dataRoot = (yield* DataDirectory).paths.root;
      const attachments: ResolvedAttachment[] = [];
      for (const attachmentId of attachmentIds) {
        const resolved = yield* resolveGuiAttachment({
          dataRoot,
          agentSessionId: request.params.agentSessionId,
          attachmentId,
        }).pipe(
          Effect.catchTag('GuiAttachmentError', (error) =>
            request.reject({
              code: 'invalid_attachment',
              status: 400,
              message: error.message,
            }),
          ),
        );
        attachments.push(resolved);
      }
      return yield* hosted
        .send({
          id: request.body.id,
          prompt: request.body.prompt,
          modifiers: request.body.modifiers,
          attachments,
          delivery: request.body.delivery,
          skipActivePrompt: request.body.skipActivePrompt,
        })
        .pipe(
          Effect.catch((fault: ToolFault) =>
            request.reject({
              code: 'gui_action_failed',
              status: 500,
              message: `Sending message failed: ${fault.reason}.`,
            }),
          ),
        );
    }),
  );

  registerApiEndpoint(fastify, runtime, guiEndpoints.updateQueuedPrompt, (request) =>
    Effect.gen(function* () {
      const hosted = yield* requireLiveGuiSession(request.params.agentSessionId, request.reject);
      if (request.body.prompt.trim().length === 0) {
        return yield* request.reject({
          code: 'invalid_prompt_input',
          status: 400,
          message: 'Queued prompt text cannot be empty.',
          data: { reason: 'empty_input' },
        });
      }
      return yield* hosted.updateQueuedPrompt(request.params.promptId, request.body.prompt).pipe(
        Effect.catchTag('QueuedPromptNotFound', () =>
          request.reject({
            code: 'queued_prompt_not_found',
            status: 404,
            message: `Queued prompt ${request.params.promptId} is no longer queued.`,
          }),
        ),
        Effect.catchTag('ToolFault', (fault: ToolFault) =>
          request.reject({
            code: 'gui_action_failed',
            status: 500,
            message: `Updating queued message failed: ${fault.reason}.`,
          }),
        ),
      );
    }),
  );

  registerApiEndpoint(fastify, runtime, guiEndpoints.deleteQueuedPrompt, (request) =>
    Effect.gen(function* () {
      const hosted = yield* requireLiveGuiSession(request.params.agentSessionId, request.reject);
      return yield* hosted.deleteQueuedPrompt(request.params.promptId).pipe(
        Effect.catchTag('QueuedPromptNotFound', () =>
          request.reject({
            code: 'queued_prompt_not_found',
            status: 404,
            message: `Queued prompt ${request.params.promptId} is no longer queued.`,
          }),
        ),
        Effect.catchTag('ToolFault', (fault: ToolFault) =>
          request.reject({
            code: 'gui_action_failed',
            status: 500,
            message: `Deleting queued message failed: ${fault.reason}.`,
          }),
        ),
      );
    }),
  );

  registerApiEndpoint(fastify, runtime, guiEndpoints.sendNextQueuedPrompt, (request) =>
    Effect.gen(function* () {
      const hosted = yield* requireLiveGuiSession(request.params.agentSessionId, request.reject);
      return yield* hosted.sendNextQueuedPrompt.pipe(
        Effect.catchTag('QueuedPromptNotFound', () =>
          request.reject({
            code: 'queued_prompt_not_found',
            status: 404,
            message: 'No queued prompt is ready to send.',
          }),
        ),
        Effect.catchTag('ToolFault', (fault: ToolFault) =>
          request.reject({
            code: 'gui_action_failed',
            status: 500,
            message: `Sending queued message failed: ${fault.reason}.`,
          }),
        ),
      );
    }),
  );

  registerApiEndpoint(fastify, runtime, guiEndpoints.interrupt, (request) =>
    Effect.gen(function* () {
      const hosted = yield* requireLiveGuiSession(request.params.agentSessionId, request.reject);
      yield* hosted.interrupt.pipe(
        Effect.catch((fault: ToolFault) =>
          request.reject({
            code: 'gui_action_failed',
            status: 500,
            message: `Interrupting GUI session failed: ${fault.reason}.`,
          }),
        ),
      );
      return { interruptedAt: yield* nowIso };
    }),
  );

  registerApiEndpoint(fastify, runtime, guiEndpoints.compact, (request) =>
    Effect.gen(function* () {
      const hosted = yield* requireLiveGuiSession(request.params.agentSessionId, request.reject);
      return yield* hosted
        .compact({
          id: request.body.id,
          instructions: request.body.instructions,
        })
        .pipe(
          Effect.catchTag('CompactRefused', (error) =>
            request.reject({
              code: 'gui_compact_refused',
              status: 409,
              message: error.diagnostic,
              data: { reason: error.reason },
            }),
          ),
          Effect.catchTag('ToolFault', (fault: ToolFault) =>
            request.reject({
              code: 'gui_action_failed',
              status: 500,
              message: `Compacting GUI session failed: ${fault.reason}.`,
            }),
          ),
        );
    }),
  );

  registerApiEndpoint(fastify, runtime, guiEndpoints.previewRewind, (request) =>
    Effect.gen(function* () {
      const hosted = yield* requireLiveGuiSession(request.params.agentSessionId, request.reject);
      return yield* hosted.previewRewind(request.body.targetPromptId).pipe(
        Effect.catchTag('RewindRefused', (error) =>
          request.reject({
            code: 'gui_rewind_refused',
            status: 409,
            message: error.diagnostic,
            data: { reason: error.reason },
          }),
        ),
        Effect.catchTag('ToolFault', (fault) =>
          request.reject({
            code: 'gui_action_failed',
            status: 500,
            message: `Previewing rewind failed: ${fault.reason}.`,
          }),
        ),
      );
    }),
  );

  registerApiEndpoint(fastify, runtime, guiEndpoints.rewind, (request) =>
    Effect.gen(function* () {
      const hosted = yield* requireLiveGuiSession(request.params.agentSessionId, request.reject);
      if (request.body.executionId !== null && request.body.executionId !== hosted.executionId) {
        return yield* request.reject({
          code: 'agent_interaction_changed',
          status: 409,
          message: 'Agent session execution changed before rewind.',
        });
      }
      const result = yield* hosted
        .rewind({
          targetPromptId: request.body.targetPromptId,
          revertFiles: request.body.revertFiles,
        })
        .pipe(
          Effect.catchTag('RewindRefused', (error) =>
            request.reject({
              code: 'gui_rewind_refused',
              status: 409,
              message: error.diagnostic,
              data: { reason: error.reason },
            }),
          ),
          Effect.catchTag('ToolFault', (fault) =>
            request.reject({
              code: 'gui_action_failed',
              status: 500,
              message: `Rewinding GUI session failed: ${fault.reason}.`,
            }),
          ),
        );
      return {
        rewoundAt: yield* nowIso,
        filesReverted: result.filesReverted,
      };
    }),
  );

  registerApiEndpoint(fastify, runtime, guiEndpoints.respond, (request) =>
    Effect.gen(function* () {
      const hosted = yield* requireLiveGuiSession(request.params.agentSessionId, request.reject);
      const snapshot = yield* hosted.snapshot.pipe(
        Effect.catch((fault: ToolFault) =>
          request.reject({
            code: 'gui_action_failed',
            status: 500,
            message: `Reading GUI snapshot failed: ${fault.reason}.`,
          }),
        ),
      );
      if (snapshot.activeInteraction?.requestId !== request.params.requestId) {
        return yield* request.reject({
          code: 'interaction_not_found',
          status: 404,
          message: `Interaction ${request.params.requestId} is not active.`,
        });
      }
      if (snapshot.activeInteraction.kind !== request.body.kind) {
        return yield* request.reject({
          code: 'invalid_interaction_response',
          status: 400,
          message: `Expected a ${snapshot.activeInteraction.kind} response, got ${request.body.kind}.`,
        });
      }
      yield* hosted.respondToPrompt(request.params.requestId, request.body).pipe(
        Effect.catch((fault: ToolFault) => {
          if (
            fault.reason === 'InvalidInteractionResponse' ||
            fault.reason.startsWith('InvalidInteractionResponse:')
          ) {
            const detail = fault.reason.startsWith('InvalidInteractionResponse:')
              ? fault.reason.slice('InvalidInteractionResponse:'.length).trim()
              : '';
            return request.reject({
              code: 'invalid_interaction_response',
              status: 400,
              message: detail.length > 0 ? detail : 'Invalid interaction response.',
            });
          }
          if (fault.reason === 'InteractionNotFound') {
            return request.reject({
              code: 'interaction_not_found',
              status: 404,
              message: `Interaction ${request.params.requestId} is no longer active.`,
            });
          }
          return request.reject({
            code: 'gui_action_failed',
            status: 500,
            message: `Responding to interaction failed: ${fault.reason}.`,
          });
        }),
      );
      return { resolvedAt: yield* nowIso };
    }),
  );

  registerApiEndpoint(fastify, runtime, guiEndpoints.updateSettings, (request) =>
    Effect.gen(function* () {
      const { model, effort, options, plan } = request.body;
      const optionEntries = options !== undefined ? Object.entries(options) : [];
      if (
        model === undefined &&
        effort === undefined &&
        optionEntries.length === 0 &&
        plan === undefined
      ) {
        return yield* request.reject({
          code: 'invalid_gui_setting',
          status: 400,
          message: 'At least one setting field must be provided.',
        });
      }
      const hosted = yield* requireLiveGuiSession(request.params.agentSessionId, request.reject);
      const capabilities = yield* hosted.capabilities;
      for (const [key, id] of optionEntries) {
        const group = capabilities.optionGroups.find((candidate) => candidate.key === key);
        const entry = group?.options.find((candidate) => candidate.id === id);
        if (!group || !entry || !entry.available) {
          return yield* request.reject({
            code: 'option_unavailable',
            status: 409,
            message:
              entry?.disabledReason ??
              `Option ${key}=${id} is not available for ${hosted.harness}.`,
            data: { key },
          });
        }
      }
      if (plan !== undefined && !capabilities.plan.supported) {
        return yield* request.reject({
          code: 'plan_unsupported',
          status: 409,
          message: `Plan mode is not supported for ${hosted.harness}.`,
        });
      }
      const mapFault = (fault: ToolFault) =>
        request.reject({
          code: 'gui_action_failed',
          status: 500,
          message: `Updating GUI settings failed: ${fault.reason}.`,
        });
      if (model !== undefined) yield* hosted.setModel(model).pipe(Effect.catch(mapFault));
      if (effort !== undefined) yield* hosted.setEffort(effort).pipe(Effect.catch(mapFault));
      for (const [key, id] of optionEntries) {
        yield* hosted.setOption(key, id).pipe(Effect.catch(mapFault));
      }
      if (plan !== undefined) yield* hosted.setPlan(plan).pipe(Effect.catch(mapFault));
      const snapshot = yield* hosted.snapshot.pipe(Effect.catch(mapFault));
      return { settings: snapshot.settings };
    }),
  );

  registerApiEndpoint(fastify, runtime, guiEndpoints.messageSubagent, (request) =>
    Effect.gen(function* () {
      if (request.body.text.trim().length === 0) {
        return yield* request.reject({
          code: 'invalid_prompt_input',
          status: 400,
          message: 'Sub-agent message text must not be empty.',
          data: { reason: 'empty_input' },
        });
      }
      const hosted = yield* requireLiveGuiSession(request.params.agentSessionId, request.reject);
      const snapshot = yield* hosted.snapshot.pipe(
        Effect.catch((fault: ToolFault) =>
          request.reject({
            code: 'gui_action_failed',
            status: 500,
            message: `Reading GUI snapshot failed: ${fault.reason}.`,
          }),
        ),
      );
      const spawn = snapshot.spawns.find((candidate) => candidate.id === request.params.spawnId);
      if (!spawn) {
        return yield* request.reject({
          code: 'spawn_not_found',
          status: 404,
          message: `Spawn ${request.params.spawnId} was not found.`,
        });
      }
      if (!spawn.canReply) {
        return yield* request.reject({
          code: 'spawn_action_unsupported',
          status: 409,
          message: `Spawn ${request.params.spawnId} does not support replies.`,
        });
      }
      yield* hosted.messageSubagent(request.params.spawnId, request.body.text).pipe(
        Effect.catch((fault: ToolFault) =>
          request.reject({
            code: 'gui_action_failed',
            status: 500,
            message: `Messaging sub-agent failed: ${fault.reason}.`,
          }),
        ),
      );
      return { sentAt: yield* nowIso };
    }),
  );

  registerApiEndpoint(fastify, runtime, guiEndpoints.stopSpawn, (request) =>
    Effect.gen(function* () {
      const hosted = yield* requireLiveGuiSession(request.params.agentSessionId, request.reject);
      const snapshot = yield* hosted.snapshot.pipe(
        Effect.catch((fault: ToolFault) =>
          request.reject({
            code: 'gui_action_failed',
            status: 500,
            message: `Reading GUI snapshot failed: ${fault.reason}.`,
          }),
        ),
      );
      const spawn = snapshot.spawns.find((candidate) => candidate.id === request.params.spawnId);
      if (!spawn) {
        return yield* request.reject({
          code: 'spawn_not_found',
          status: 404,
          message: `Spawn ${request.params.spawnId} was not found.`,
        });
      }
      if (!spawn.canStop) {
        return yield* request.reject({
          code: 'spawn_action_unsupported',
          status: 409,
          message: `Spawn ${request.params.spawnId} cannot be stopped.`,
        });
      }
      yield* hosted.stopSpawn(request.params.spawnId).pipe(
        Effect.catch((fault: ToolFault) =>
          request.reject({
            code: 'gui_action_failed',
            status: 500,
            message: `Stopping spawn failed: ${fault.reason}.`,
          }),
        ),
      );
      return { stoppedAt: yield* nowIso };
    }),
  );

  registerApiEndpoint(fastify, runtime, guiEndpoints.stopSwarm, (request) =>
    Effect.gen(function* () {
      const hosted = yield* requireLiveGuiSession(request.params.agentSessionId, request.reject);
      yield* hosted.stopSwarm.pipe(
        Effect.catch((fault: ToolFault) =>
          fault.reason === 'StopSwarmUnsupported'
            ? request.reject({
                code: 'swarm_action_unsupported',
                status: 409,
                message: 'This harness does not support stopping a swarm.',
              })
            : request.reject({
                code: 'gui_action_failed',
                status: 500,
                message: `Stopping swarm failed: ${fault.reason}.`,
              }),
        ),
      );
      return { stoppedAt: yield* nowIso };
    }),
  );

  registerApiEndpoint(fastify, runtime, guiEndpoints.workflowAgentTranscript, (request) =>
    Effect.gen(function* () {
      const hosted = yield* requireLiveGuiSession(request.params.agentSessionId, request.reject);
      const snapshot = yield* hosted.snapshot.pipe(
        Effect.catch((fault: ToolFault) =>
          request.reject({
            code: 'gui_action_failed',
            status: 500,
            message: `Reading GUI snapshot failed: ${fault.reason}.`,
          }),
        ),
      );
      const spawn = snapshot.spawns.find((candidate) => candidate.id === request.params.spawnId);
      if (!spawn) {
        return yield* request.reject({
          code: 'spawn_not_found',
          status: 404,
          message: `Spawn ${request.params.spawnId} was not found.`,
        });
      }
      const entries = yield* hosted
        .readWorkflowAgentTranscript(request.params.spawnId, request.params.agentId)
        .pipe(
          Effect.catch((fault: ToolFault) =>
            request.reject({
              code: 'gui_action_failed',
              status: 500,
              message: `Reading workflow agent transcript failed: ${fault.reason}.`,
            }),
          ),
        );
      return { entries: [...entries] };
    }),
  );

  registerApiEndpoint(fastify, runtime, guiEndpoints.probeArtifacts, (request) =>
    Effect.gen(function* () {
      const session = yield* requireAgentSession(request.params.agentSessionId, request.reject);
      const artifacts = yield* probeGuiArtifacts({
        cwd: session.cwd,
        candidates: request.body.candidates,
      });
      return { artifacts: [...artifacts] };
    }),
  );

  registerApiEndpoint(fastify, runtime, guiEndpoints.readArtifact, (request) =>
    Effect.gen(function* () {
      yield* requireAgentSession(request.params.agentSessionId, request.reject);
      return yield* readGuiArtifact({
        key: request.body.key,
        source: request.body.source,
      }).pipe(
        Effect.catchTag('GuiArtifactError', ({ detail }) => {
          switch (detail.code) {
            case 'artifact_not_found':
              return request.reject({
                code: 'artifact_not_found',
                status: 404,
                message: detail.message,
              });
            case 'artifact_too_large':
              return request.reject({
                code: 'artifact_too_large',
                status: 413,
                message: detail.message,
                data: { maxBytes: detail.maxBytes },
              });
            case 'artifact_unreadable':
              return request.reject({
                code: 'artifact_unreadable',
                status: 422,
                message: detail.message,
                data: { reason: detail.reason },
              });
          }
        }),
      );
    }),
  );

  registerApiEndpoint(fastify, runtime, guiEndpoints.openArtifact, (request) =>
    Effect.gen(function* () {
      const hosted = yield* requireLiveGuiSession(request.params.agentSessionId, request.reject);
      const artifacts = yield* hosted.openArtifact(request.body.artifact).pipe(
        Effect.catch((fault: ToolFault) =>
          request.reject({
            code: 'gui_action_failed',
            status: 500,
            message: `Recording opened artifact failed: ${fault.reason}.`,
          }),
        ),
      );
      return { artifacts: [...artifacts] };
    }),
  );

  registerBinaryUploadEndpoint(
    fastify,
    runtime,
    guiBinaryUploadEndpoints.uploadAttachment,
    (request) =>
      Effect.gen(function* () {
        yield* requireAgentSession(request.params.agentSessionId, request.reject);
        const dataRoot = (yield* DataDirectory).paths.root;
        return yield* saveGuiAttachment({
          dataRoot,
          agentSessionId: request.params.agentSessionId,
          bytes: request.body,
          mediaType: request.mediaType,
          filename: request.query.filename,
        }).pipe(
          Effect.catchTag('GuiAttachmentError', (error) =>
            error.code === 'invalid_attachment'
              ? request.reject({
                  code: 'invalid_attachment',
                  status: 400,
                  message: error.message,
                })
              : request.reject({
                  code: 'attachment_write_failed',
                  status: 500,
                  message: error.message,
                }),
          ),
        );
      }),
  );

  registerContentEndpoint(fastify, runtime, guiContentEndpoints.attachment, (request) =>
    Effect.gen(function* () {
      const dataRoot = (yield* DataDirectory).paths.root;
      const content = yield* openGuiAttachmentContent({
        dataRoot,
        agentSessionId: request.params.agentSessionId,
        attachmentId: request.params.attachmentId,
      }).pipe(
        Effect.catchTag('GuiAttachmentError', (error) =>
          request.reject({
            code: 'attachment_not_found',
            status: 404,
            message: error.message,
          }),
        ),
      );
      return {
        ...content,
        cacheControl: 'private, max-age=3600, immutable',
        noSniff: true,
      };
    }),
  );
}

/**
 * Streams `LiveSdkObservation` frames encoded for SSE. If the session faults mid-stream and did
 * not already emit a terminal `SessionFaulted` frame, emits one before closing cleanly.
 */
function guiObservationStream(session: LiveSdkSession): Stream.Stream<unknown> {
  const encode = Schema.encodeUnknownEffect(liveSdkObservationSchema);
  let sawSessionFaulted = false;
  return session.observe.pipe(
    Stream.tap((frame: LiveSdkObservation) =>
      Effect.sync(() => {
        if (frame._tag === 'SessionFaulted') sawSessionFaulted = true;
      }),
    ),
    Stream.catch((fault: ToolFault) =>
      sawSessionFaulted
        ? Stream.empty
        : Stream.make({
            _tag: 'SessionFaulted' as const,
            code: fault.reason,
            diagnostic: fault.reason,
          } satisfies LiveSdkObservation),
    ),
    Stream.mapEffect((frame) => Effect.orDie(encode(frame))),
  );
}

function requireAgentSession<E>(
  agentSessionId: number,
  reject: (rejection: {
    readonly code: 'agent_session_not_found';
    readonly status: 404;
    readonly message: string;
  }) => Effect.Effect<never, E>,
) {
  return AgentSessionService.use((agents) => agents.get(agentSessionId)).pipe(
    Effect.catchTag('AgentSessionError', (error) =>
      error.code === 'session_not_found'
        ? reject({ code: 'agent_session_not_found', status: 404, message: error.message })
        : Effect.die(error),
    ),
    Effect.catchTag('DatabaseError', (error) => Effect.die(error)),
  );
}

function requireLiveGuiSession<E>(
  agentSessionId: number,
  reject: (
    rejection:
      | { readonly code: 'agent_session_not_found'; readonly status: 404; readonly message: string }
      | { readonly code: 'gui_mode_required'; readonly status: 409; readonly message: string }
      | { readonly code: 'gui_session_not_live'; readonly status: 409; readonly message: string }
      | {
          readonly code: 'gui_session_faulted';
          readonly status: 409;
          readonly message: string;
          readonly data?: { readonly code: string; readonly detail: string };
        },
  ) => Effect.Effect<never, E>,
): Effect.Effect<LiveSdkSession, E, AgentSessionService> {
  return AgentSessionService.use((agents) => agents.requireGuiSession(agentSessionId)).pipe(
    Effect.catchTag('AgentSessionError', (error) => {
      switch (error.code) {
        case 'session_not_found':
          return reject({ code: 'agent_session_not_found', status: 404, message: error.message });
        case 'gui_mode_required':
          return reject({ code: 'gui_mode_required', status: 409, message: error.message });
        case 'gui_session_not_live':
          return reject({ code: 'gui_session_not_live', status: 409, message: error.message });
        case 'gui_session_faulted':
          return reject({
            code: 'gui_session_faulted',
            status: 409,
            message: error.message,
            ...(error.fault !== undefined ? { data: error.fault } : {}),
          });
        default:
          return Effect.die(error);
      }
    }),
    Effect.catchTag('DatabaseError', (error) => Effect.die(error)),
  );
}

function sdkLaunchErrorHandlers<E>(
  reject: (
    rejection:
      | ReturnType<typeof sessionLaunchRejection>
      | { readonly code: 'gui_session_unreadable'; readonly status: 422; readonly message: string }
      | {
          readonly code: 'gui_session_start_failed';
          readonly status: 500;
          readonly message: string;
        },
  ) => Effect.Effect<never, E>,
) {
  return {
    HarnessLaunchBlocked: (blocked: Parameters<typeof sessionLaunchRejection>[0]) =>
      reject(sessionLaunchRejection(blocked)),
    WorkerSetupError: (error: { readonly reason: string }) =>
      reject({
        code: 'gui_session_unreadable',
        status: 422,
        message: `GUI session could not be attached: ${error.reason}.`,
      }),
    HarnessAdapterError: (error: { readonly message: string }) =>
      reject({
        code: 'gui_session_start_failed',
        status: 500,
        message: error.message,
      }),
  };
}

function catchOpenGuiErrors<E>(
  reject: (rejection: Rejection<typeof guiEndpoints.open>) => Effect.Effect<never, E>,
) {
  return <A, R>(effect: Effect.Effect<A, OpenGuiSessionError, R>) =>
    effect.pipe(
      Effect.catchTags({
        AgentSessionError: (error) => {
          switch (error.code) {
            case 'session_not_found':
            case 'session_not_placed':
              return reject({
                code: 'agent_session_not_found',
                status: 404,
                message: error.message,
              });
            case 'session_deleting':
              return reject({
                code: 'agent_session_deleting',
                status: 409,
                message: error.message,
              });
            case 'gui_mode_required':
              return reject({
                code: 'gui_mode_required',
                status: 409,
                message: error.message,
              });
            case 'gui_session_faulted':
              return reject({
                code: 'gui_session_faulted',
                status: 409,
                message: error.message,
                ...(error.fault !== undefined ? { data: error.fault } : {}),
              });
            case 'harness_metadata_missing':
            case 'harness_metadata_invalid':
              return reject({
                code: 'gui_session_unreadable',
                status: 422,
                message: error.message,
              });
            default:
              return Effect.die(error);
          }
        },
        ...sdkLaunchErrorHandlers(reject),
      }),
    );
}

function catchResetGuiErrors<E>(
  reject: (rejection: Rejection<typeof guiEndpoints.reset>) => Effect.Effect<never, E>,
) {
  return <A, R>(effect: Effect.Effect<A, ResetGuiSessionError, R>) =>
    effect.pipe(
      Effect.catchTags({
        AgentSessionError: (error) => {
          switch (error.code) {
            case 'session_not_found':
            case 'session_not_placed':
              return reject({
                code: 'agent_session_not_found',
                status: 404,
                message: error.message,
              });
            case 'session_deleting':
              return reject({
                code: 'agent_session_deleting',
                status: 409,
                message: error.message,
              });
            case 'gui_mode_required':
              return reject({
                code: 'gui_mode_required',
                status: 409,
                message: error.message,
              });
            case 'interaction_changed':
              return reject({
                code: 'agent_interaction_changed',
                status: 409,
                message: error.message,
              });
            case 'harness_metadata_missing':
            case 'harness_metadata_invalid':
              return reject({
                code: 'gui_session_unreadable',
                status: 422,
                message: error.message,
              });
            default:
              return Effect.die(error);
          }
        },
        AgentConversationResetError: (error) =>
          reject({
            code: 'gui_reset_failed',
            status: 500,
            message: error.message,
          }),
        ...sdkLaunchErrorHandlers(reject),
      }),
    );
}

function catchListResumableGuiErrors<E>(
  reject: (
    rejection: Rejection<typeof guiEndpoints.listResumableSessions>,
  ) => Effect.Effect<never, E>,
) {
  return <A, R>(effect: Effect.Effect<A, AgentSessionError | GuiResumeError | DatabaseError, R>) =>
    effect.pipe(
      Effect.catchTags({
        AgentSessionError: (error) => {
          switch (error.code) {
            case 'session_not_found':
            case 'session_not_placed':
              return reject({
                code: 'agent_session_not_found',
                status: 404,
                message: error.message,
              });
            case 'gui_mode_required':
              return reject({
                code: 'gui_mode_required',
                status: 409,
                message: error.message,
              });
            default:
              return Effect.die(error);
          }
        },
        GuiResumeError: (error) => {
          switch (error.code) {
            case 'gui_resume_unsupported':
              return reject({
                code: 'gui_resume_unsupported',
                status: 409,
                message: error.message,
              });
            case 'gui_resume_listing_unavailable':
              return reject({
                code: 'gui_resume_listing_unavailable',
                status: 503,
                message: error.message,
                data: { reason: error.reason ?? 'store_unreadable' },
              });
            default:
              return Effect.die(error);
          }
        },
      }),
    );
}

function catchResumeGuiErrors<E>(
  reject: (rejection: Rejection<typeof guiEndpoints.resume>) => Effect.Effect<never, E>,
) {
  return <A, R>(effect: Effect.Effect<A, OpenGuiSessionError | GuiResumeError, R>) =>
    effect.pipe(
      Effect.catchTags({
        AgentSessionError: (error) => {
          switch (error.code) {
            case 'session_not_found':
            case 'session_not_placed':
              return reject({
                code: 'agent_session_not_found',
                status: 404,
                message: error.message,
              });
            case 'session_deleting':
              return reject({
                code: 'agent_session_deleting',
                status: 409,
                message: error.message,
              });
            case 'gui_mode_required':
              return reject({
                code: 'gui_mode_required',
                status: 409,
                message: error.message,
              });
            case 'interaction_changed':
              return reject({
                code: 'agent_interaction_changed',
                status: 409,
                message: error.message,
              });
            default:
              return Effect.die(error);
          }
        },
        GuiResumeError: (error) => {
          switch (error.code) {
            case 'gui_session_busy':
              return reject({
                code: 'gui_session_busy',
                status: 409,
                message: error.message,
              });
            case 'gui_action_failed':
              return reject({
                code: 'gui_action_failed',
                status: 500,
                message: error.message,
              });
            case 'gui_resume_unsupported':
              return reject({
                code: 'gui_resume_unsupported',
                status: 409,
                message: error.message,
              });
            case 'gui_resume_listing_unavailable':
              return reject({
                code: 'gui_resume_listing_unavailable',
                status: 503,
                message: error.message,
                data: { reason: error.reason ?? 'store_unreadable' },
              });
            case 'gui_resume_session_not_found':
              return reject({
                code: 'gui_resume_session_not_found',
                status: 404,
                message: error.message,
              });
            case 'gui_resume_session_in_use':
              return reject({
                code: 'gui_resume_session_in_use',
                status: 409,
                message: error.message,
              });
          }
        },
        ...sdkLaunchErrorHandlers(reject),
      }),
    );
}
