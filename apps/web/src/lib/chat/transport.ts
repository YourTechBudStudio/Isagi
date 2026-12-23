/**
 * The Chat UI's runtime calls: open the hosted SDK session, read its observation stream, and the
 * actions (send, interrupt, settings, attachments). Every call goes through `RuntimeApi`, so it
 * shares the page's auth handling and runtime URL resolution.
 *
 * Writes are uninterruptible: a second click or an unmount never cuts a request that reached the
 * runtime. The stream is a pure read and is interrupted freely.
 */
import { Effect, Schema, Stream } from 'effect';

import {
  guiCompactRefusalReasonSchema,
  liveSdkObservationSchema,
  type ArtifactDescriptorWire,
  type GuiCompactRefusalReason,
  type GuiModifier,
  type InteractionResponseWire,
  type LiveSdkObservationWire,
  type PreviewGuiRewindInput,
  type ResumeGuiSessionInput,
  type RewindGuiSessionInput,
  type SendGuiMessageInput,
  type UpdateGuiSettingsInput,
} from '@isagi/shared/contracts';
import {
  RuntimeApiError,
  RuntimeDecodeError,
  RuntimeTransportError,
} from '@isagi/shared/runtime-client';

import { RuntimeApi } from '../runtime/client.js';
import type { StreamEnd } from './lifecycle.js';

const decodeObservation = Schema.decodeUnknownEffect(liveSdkObservationSchema);
const decodeCompactRefusalReason = Schema.decodeUnknownExit(guiCompactRefusalReasonSchema);

/** The code a failed runtime call carries, or `null` for a transport or client failure. */
export function apiErrorCode(error: unknown): string | null {
  return error instanceof RuntimeApiError ? error.apiError.code : null;
}

/** Extracts the refusal reason when `POST .../gui/compact` returns `gui_compact_refused`. */
export function compactRefusalReason(error: unknown): GuiCompactRefusalReason | null {
  if (!(error instanceof RuntimeApiError) || error.apiError.code !== 'gui_compact_refused') {
    return null;
  }
  const data = (error.apiError as { readonly data?: { readonly reason?: unknown } }).data;
  const decoded = decodeCompactRefusalReason(data?.reason);
  return decoded._tag === 'Success' ? decoded.value : null;
}

/**
 * Why a stream or an open ended, in lifecycle terms. Only a transport failure is retried on its
 * own; every runtime answer is a fact about the session.
 */
export function classifyStreamEnd(error: unknown): StreamEnd {
  if (error instanceof RuntimeApiError) {
    const { apiError } = error;
    switch (apiError.code) {
      case 'gui_session_not_live':
        return { kind: 'not_live' };
      case 'gui_session_faulted': {
        const data = (apiError as { readonly data?: { code?: string; detail?: string } }).data;
        return {
          kind: 'faulted',
          code: data?.code ?? apiError.code,
          diagnostic: data?.detail ?? '',
        };
      }
      case 'gui_mode_required':
      case 'agent_in_voice_mode':
        return { kind: 'mode_changed' };
      default:
        return { kind: 'faulted', code: apiError.code, diagnostic: apiError.message };
    }
  }
  if (error instanceof RuntimeDecodeError) {
    return { kind: 'faulted', code: 'gui_stream_malformed', diagnostic: error.endpointId };
  }
  if (error instanceof Schema.SchemaError) {
    return { kind: 'faulted', code: 'gui_stream_malformed', diagnostic: error.message };
  }
  // A transport error, a missing runtime URL, or the stream closing: the agent may well be fine.
  return { kind: 'transport' };
}

/** Starts (or joins) the hosted session. */
export const openGui = (agentSessionId: number, relaunchFaulted: boolean) =>
  RuntimeApi.use((api) =>
    Effect.uninterruptible(api.openGuiSession(agentSessionId, { relaunchFaulted })),
  );

/** Lists idle, non-active native sessions started in this worktree's CWD. */
export const listResumableGuiSessions = (agentSessionId: number) =>
  RuntimeApi.use((api) => api.listResumableGuiSessions(agentSessionId));

/** Clears the current pane incarnation and resumes an existing native session by opaque token. */
export const resumeGui = (agentSessionId: number, input: ResumeGuiSessionInput) =>
  RuntimeApi.use((api) => Effect.uninterruptible(api.resumeGuiSession(agentSessionId, input)));

/** Clears the conversation and starts a fresh hosted execution for the same session. */
export const resetGui = (agentSessionId: number, executionId: string | null) =>
  RuntimeApi.use((api) =>
    Effect.uninterruptible(api.resetGuiSession(agentSessionId, { executionId })),
  );

/**
 * The session's observations, decoded: one `Snapshot`, then live events. It fails with the
 * runtime's or the transport's error; a stream that simply ends is a transport end too.
 */
export const guiObservations = (
  agentSessionId: number,
): Stream.Stream<LiveSdkObservationWire, unknown, RuntimeApi> =>
  Stream.unwrap(
    RuntimeApi.use((api) =>
      Effect.succeed(
        api.guiEvents(agentSessionId).pipe(Stream.mapEffect((frame) => decodeObservation(frame))),
      ),
    ),
  );

export const sendGuiPrompt = (agentSessionId: number, input: SendGuiMessageInput) =>
  RuntimeApi.use((api) => Effect.uninterruptible(api.sendGuiMessage(agentSessionId, input)));

export const updateGuiQueuedPrompt = (agentSessionId: number, promptId: string, prompt: string) =>
  RuntimeApi.use((api) =>
    Effect.uninterruptible(api.updateQueuedPrompt(agentSessionId, promptId, { prompt })),
  );

export const deleteGuiQueuedPrompt = (agentSessionId: number, promptId: string) =>
  RuntimeApi.use((api) => Effect.uninterruptible(api.deleteQueuedPrompt(agentSessionId, promptId)));

export const sendNextGuiQueuedPrompt = (agentSessionId: number) =>
  RuntimeApi.use((api) => Effect.uninterruptible(api.sendNextQueuedPrompt(agentSessionId)));

export const interruptGui = (agentSessionId: number) =>
  RuntimeApi.use((api) => Effect.uninterruptible(api.interruptGuiSession(agentSessionId)));

export const compactGui = (
  agentSessionId: number,
  input: { readonly id?: string; readonly instructions?: string } = {},
) => RuntimeApi.use((api) => Effect.uninterruptible(api.compactGuiSession(agentSessionId, input)));

export const previewGuiRewind = (agentSessionId: number, input: PreviewGuiRewindInput) =>
  RuntimeApi.use((api) => api.previewGuiRewind(agentSessionId, input));

export const rewindGui = (agentSessionId: number, input: RewindGuiSessionInput) =>
  RuntimeApi.use((api) => Effect.uninterruptible(api.rewindGuiSession(agentSessionId, input)));

export const respondGui = (
  agentSessionId: number,
  requestId: string,
  response: InteractionResponseWire,
) =>
  RuntimeApi.use((api) =>
    Effect.uninterruptible(api.respondGuiInteraction(agentSessionId, requestId, response)),
  );

export const updateGuiSettings = (agentSessionId: number, input: UpdateGuiSettingsInput) =>
  RuntimeApi.use((api) => Effect.uninterruptible(api.updateGuiSettings(agentSessionId, input)));

export const messageGuiSubagent = (agentSessionId: number, spawnId: string, text: string) =>
  RuntimeApi.use((api) =>
    Effect.uninterruptible(api.messageGuiSubagent(agentSessionId, spawnId, text)),
  );

export const stopGuiSpawn = (agentSessionId: number, spawnId: string) =>
  RuntimeApi.use((api) => Effect.uninterruptible(api.stopGuiSpawn(agentSessionId, spawnId)));

/** Stops the session's swarm: every agent, and the chat's own turn if one runs. */
export const stopGuiSwarm = (agentSessionId: number) =>
  RuntimeApi.use((api) => Effect.uninterruptible(api.stopGuiSwarm(agentSessionId)));

/**
 * A pure read, so unlike the writes it is not made uninterruptible. The drill-down does not cancel
 * it on close; it ignores a late answer, which costs one small read.
 */
export const readWorkflowAgentTranscript = (
  agentSessionId: number,
  spawnId: string,
  agentId: string,
) => RuntimeApi.use((api) => api.workflowAgentTranscript(agentSessionId, spawnId, agentId));

/** Verifies a batch of candidate paths and URLs. A pure read, so it is interrupted freely. */
export const probeGuiArtifacts = (agentSessionId: number, candidates: readonly string[]) =>
  RuntimeApi.use((api) => api.probeGuiArtifacts(agentSessionId, { candidates }));

/** Reads an artifact's current content. A pure read; a late answer for a closed panel is ignored. */
export const readGuiArtifact = (agentSessionId: number, artifact: ArtifactDescriptorWire) =>
  RuntimeApi.use((api) =>
    api.readGuiArtifact(agentSessionId, { key: artifact.key, source: artifact.source }),
  );

/**
 * Records an opened artifact in the native session's Overview list. The list itself arrives on the
 * observation stream (`OpenedArtifactsChanged`), so callers ignore the response body.
 */
export const openGuiArtifact = (agentSessionId: number, artifact: ArtifactDescriptorWire) =>
  RuntimeApi.use((api) =>
    Effect.uninterruptible(api.openGuiArtifact(agentSessionId, { artifact })),
  );

/** Uploads one image's bytes; the runtime checks type and size again. */
export const uploadGuiAttachment = (agentSessionId: number, file: Blob, filename: string) =>
  Effect.gen(function* () {
    const bytes = yield* Effect.tryPromise({
      try: () => file.arrayBuffer(),
      catch: (cause) => new RuntimeTransportError({ endpointId: 'gui.upload-attachment', cause }),
    });
    const api = yield* RuntimeApi;
    return yield* Effect.uninterruptible(
      api.uploadGuiAttachment(agentSessionId, {
        bytes: new Uint8Array(bytes),
        contentType: file.type,
        filename,
      }),
    );
  });

/** The URL an uploaded attachment's preview loads from. */
export const guiAttachmentUrl = (agentSessionId: number, attachmentId: string) =>
  RuntimeApi.use((api) => api.guiAttachmentUrl(agentSessionId, attachmentId));

/** Skill chips as the prompt's modifiers (`/brainstorming` → `{ name: 'brainstorming' }`). */
export function skillModifiers(skills: readonly string[]): readonly GuiModifier[] {
  return skills.map((skill) => ({ name: skill.replace(/^\//, '') }));
}
