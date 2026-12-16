/**
 * Drops one agent session's kept UI state (draft, outbox, and checklist dismissal) once the
 * runtime has deleted the session: nothing could ever use it again, and it would otherwise sit in
 * `localStorage` for good. Writing the empty values removes the stored keys.
 */
import type { AtomRegistry } from 'effect/reactivity';

import { dismissedChecklistKeyAtom } from './checklist-dismiss.js';
import { chatDraftAtom, emptyDraft } from './draft-store.js';
import { chatOutboxAtom } from './outbox.js';

export function forgetChatSession(
  registry: AtomRegistry.AtomRegistry,
  agentSessionId: number,
): void {
  registry.set(chatDraftAtom(agentSessionId), emptyDraft);
  registry.set(chatOutboxAtom(agentSessionId), []);
  registry.set(dismissedChecklistKeyAtom(agentSessionId), null);
}
