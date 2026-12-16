/**
 * Manual dismissal state for a GUI pane's docked task checklist, keyed by `agentSessionId`.
 * Stored in browser storage so a dismissed stale checklist stays hidden across pane switches and
 * reloads, while any newer checklist update from the agent produces a new version key and
 * reappears automatically.
 */
import { Schema } from 'effect';
import { Atom } from 'effect/reactivity';

import { keptStorageAtom, readKept, writeKept } from './persisted.js';

const dismissKey = (agentSessionId: number) => `isagi.chat.dismissedChecklist.${agentSessionId}`;

const storedDismissedSchema = Schema.NullOr(Schema.String);

export const dismissedChecklistKeyAtom = Atom.family((agentSessionId: number) =>
  Atom.writable(
    (get): string | null =>
      readKept(get(keptStorageAtom), dismissKey(agentSessionId), storedDismissedSchema, null),
    (ctx, key: string | null) => {
      writeKept(ctx.get(keptStorageAtom), dismissKey(agentSessionId), key, key === null);
      ctx.setSelf(key);
    },
  ).pipe(Atom.keepAlive),
);
