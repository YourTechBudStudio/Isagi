/**
 * Reading a turn's conversation from OpenCode's store (program design §4.9): user and assistant messages of the root
 * session in `seq` order, cut at a staged revert and clipped to the turn's reply window. Children never appear (the
 * queries filter by session); reasoning, tool and other parts are not read.
 */
import { Effect } from 'effect';

import { describeOperationalCause } from '../../platform/diagnostics/index.js';
import { conversationUnavailable, type ConversationUnavailable } from '../contract.js';
import { inReplyWindow, type ReplyWindow } from '../observation/reply-window.js';
import type { ConversationMessage } from '../types.js';
import { readOpenCodeSessionRows, revertMessageId, type OpenCodeSessionRows } from './store.js';

/** Pure assembly of the rows `readOpenCodeSessionRows` returns. */
export function assembleOpenCodeConversation(
  rows: OpenCodeSessionRows,
  window: ReplyWindow | null,
): readonly ConversationMessage[] {
  // A committed revert has already deleted its rows and reset `revert`; a staged one still holds them.
  const cut = revertMessageId(rows.revert) === null ? null : rows.revertSeq;
  const textByMessage = new Map<string, string>();
  for (const part of rows.textParts) {
    const text = stringField(part.data, 'text');
    if (text === null) continue;
    textByMessage.set(part.messageId, (textByMessage.get(part.messageId) ?? '') + text);
  }
  return rows.messages.flatMap((message): ConversationMessage[] => {
    if (cut !== null && message.seq >= cut) return [];
    if (window !== null && !inReplyWindow(window, new Date(message.timeCreated).toISOString())) {
      return [];
    }
    const text =
      message.type === 'user' ? stringField(message.data, 'text') : textByMessage.get(message.id);
    if (!text) return [];
    return [{ role: message.type, parts: [{ type: 'text', text }] }];
  });
}

export const readOpenCodeConversation = Effect.fn('harnesses.readOpenCodeConversation')(
  function* (input: {
    readonly agentSessionId: number;
    readonly dbPath: string;
    readonly sessionId: string;
    readonly window: ReplyWindow | null;
  }) {
    const rows = yield* readOpenCodeSessionRows(input.dbPath, input.sessionId).pipe(
      Effect.catchTag('OpenCodeStoreUnreadable', (error) =>
        Effect.logWarning('OpenCode store could not be read').pipe(
          Effect.annotateLogs({
            agentSessionId: input.agentSessionId,
            path: error.path,
            cause: describeOperationalCause(error.cause),
          }),
          Effect.andThen(
            Effect.fail<ConversationUnavailable>(
              conversationUnavailable('native_source_unreadable'),
            ),
          ),
        ),
      ),
    );
    if (rows === null) return yield* Effect.fail(conversationUnavailable('reply_not_found'));
    return assembleOpenCodeConversation(rows, input.window);
  },
);

function stringField(json: string, field: string): string | null {
  try {
    const value = JSON.parse(json) as unknown;
    if (typeof value !== 'object' || value === null) return null;
    const found = (value as Record<string, unknown>)[field];
    return typeof found === 'string' ? found : null;
  } catch {
    return null;
  }
}
