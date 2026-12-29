import { useAtomValue } from '@effect/atom-react';
import type { Effect } from 'effect';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import type {
  AgentSessionInteractionOrigin,
  GuiCompactRefusalReason,
  InteractionResponseWire,
  LiveSdkEntryWire,
  ResumableGuiSessionWire,
  UpdateGuiSettingsInput,
} from '@isagi/shared/contracts';

import {
  chatDraftAtom,
  clearDraft,
  patchAttachment,
  precheckAttachment,
  prependToDraft,
  readyAttachment,
  updateDraft,
  type ChatDraft,
  type DraftAttachment,
} from '../../lib/chat/draft-store.js';
import type { GuiLifecycle, GuiProjection } from '../../lib/chat/lifecycle.js';
import {
  chatOutboxAtom,
  keepAsDraft,
  newPromptId,
  updateOutbox,
  type OutboxItem,
} from '../../lib/chat/outbox.js';
import type { ChatState } from '../../lib/chat/reducer.js';
import type { ChatSnapshot } from '../../lib/chat/snapshots.js';
import {
  apiErrorCode,
  compactGui,
  compactRefusalReason,
  deleteGuiQueuedPrompt,
  interruptGui,
  listResumableGuiSessions,
  messageGuiSubagent,
  readWorkflowAgentTranscript,
  respondGui,
  sendNextGuiQueuedPrompt,
  skillModifiers,
  stopGuiSpawn,
  stopGuiSwarm,
  updateGuiQueuedPrompt,
  updateGuiSettings,
  uploadGuiAttachment,
} from '../../lib/chat/transport.js';
import { useRegistry } from '../../lib/state/registry.js';
import { runApp, type AppRequirements } from '../../lib/state/runtime.js';
import { formatRuntimeError } from '../../lib/workspace/runtime-data.js';
import type { ComposerSend } from './GlowingDeck.js';
import { makeGuiSessionHost, type ResumeActionResult } from './session-driver.js';

export interface GuiSession {
  readonly lifecycle: GuiLifecycle;
  readonly chat: ChatState;
  readonly draft: ChatDraft;
  readonly outbox: readonly OutboxItem[];
  /** The last settings refusal, shown until the next pick. */
  readonly controlError: string | null;
  readonly updateDraft: (update: (draft: ChatDraft) => ChatDraft) => void;
  readonly send: (send: ComposerSend) => void;
  readonly keepAsDraft: (id: string) => void;
  readonly addFiles: (files: readonly File[]) => void;
  readonly removeAttachment: (localId: string) => void;
  /** "Keep in chat": copies numbers into this client's transcript, until a reload. */
  readonly keepSnapshot: (snapshot: ChatSnapshot) => void;
  readonly reset: () => void;
  readonly interrupt: () => void;
  readonly compact: (instructions?: string | null) => Promise<
    | { readonly ok: true; readonly queued: boolean }
    | {
        readonly ok: false;
        readonly reason: GuiCompactRefusalReason | null;
        readonly diagnostic: string;
      }
  >;
  readonly updateSettings: (input: UpdateGuiSettingsInput) => Promise<boolean>;
  readonly reconnect: () => void;
  readonly retryNow: () => void;
  /**
   * Answers the active approval, question or plan. Resolves once the runtime accepted the answer;
   * the shelf closes on `InteractionResolved`. Rejects with the formatted refusal.
   */
  readonly respond: (requestId: string, response: InteractionResponseWire) => Promise<void>;
  readonly updateQueuedPrompt: (promptId: string, prompt: string) => Promise<void>;
  readonly deleteQueuedPrompt: (promptId: string) => Promise<void>;
  readonly sendNextQueuedPrompt: () => Promise<void>;
  readonly messageSpawn: (spawnId: string, text: string) => Promise<void>;
  readonly stopSpawn: (spawnId: string) => Promise<void>;
  readonly stopSwarm: () => Promise<void>;
  readonly readAgentTranscript: (
    spawnId: string,
    agentId: string,
  ) => Promise<readonly LiveSdkEntryWire[]>;
  readonly listResumableSessions: () => Promise<
    ResumeActionResult<readonly ResumableGuiSessionWire[]>
  >;
  readonly resumeSession: (
    token: string,
    from: AgentSessionInteractionOrigin,
  ) => Promise<ResumeActionResult>;
}

/**
 * One Chat UI pane's connection to its hosted SDK session: a React subscription over
 * `makeGuiSessionDriver` (lifecycle effects, the event stream, the outbox), plus the composer's
 * draft and attachment actions.
 */
export function useGuiSession(agentSessionId: number, projection: GuiProjection): GuiSession {
  const registry = useRegistry();
  const [controlError, setControlError] = useState<string | null>(null);
  const draft = useAtomValue(chatDraftAtom(agentSessionId));
  const outbox = useAtomValue(chatOutboxAtom(agentSessionId));

  // A stable host; each effect setup mounts a fresh driver under it, so StrictMode's
  // setup → cleanup → setup leaves a live connection rather than a disposed one.
  const driver = useMemo(
    () => makeGuiSessionHost({ registry, agentSessionId }),
    [registry, agentSessionId],
  );
  const view = useSyncExternalStore(driver.subscribe, driver.getView, driver.getView);

  // Mount: start from what the runtime reports now.
  const projectionRef = useRef(projection);
  projectionRef.current = projection;
  useEffect(() => driver.mount(projectionRef.current), [driver]);

  // A projection change (faulted, relaunched elsewhere) is an event for the machine.
  const { executionState, executionId } = projection;
  const faultCode = projection.fault?.code ?? null;
  const faultDetail = projection.fault?.detail ?? null;
  const firstProjection = useRef(true);
  useEffect(() => {
    if (firstProjection.current) {
      firstProjection.current = false;
      return;
    }
    driver.projection({
      executionState,
      executionId,
      fault: faultCode === null ? null : { code: faultCode, detail: faultDetail ?? '' },
    });
  }, [driver, executionState, executionId, faultCode, faultDetail]);

  const editDraft = useCallback(
    (update: (draft: ChatDraft) => ChatDraft) => updateDraft(registry, agentSessionId, update),
    [registry, agentSessionId],
  );

  const send = useCallback(
    (input: ComposerSend) => {
      const current = registry.get(chatDraftAtom(agentSessionId));
      const attachments = current.attachments.flatMap((attachment) =>
        attachment.ref === null ? [] : [attachment.ref],
      );
      const accepted = driver.enqueue({
        id: newPromptId(),
        text: input.text,
        modifiers: skillModifiers(input.skills),
        attachments,
        delivery: input.delivery,
        skipActivePrompt: input.skipActivePrompt,
        createdAt: Date.now(),
      });
      if (!accepted) return;
      clearDraft(registry, agentSessionId);
    },
    [registry, agentSessionId, driver],
  );

  const keep = useCallback(
    (id: string) => {
      let kept: OutboxItem | null = null;
      updateOutbox(registry, agentSessionId, (items) => {
        const result = keepAsDraft(items, id);
        kept = result.kept;
        return result.items;
      });
      const item = kept as OutboxItem | null;
      if (item === null) return;
      updateDraft(registry, agentSessionId, (current) =>
        prependToDraft(current, {
          text: item.text,
          skills: item.modifiers.map((modifier) => `/${modifier.name}`),
          attachments: item.attachments,
        }),
      );
    },
    [registry, agentSessionId],
  );

  const addFiles = useCallback(
    (files: readonly File[]) => {
      for (const file of files) {
        const status = precheckAttachment(file);
        const localId = `local-${newPromptId()}`;
        const attachment: DraftAttachment = {
          localId,
          filename: file.name || 'pasted-image.png',
          byteSize: file.size,
          mimeType: file.type,
          status,
          ref: null,
          localPreviewUrl: URL.createObjectURL(file),
        };
        updateDraft(registry, agentSessionId, (current) => ({
          ...current,
          attachments: [...current.attachments, attachment],
        }));
        if (status !== 'uploading') continue;
        runApp(registry, uploadGuiAttachment(agentSessionId, file, attachment.filename)).then(
          (ref) =>
            updateDraft(registry, agentSessionId, (current) =>
              patchAttachment(current, localId, (chip) => ({
                ...readyAttachment(ref),
                localId: chip.localId,
                localPreviewUrl: chip.localPreviewUrl,
              })),
            ),
          (error: unknown) => {
            const code = apiErrorCode(error);
            updateDraft(registry, agentSessionId, (current) =>
              patchAttachment(current, localId, (chip) => ({
                ...chip,
                status:
                  code === 'attachment_too_large'
                    ? 'too-large'
                    : code === 'invalid_attachment'
                      ? 'invalid'
                      : 'failed',
              })),
            );
          },
        );
      }
    },
    [registry, agentSessionId],
  );

  const removeAttachment = useCallback(
    (localId: string) =>
      updateDraft(registry, agentSessionId, (current) => {
        const removed = current.attachments.find((attachment) => attachment.localId === localId);
        if (removed?.localPreviewUrl) URL.revokeObjectURL(removed.localPreviewUrl);
        return {
          ...current,
          attachments: current.attachments.filter((attachment) => attachment.localId !== localId),
        };
      }),
    [registry, agentSessionId],
  );

  const interruptingRef = useRef(false);
  const interrupt = useCallback(() => {
    if (interruptingRef.current) return;
    interruptingRef.current = true;
    setControlError(null);
    runApp(registry, interruptGui(agentSessionId))
      .catch((error: unknown) => setControlError(formatRuntimeError(error)))
      .finally(() => {
        interruptingRef.current = false;
      });
  }, [registry, agentSessionId]);

  const settings = useCallback(
    (input: UpdateGuiSettingsInput): Promise<boolean> => {
      setControlError(null);
      // The pills move on `SettingsChanged`; a refusal arrives as an error here or a `Notice`.
      return runApp(registry, updateGuiSettings(agentSessionId, input)).then(
        () => true,
        (error: unknown) => {
          setControlError(formatRuntimeError(error));
          return false;
        },
      );
    },
    [registry, agentSessionId],
  );

  const actions = useMemo(() => {
    // Every action rejects with the formatted refusal, so a component shows it as it is.
    const call = <A, E>(effect: Effect.Effect<A, E, AppRequirements>): Promise<A> =>
      runApp(registry, effect).catch((error: unknown) => {
        throw new Error(formatRuntimeError(error));
      });
    return {
      respond: (requestId: string, response: InteractionResponseWire) =>
        call(respondGui(agentSessionId, requestId, response)).then(() => undefined),
      updateQueuedPrompt: (promptId: string, prompt: string) =>
        call(updateGuiQueuedPrompt(agentSessionId, promptId, prompt)).then(() => undefined),
      deleteQueuedPrompt: (promptId: string) =>
        call(deleteGuiQueuedPrompt(agentSessionId, promptId)).then(() => undefined),
      sendNextQueuedPrompt: () =>
        call(sendNextGuiQueuedPrompt(agentSessionId)).then(() => undefined),
      messageSpawn: (spawnId: string, text: string) =>
        call(messageGuiSubagent(agentSessionId, spawnId, text)).then(() => undefined),
      stopSpawn: (spawnId: string) =>
        call(stopGuiSpawn(agentSessionId, spawnId)).then(() => undefined),
      stopSwarm: () => call(stopGuiSwarm(agentSessionId)).then(() => undefined),
      readAgentTranscript: (spawnId: string, agentId: string) =>
        call(readWorkflowAgentTranscript(agentSessionId, spawnId, agentId)).then(
          (output) => output.entries,
        ),
      listResumableSessions: (): Promise<ResumeActionResult<readonly ResumableGuiSessionWire[]>> =>
        runApp(registry, listResumableGuiSessions(agentSessionId)).then(
          (output) => ({ ok: true as const, data: output.sessions }),
          (error: unknown) => ({
            ok: false as const,
            code: apiErrorCode(error),
            diagnostic: formatRuntimeError(error),
          }),
        ),
      resumeSession: (
        token: string,
        from: AgentSessionInteractionOrigin,
      ): Promise<ResumeActionResult> => driver.resume(token, from),
    };
  }, [registry, agentSessionId, driver]);

  const compact = useCallback(
    (instructions?: string | null) => {
      const trimmed = instructions?.trim();
      return runApp(
        registry,
        compactGui(agentSessionId, {
          id: newPromptId(),
          ...(trimmed && trimmed.length > 0 ? { instructions: trimmed } : {}),
        }),
      ).then(
        (output) => ({ ok: true as const, queued: output.queued }),
        (error: unknown) => ({
          ok: false as const,
          reason: compactRefusalReason(error),
          diagnostic: formatRuntimeError(error),
        }),
      );
    },
    [registry, agentSessionId],
  );

  const reset = useCallback(() => {
    setControlError(null);
    driver.reset();
  }, [driver]);

  return {
    lifecycle: view.lifecycle,
    chat: view.chat,
    draft,
    outbox,
    controlError: controlError ?? view.resetError,
    updateDraft: editDraft,
    send,
    keepAsDraft: keep,
    addFiles,
    removeAttachment,
    keepSnapshot: driver.keepSnapshot,
    reset,
    interrupt,
    compact,
    updateSettings: settings,
    reconnect: driver.reconnect,
    retryNow: driver.retryNow,
    ...actions,
  };
}
