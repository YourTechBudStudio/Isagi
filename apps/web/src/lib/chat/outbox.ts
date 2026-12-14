/**
 * A Chat UI pane's outbox: prompts handed over but not yet recorded by the runtime.
 *
 * Each send gets a client `id` and enters as `sending` (a dimmed `sending…` band) until the runtime
 * records the prompt in the session's history, where the band then lives. If the pane leaves `live`
 * first, the item turns `unsent`; when the pane is `live` again the outbox resends it with the same
 * `id` (the runtime deduplicates on it), with its delivery re-resolved at that moment: `send` when
 * the agent is idle, otherwise `queue`. A `skipActivePrompt` intent is dropped on resend, because
 * the interaction it skipped no longer exists. `Keep as draft` cancels the resend and puts the text
 * back in the composer. A send the runtime refused outright is `failed`, shown with its reason,
 * until the user keeps it as a draft.
 *
 * Stored in the browser like the draft, so a reload does not lose a message the runtime never got.
 */
import { Schema } from 'effect';
import { Atom } from 'effect/reactivity';
import type { AtomRegistry } from 'effect/reactivity';

import {
  attachmentRefSchema,
  guiModifierSchema,
  promptDeliveryModeSchema,
  type AttachmentRefWire,
  type GuiModifier,
  type PromptDeliveryModeWire,
  type SendGuiMessageInput,
} from '@isagi/shared/contracts';

import { keptStorageAtom, readKept, writeKept } from './persisted.js';

export const outboxStatusSchema = Schema.Literals(['sending', 'unsent', 'failed']);

const outboxItemSchema = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  modifiers: Schema.Array(guiModifierSchema),
  attachments: Schema.Array(attachmentRefSchema),
  /** What the user asked for when they sent it; a resend re-resolves it. */
  delivery: promptDeliveryModeSchema,
  skipActivePrompt: Schema.Boolean,
  status: outboxStatusSchema,
  /** How many times it has been posted; a resend is any post after the first. */
  attempts: Schema.Number,
  error: Schema.NullOr(Schema.String),
  createdAt: Schema.Number,
});

export type OutboxItem = typeof outboxItemSchema.Type;
export type OutboxStatus = OutboxItem['status'];

const outboxKey = (agentSessionId: number) => `isagi.chat.outbox.${agentSessionId}`;

export const chatOutboxAtom = Atom.family((agentSessionId: number) =>
  Atom.writable(
    (get): readonly OutboxItem[] =>
      // A page that reloads mid-send cannot know whether that send landed: it goes again, deduplicated.
      readKept(
        get(keptStorageAtom),
        outboxKey(agentSessionId),
        Schema.Array(outboxItemSchema),
        [],
      ).map((item) => (item.status === 'sending' ? { ...item, status: 'unsent' as const } : item)),
    (ctx, items: readonly OutboxItem[]) => {
      writeKept(ctx.get(keptStorageAtom), outboxKey(agentSessionId), items, items.length === 0);
      ctx.setSelf(items);
    },
  ).pipe(Atom.keepAlive),
);

export function updateOutbox(
  registry: AtomRegistry.AtomRegistry,
  agentSessionId: number,
  update: (items: readonly OutboxItem[]) => readonly OutboxItem[],
): void {
  const atom = chatOutboxAtom(agentSessionId);
  const current = registry.get(atom);
  const next = update(current);
  if (next !== current) registry.set(atom, next);
}

/** A fresh client id for one send. */
export function newPromptId(): string {
  const random =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  return `gui-${random}`;
}

export function enqueue(
  items: readonly OutboxItem[],
  input: {
    readonly id: string;
    readonly text: string;
    readonly modifiers: readonly GuiModifier[];
    readonly attachments: readonly AttachmentRefWire[];
    readonly delivery: PromptDeliveryModeWire;
    readonly skipActivePrompt: boolean;
    readonly createdAt: number;
  },
): readonly OutboxItem[] {
  return [...items, { ...input, status: 'sending', attempts: 0, error: null }];
}

/** The pane left `live`: what was in flight becomes unsent and goes again on return. */
export function markUnsent(items: readonly OutboxItem[]): readonly OutboxItem[] {
  return items.some((item) => item.status === 'sending')
    ? items.map((item) => (item.status === 'sending' ? { ...item, status: 'unsent' } : item))
    : items;
}

/** Drops every item the runtime has recorded in history. */
export function reconcile(
  items: readonly OutboxItem[],
  recordedIds: ReadonlySet<string>,
): readonly OutboxItem[] {
  return items.some((item) => recordedIds.has(item.id))
    ? items.filter((item) => !recordedIds.has(item.id))
    : items;
}

export function markFailed(
  items: readonly OutboxItem[],
  id: string,
  error: string,
): readonly OutboxItem[] {
  return items.map((item) => (item.id === id ? { ...item, status: 'failed', error } : item));
}

export function markAttempt(items: readonly OutboxItem[], id: string): readonly OutboxItem[] {
  return items.map((item) =>
    item.id === id
      ? { ...item, status: 'sending', attempts: item.attempts + 1, error: null }
      : item,
  );
}

/** Cancels one item's send and returns it, for the composer to take back. */
export function keepAsDraft(
  items: readonly OutboxItem[],
  id: string,
): { readonly items: readonly OutboxItem[]; readonly kept: OutboxItem | null } {
  const kept = items.find((item) => item.id === id) ?? null;
  return { items: kept === null ? items : items.filter((item) => item.id !== id), kept };
}

/** The items to post now: never-posted `sending` items, and `unsent` ones once the pane is live. */
export function dueForSend(items: readonly OutboxItem[], live: boolean): readonly OutboxItem[] {
  if (!live) return [];
  return items.filter(
    (item) => item.status === 'unsent' || (item.status === 'sending' && item.attempts === 0),
  );
}

/**
 * The request for one item. A first send keeps what the user chose; a resend re-resolves delivery
 * against the agent now (`send` when idle, otherwise `queue`) and drops `skipActivePrompt`.
 */
export function sendRequest(item: OutboxItem, busy: boolean): SendGuiMessageInput {
  const resend = item.status === 'unsent' || item.attempts > 0;
  const delivery: PromptDeliveryModeWire = resend ? (busy ? 'queue' : 'send') : item.delivery;
  return {
    id: item.id,
    prompt: item.text,
    modifiers: item.modifiers,
    ...(item.attachments.length > 0
      ? { attachmentIds: item.attachments.map((ref) => ref.id) }
      : {}),
    delivery,
    ...(!resend && item.skipActivePrompt ? { skipActivePrompt: true } : {}),
  };
}

/** Errors that mean "not now" rather than "no": the item stays and goes again once live. */
const transientCodes: ReadonlySet<string> = new Set([
  'gui_session_not_live',
  'gui_session_faulted',
  'gui_mode_required',
  'agent_in_voice_mode',
]);

export function isTransientSendFailure(code: string | null): boolean {
  return code === null || transientCodes.has(code);
}
