import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';

import type {
  AttachmentRefWire,
  GuiRewindRefusalReason,
  PreviewGuiRewindOutput,
  RewindFilesPreviewWire,
} from '@isagi/shared/contracts';
import { RuntimeApiError } from '@isagi/shared/runtime-client';

import { chatRewindCopy } from '../../copy/index.js';
import { replacementBlock } from '../../lib/chat/activity.js';
import type { ChatDraft, DraftAttachment } from '../../lib/chat/draft-store.js';
import type { ChatSession } from '../../lib/chat/reducer.js';
import type { TranscriptItem } from '../../lib/chat/transcript.js';
import { previewGuiRewind, rewindGui } from '../../lib/chat/transport.js';
import { isEditableEventTarget } from '../../lib/shortcuts/editable.js';
import { useShortcut } from '../../lib/shortcuts/index.js';
import { useAppRun, useRegistry } from '../../lib/state/registry.js';
import { showToast } from '../../lib/toast/index.js';
import { paneFocusAllowed } from '../../lib/workspace/activation.js';
import { formatRuntimeError } from '../../lib/workspace/runtime-data.js';
import { composerIn } from './shelf-model.js';

type UserTranscriptItem = Extract<TranscriptItem, { readonly kind: 'user' }>;

/** Eligible rewind targets: top-level turn-opening user messages (not mid-turn steers/queues). */
export function isRewindEligibleUserItem(item: TranscriptItem): item is UserTranscriptItem {
  return (
    item.kind === 'user' &&
    item.promptId !== null &&
    item.delivery !== 'steer' &&
    item.delivery !== 'queue'
  );
}

const INTERACTIVE_SELECTOR =
  'button, a[href], [role="button"], [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="option"], [role="radio"], [role="treeitem"], [role="combobox"], [role="link"], [role="checkbox"], [role="switch"], [role="tab"], summary, select, input, textarea';

/** True while the composer's local slash-command menu is open (`aria-expanded="true"`). */
export function isComposerSlashMenuOpen(composer: HTMLElement | null): boolean {
  return (
    composer !== null &&
    typeof composer.getAttribute === 'function' &&
    composer.getAttribute('aria-expanded') === 'true'
  );
}

/**
 * Arrow stepping and Enter confirmation run only from the pane's own composer (when its slash menu
 * is closed) or a non-interactive surface (pane/body). Focused buttons (Cancel, Rewind with code,
 * Copy), links, menus, open slash menus, and other inputs always keep those keys for themselves.
 */
export function isRewindConfirmTargetAllowed(
  target: EventTarget | null,
  composer: HTMLElement | null,
): boolean {
  if (isComposerSlashMenuOpen(composer)) return false;
  if (target !== null && target === composer) return true;
  if (isEditableEventTarget(target)) return false;
  if (
    target !== null &&
    typeof (target as Partial<Element>).closest === 'function' &&
    (target as Element).closest(INTERACTIVE_SELECTOR) !== null
  ) {
    return false;
  }
  return true;
}

export function mapRewindError(error: unknown): string {
  if (error instanceof RuntimeApiError && error.apiError.code === 'gui_rewind_refused') {
    const data = (error.apiError as { readonly data?: { readonly reason?: string } }).data;
    const reason = data?.reason as GuiRewindRefusalReason | undefined;
    if (reason && reason in chatRewindCopy.refused) {
      return chatRewindCopy.refused[reason];
    }
  }
  return formatRuntimeError(error);
}

export function appendPromptToDraft(current: ChatDraft, item: UserTranscriptItem): ChatDraft {
  const existingText = current.text.trim();
  const nextText =
    existingText.length > 0 && item.text.length > 0
      ? `${current.text}\n\n${item.text}`
      : existingText.length > 0
        ? current.text
        : item.text;
  const skillSet = new Set(current.skills);
  const nextSkills = [...current.skills];
  for (const skill of item.skills) {
    if (!skillSet.has(skill)) {
      skillSet.add(skill);
      nextSkills.push(skill);
    }
  }
  const existingIds = new Set(current.attachments.map((a) => a.ref?.id ?? a.localId));
  const restoredAttachments: DraftAttachment[] = item.attachments
    .filter((att: AttachmentRefWire) => !existingIds.has(att.id))
    .map((att) => ({
      localId: att.id,
      filename: att.filename,
      byteSize: att.byteSize,
      mimeType: att.mimeType,
      status: 'ready',
      ref: att,
      localPreviewUrl: null,
    }));
  return {
    text: nextText,
    skills: nextSkills,
    attachments: [...current.attachments, ...restoredAttachments],
  };
}

export interface GuiRewindController {
  readonly supported: boolean;
  readonly supportsFiles: boolean;
  readonly active: boolean;
  readonly targetPromptId: string | null;
  readonly targetIndex: number;
  readonly totalTargets: number;
  readonly discardedTurns: number;
  readonly previewLoading: boolean;
  readonly filesStatus: PreviewGuiRewindOutput['filesStatus'] | null;
  readonly filesPreview: RewindFilesPreviewWire | null;
  readonly pending: 'conversation' | 'files' | null;
  readonly error: string | null;
  readonly openAt: (promptId: string) => void;
  readonly cancel: () => void;
  readonly confirm: (revertFiles: boolean) => void;
}

const DOUBLE_ESC_WINDOW_MS = 420;

export function useGuiRewind({
  agentSessionId,
  executionId,
  chatSession,
  transcript,
  focused,
  paneRef,
  blockedByOverlay,
  onRestoreDraft,
  onFocusComposer,
  onSwarmBlocked,
}: {
  readonly agentSessionId: number;
  readonly executionId: string | null;
  readonly chatSession: ChatSession | null;
  readonly transcript: readonly TranscriptItem[];
  readonly focused: boolean;
  readonly paneRef: RefObject<HTMLElement | null>;
  readonly blockedByOverlay: boolean;
  readonly onRestoreDraft: (updater: (current: ChatDraft) => ChatDraft) => void;
  readonly onFocusComposer: () => void;
  /** The rewind gesture was refused only because the swarm still works, in a chat that looks idle. */
  readonly onSwarmBlocked: () => void;
}): GuiRewindController {
  const run = useAppRun();
  const registry = useRegistry();
  const rewindCap = chatSession?.capabilities.rewind;
  const supported = rewindCap?.conversation === true;
  const supportsFiles = rewindCap?.files === true;
  const block = chatSession === null ? null : replacementBlock(chatSession);
  const busy = block !== null;

  const eligible = useMemo(() => transcript.filter(isRewindEligibleUserItem), [transcript]);

  const [targetPromptId, setTargetPromptId] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [filesStatus, setFilesStatus] = useState<PreviewGuiRewindOutput['filesStatus'] | null>(
    null,
  );
  const [filesPreview, setFilesPreview] = useState<RewindFilesPreviewWire | null>(null);
  const [pending, setPending] = useState<'conversation' | 'files' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const lastEscAtRef = useRef(0);
  const sessionKey = `${agentSessionId}:${executionId ?? ''}`;
  const sessionKeyRef = useRef(sessionKey);
  sessionKeyRef.current = sessionKey;

  // Close rewind mode when session changes, becomes busy, or becomes unsupported.
  useEffect(() => {
    setTargetPromptId(null);
    setFilesStatus(null);
    setFilesPreview(null);
    setPreviewLoading(false);
    setPending(null);
    setError(null);
  }, [agentSessionId, executionId]);

  useEffect(() => {
    if (!supported || busy) {
      setTargetPromptId(null);
      setFilesStatus(null);
      setFilesPreview(null);
      setPreviewLoading(false);
      setError(null);
    }
  }, [supported, busy]);

  const targetIndex = useMemo(
    () =>
      targetPromptId === null ? -1 : eligible.findIndex((item) => item.promptId === targetPromptId),
    [eligible, targetPromptId],
  );
  const active = targetIndex !== -1;

  // Validate target & fetch dry-run file preview whenever selection changes.
  useEffect(() => {
    if (!active || targetPromptId === null) {
      setPreviewLoading(false);
      setFilesStatus(null);
      setFilesPreview(null);
      return;
    }
    let cancelled = false;
    setPreviewLoading(true);
    setFilesStatus(null);
    setFilesPreview(null);
    setError(null);
    void run(previewGuiRewind(agentSessionId, { targetPromptId }))
      .then((res) => {
        if (cancelled) return;
        setFilesStatus(res.filesStatus);
        setFilesPreview(res.files);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setFilesStatus(supportsFiles ? 'unknown' : 'unsupported');
        setFilesPreview(null);
        setError(mapRewindError(err));
      })
      .finally(() => {
        if (!cancelled) setPreviewLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [active, agentSessionId, run, supportsFiles, targetPromptId]);

  const openAt = useCallback(
    (promptId: string) => {
      if (!supported || busy || pending !== null) return;
      setTargetPromptId(promptId);
      setError(null);
      onFocusComposer();
    },
    [supported, busy, pending, onFocusComposer],
  );

  const cancel = useCallback(() => {
    if (pending !== null) return;
    setTargetPromptId(null);
    setFilesStatus(null);
    setFilesPreview(null);
    setPreviewLoading(false);
    setError(null);
    onFocusComposer();
  }, [pending, onFocusComposer]);

  const confirm = useCallback(
    (revertFiles: boolean) => {
      if (!active || targetPromptId === null || pending !== null) return;
      const targetItem = eligible[targetIndex];
      if (!targetItem) return;
      const startedKey = sessionKeyRef.current;
      setPending(revertFiles ? 'files' : 'conversation');
      setError(null);
      void run(
        rewindGui(agentSessionId, {
          targetPromptId,
          revertFiles,
          executionId,
        }),
      )
        .then(() => {
          if (sessionKeyRef.current !== startedKey) return;
          setTargetPromptId(null);
          setFilesStatus(null);
          setFilesPreview(null);
          setPreviewLoading(false);
          onRestoreDraft((current) => appendPromptToDraft(current, targetItem));
          onFocusComposer();
        })
        .catch((err: unknown) => {
          if (sessionKeyRef.current !== startedKey) return;
          setError(mapRewindError(err));
        })
        .finally(() => {
          if (sessionKeyRef.current === startedKey) setPending(null);
        });
    },
    [
      active,
      agentSessionId,
      eligible,
      executionId,
      onFocusComposer,
      onRestoreDraft,
      pending,
      run,
      targetIndex,
      targetPromptId,
    ],
  );

  const targetAllowed = (event: KeyboardEvent) =>
    paneFocusAllowed(registry) &&
    (!isEditableEventTarget(event.target) || event.target === composerIn(paneRef.current));

  const stepOrConfirmActive = (event: KeyboardEvent) =>
    focused &&
    active &&
    !blockedByOverlay &&
    pending === null &&
    paneFocusAllowed(registry) &&
    isRewindConfirmTargetAllowed(event.target, composerIn(paneRef.current));

  const stepPrev = () => {
    const prev = eligible[Math.max(0, targetIndex - 1)];
    if (prev?.promptId) setTargetPromptId(prev.promptId);
  };
  const stepNext = () => {
    const next = eligible[Math.min(eligible.length - 1, targetIndex + 1)];
    if (next?.promptId) setTargetPromptId(next.promptId);
  };

  // All shortcuts route through `lib/shortcuts/keymap.ts` (ADR 0003).
  useShortcut('rewind-active-chat', {
    enabled: (event) => {
      if (!focused || !targetAllowed(event)) return false;
      if (active) return true;
      if (chatSession === null || block === 'busy' || blockedByOverlay) return false;
      if (supported && eligible.length === 0) return false;
      const now = Date.now();
      if (now - lastEscAtRef.current <= DOUBLE_ESC_WINDOW_MS) {
        lastEscAtRef.current = 0;
        return true;
      }
      lastEscAtRef.current = now;
      return false;
    },
    run: () => {
      if (active) {
        cancel();
        return;
      }
      if (!supported) {
        showToast(registry, {
          id: 'gui-rewind-unsupported',
          kind: 'info',
          title: chatRewindCopy.refused.unsupported,
          lifetime: { autoDismiss: true, durationMs: 3500 },
        });
        return;
      }
      if (block === 'swarm') {
        onSwarmBlocked();
        return;
      }
      const lastEligible = eligible[eligible.length - 1];
      if (lastEligible?.promptId) openAt(lastEligible.promptId);
    },
  });

  useShortcut('rewind-step-prev', { enabled: stepOrConfirmActive, run: stepPrev });
  useShortcut('rewind-step-prev-left', { enabled: stepOrConfirmActive, run: stepPrev });
  useShortcut('rewind-step-next', { enabled: stepOrConfirmActive, run: stepNext });
  useShortcut('rewind-step-next-right', { enabled: stepOrConfirmActive, run: stepNext });
  useShortcut('rewind-confirm', { enabled: stepOrConfirmActive, run: () => confirm(false) });

  return {
    supported,
    supportsFiles,
    active,
    targetPromptId: active ? targetPromptId : null,
    targetIndex: active ? targetIndex + 1 : 0,
    totalTargets: eligible.length,
    discardedTurns: active ? eligible.length - targetIndex : 0,
    previewLoading,
    filesStatus,
    filesPreview,
    pending,
    error,
    openAt,
    cancel,
    confirm,
  };
}
