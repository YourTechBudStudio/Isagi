/**
 * A Chat UI pane's composer draft: the text, the stacked `/skill` chips and the images attached so
 * far, keyed by `agentSessionId`. The pane owns it rather than the composer, so a pane screen that
 * unmounts the composer (starting, reconnecting, faulted, voice) never drops what was typed; it is
 * also stored in the browser so a reload keeps it.
 *
 * Images upload as soon as they are pasted. An upload in flight, or one refused before upload (too
 * large, not an image type), is kept for this page only: it has no runtime id to come back to. An
 * uploaded image is kept with its runtime reference. The client never checks that the runtime still
 * has it: if it is gone, the runtime refuses the send (`attachment_not_found`) and the message shows
 * that refusal with Keep as draft.
 */
import { Schema } from 'effect';
import { Atom } from 'effect/reactivity';
import type { AtomRegistry } from 'effect/reactivity';

import {
  attachmentRefSchema,
  guiAttachmentAllowedMediaTypes,
  guiAttachmentMaxBytes,
  type AttachmentRefWire,
} from '@isagi/shared/contracts';

import { keptStorageAtom, readKept, writeKept } from './persisted.js';

export type DraftAttachmentStatus =
  | 'uploading'
  | 'ready'
  | 'too-large'
  | 'invalid'
  /** The upload request failed. */
  | 'failed';

export interface DraftAttachment {
  /** The chip's identity in this page; the runtime id once uploaded. */
  readonly localId: string;
  readonly filename: string;
  readonly byteSize: number;
  readonly mimeType: string;
  readonly status: DraftAttachmentStatus;
  readonly ref: AttachmentRefWire | null;
  /** A page-local preview (`blob:`) while the image has no runtime URL yet. */
  readonly localPreviewUrl: string | null;
}

export interface ChatDraft {
  readonly text: string;
  readonly skills: readonly string[];
  readonly attachments: readonly DraftAttachment[];
}

export const emptyDraft: ChatDraft = { text: '', skills: [], attachments: [] };

const storedDraftSchema = Schema.Struct({
  text: Schema.String,
  skills: Schema.Array(Schema.String),
  attachments: Schema.Array(attachmentRefSchema),
});

const draftKey = (agentSessionId: number) => `isagi.chat.draft.${agentSessionId}`;

export function isDraftEmpty(draft: ChatDraft): boolean {
  return draft.text.trim() === '' && draft.skills.length === 0 && draft.attachments.length === 0;
}

/** What survives a reload: uploaded images only; anything without a runtime id stays in the page. */
export function storedDraft(draft: ChatDraft): typeof storedDraftSchema.Type {
  return {
    text: draft.text,
    skills: draft.skills,
    attachments: draft.attachments.flatMap((attachment) =>
      attachment.status === 'ready' && attachment.ref !== null ? [attachment.ref] : [],
    ),
  };
}

export function readyAttachment(ref: AttachmentRefWire): DraftAttachment {
  return {
    localId: ref.id,
    filename: ref.filename,
    byteSize: ref.byteSize,
    mimeType: ref.mimeType,
    status: 'ready',
    ref,
    localPreviewUrl: null,
  };
}

function restoredDraft(stored: typeof storedDraftSchema.Type): ChatDraft {
  return {
    text: stored.text,
    skills: stored.skills,
    attachments: stored.attachments.map(readyAttachment),
  };
}

/** One pane's draft. Every write is stored; the empty draft clears its storage entry. */
export const chatDraftAtom = Atom.family((agentSessionId: number) =>
  Atom.writable(
    (get): ChatDraft =>
      restoredDraft(
        readKept(get(keptStorageAtom), draftKey(agentSessionId), storedDraftSchema, {
          text: '',
          skills: [],
          attachments: [],
        }),
      ),
    (ctx, draft: ChatDraft) => {
      writeKept(
        ctx.get(keptStorageAtom),
        draftKey(agentSessionId),
        storedDraft(draft),
        isDraftEmpty(draft),
      );
      ctx.setSelf(draft);
    },
  ).pipe(Atom.keepAlive),
);

export function updateDraft(
  registry: AtomRegistry.AtomRegistry,
  agentSessionId: number,
  update: (draft: ChatDraft) => ChatDraft,
): void {
  const atom = chatDraftAtom(agentSessionId);
  const current = registry.get(atom);
  const next = update(current);
  if (next !== current) registry.set(atom, next);
}

/** Revokes any local image preview URLs and clears the pane's draft. */
export function clearDraft(registry: AtomRegistry.AtomRegistry, agentSessionId: number): void {
  const current = registry.get(chatDraftAtom(agentSessionId));
  for (const attachment of current.attachments) {
    if (attachment.localPreviewUrl !== null) URL.revokeObjectURL(attachment.localPreviewUrl);
  }
  updateDraft(registry, agentSessionId, () => ({ text: '', skills: [], attachments: [] }));
}

/** Replaces one attachment chip by its local id; a removed chip is left alone. */
export function patchAttachment(
  draft: ChatDraft,
  localId: string,
  patch: (attachment: DraftAttachment) => DraftAttachment,
): ChatDraft {
  let changed = false;
  const attachments = draft.attachments.map((attachment) => {
    if (attachment.localId !== localId) return attachment;
    changed = true;
    return patch(attachment);
  });
  return changed ? { ...draft, attachments } : draft;
}

/** The client-side check before upload: the runtime's own types and its 10 MiB cap. */
export function precheckAttachment(file: {
  readonly type: string;
  readonly size: number;
}): 'uploading' | 'too-large' | 'invalid' {
  if (!(guiAttachmentAllowedMediaTypes as readonly string[]).includes(file.type)) return 'invalid';
  if (file.size > guiAttachmentMaxBytes) return 'too-large';
  return 'uploading';
}

/** Why the draft cannot be sent yet, or `null` when it can. */
export function draftSendBlock(
  draft: ChatDraft,
): { readonly kind: 'uploading' } | { readonly kind: 'remove'; readonly filename: string } | null {
  const bad = draft.attachments.find(
    (attachment) => attachment.status !== 'ready' && attachment.status !== 'uploading',
  );
  if (bad !== undefined) return { kind: 'remove', filename: bad.filename };
  if (draft.attachments.some((attachment) => attachment.status === 'uploading')) {
    return { kind: 'uploading' };
  }
  return null;
}

/** Puts kept work back in front of the draft: its text first, its chips merged, its images first. */
export function prependToDraft(
  draft: ChatDraft,
  kept: {
    readonly text: string;
    readonly skills: readonly string[];
    readonly attachments: readonly AttachmentRefWire[];
  },
): ChatDraft {
  const known = new Set(draft.attachments.map((attachment) => attachment.localId));
  return {
    text: [kept.text, draft.text].filter((part) => part.length > 0).join('\n'),
    skills: [...new Set([...kept.skills, ...draft.skills])],
    attachments: [
      ...kept.attachments.filter((ref) => !known.has(ref.id)).map(readyAttachment),
      ...draft.attachments,
    ],
  };
}

export const formatBytes = (bytes: number): string =>
  bytes >= 1024 * 1024
    ? `${(bytes / 1024 / 1024).toFixed(1)} MB`
    : `${Math.max(1, Math.round(bytes / 1024))} KB`;
