/**
 * Durable sidecar for an in-place Claude `resumeSessionAt` rewind point.
 *
 * Because `resumeSessionAt` only shapes the in-memory chain the next Claude process loads and does
 * not rewrite the JSONL tail until a new message is appended, we record `{ sessionId, resumeSessionAt }`
 * in the runtime session folder on rewind and clear it as soon as the next prompt is sent (or when
 * rewinding turn 1 resets to a fresh session). On restart/reattach before any new prompt, `attachWith`
 * and `startQuery` honour this persisted point so rewound turns never resurrect.
 */
import type { SessionMessage } from '@anthropic-ai/claude-agent-sdk';

import { isMetaUserMessage } from './transcript.js';

export {
  clearClaudeRewindPoint,
  readClaudeRewindPoint,
  readClaudeRewindPointResult,
  resolveClaudeRewindPoint,
  writeClaudeRewindPoint,
  type PersistedClaudeRewindPoint,
  type RewindPointReadResult,
  type RewindPointResolveResult,
} from '../rewind-point.js';

function userMessageText(message: SessionMessage): string | null {
  if (message.type !== 'user') return null;
  const raw = message.message as Record<string, unknown> | undefined;
  if (!raw || typeof raw !== 'object') return null;
  const content = raw['content'];
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const block of content) {
    if (
      typeof block === 'object' &&
      block !== null &&
      (block as Record<string, unknown>)['type'] === 'text' &&
      typeof (block as Record<string, unknown>)['text'] === 'string'
    ) {
      parts.push((block as Record<string, unknown>)['text'] as string);
    }
  }
  return parts.length > 0 ? parts.join('\n\n') : null;
}

/** True when `message` is an eligible top-level non-meta user prompt (not tool-result-only or meta). */
export function isEligibleClaudePrompt(message: SessionMessage): boolean {
  if (message.parent_tool_use_id !== null && message.parent_tool_use_id !== undefined) {
    return false;
  }
  const text = userMessageText(message);
  if (text === null || text === '') return false;
  return !isMetaUserMessage(message, text);
}

/**
 * Finds the active chain slice (honouring any pending `activeResumeSessionAt`), locates the
 * eligible user prompt matching `targetPromptId`, and walks backward skipping meta messages to find
 * the `resumeSessionAt` UUID for the kept prefix (or `undefined` when rewinding turn 1).
 */
export function resolveClaudeRewindCut(
  allMessages: ReadonlyArray<SessionMessage>,
  targetPromptId: string,
  activeResumeSessionAt: string | undefined,
):
  | {
      readonly ok: true;
      readonly keptMessages: ReadonlyArray<SessionMessage>;
      readonly resumeSessionAt: string | undefined;
    }
  | { readonly ok: false } {
  let active = allMessages;
  if (activeResumeSessionAt !== undefined) {
    const cutIdx = allMessages.findIndex((m) => m.uuid === activeResumeSessionAt);
    if (cutIdx !== -1) active = allMessages.slice(0, cutIdx + 1);
  }
  const targetIdx = active.findIndex((m) => m.uuid === targetPromptId && isEligibleClaudePrompt(m));
  if (targetIdx === -1) return { ok: false };

  let resumeSessionAt: string | undefined;
  for (let i = targetIdx - 1; i >= 0; i--) {
    const candidate = active[i];
    if (!candidate || typeof candidate.uuid !== 'string' || candidate.uuid.length === 0) continue;
    if (candidate.type === 'user') {
      const text = userMessageText(candidate);
      if (text !== null && isMetaUserMessage(candidate, text)) continue;
    }
    resumeSessionAt = candidate.uuid;
    break;
  }
  return {
    ok: true,
    keptMessages: active.slice(0, targetIdx),
    resumeSessionAt,
  };
}
