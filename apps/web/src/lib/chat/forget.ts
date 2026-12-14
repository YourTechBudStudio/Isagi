/**
 * Drops one agent session's kept work (draft and outbox) once the runtime has deleted the session:
 * nothing could ever send it, and it would otherwise sit in `localStorage` for good. Writing the
 * empty values removes the stored keys.
 */
import type { AtomRegistry } from 'effect/reactivity';

import { chatDraftAtom, emptyDraft } from './draft-store.js';
import { chatOutboxAtom } from './outbox.js';

export function forgetChatSession(
  registry: AtomRegistry.AtomRegistry,
  agentSessionId: number,
): void {
  registry.set(chatDraftAtom(agentSessionId), emptyDraft);
  registry.set(chatOutboxAtom(agentSessionId), []);
}
