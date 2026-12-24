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

import { isCompletedLocalCommandRow, type ClaudeRowKind } from './history-jsonl.js';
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

/** True when `message` is an eligible top-level non-meta user prompt (not tool-result-only, meta, or local command). */
export function isEligibleClaudePrompt(
  message: SessionMessage,
  rowKinds?: ReadonlyMap<string, ClaudeRowKind>,
): boolean {
  if (message.parent_tool_use_id !== null && message.parent_tool_use_id !== undefined) {
    return false;
  }
  if (isCompletedLocalCommandRow(message)) return false;
  if (typeof message.uuid === 'string' && rowKinds !== undefined) {
    const kind = rowKinds.get(message.uuid);
    if (kind === 'localCommand' || kind === 'bash' || kind === 'interrupt') return false;
  }
  const text = userMessageText(message);
  if (text === null || text === '') return false;
  return !isMetaUserMessage(message, text);
}

function isCompactSummaryMessage(message: SessionMessage): boolean {
  const raw = message as unknown as Record<string, unknown>;
  return raw['isCompactSummary'] === true;
}

function messageTimestampMs(message: SessionMessage): number | null {
  const raw = message as unknown as Record<string, unknown>;
  const ts = raw['timestamp'];
  if (typeof ts === 'number' && Number.isFinite(ts)) return ts;
  if (typeof ts === 'string' && ts.length > 0) {
    const ms = Date.parse(ts);
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

export interface ClaudeRewindCutOptions {
  readonly rowKinds?: ReadonlyMap<string, ClaudeRowKind> | undefined;
  /** UUIDs known from raw JSONL to precede the last compaction boundary (including preserved messages). */
  readonly preBoundaryUuids?: ReadonlySet<string> | undefined;
}

/**
 * Finds the active chain slice (honouring any pending `activeResumeSessionAt`), locates the
 * eligible user prompt matching `targetPromptId`, and walks backward skipping meta messages to find
 * the `resumeSessionAt` UUID for the kept prefix (or `undefined` when rewinding turn 1).
 *
 * Rewind target eligibility and valid resume points are intentionally separate: completed local
 * command rows are excluded as targets (`isEligibleClaudePrompt`), but stay valid resume points
 * in the backward walk. If the target or its resolved `resumeSessionAt` precedes the last
 * compaction boundary (either via `preBoundaryUuids` or by having a pre-summary timestamp on a
 * non-command preserved row), or if no resume point exists after a compaction summary, returns
 * `{ ok: false }` so rewind refuses with `invalid_target` rather than cutting at a pre-boundary
 * leaf or resetting the conversation.
 */
export function resolveClaudeRewindCut(
  allMessages: ReadonlyArray<SessionMessage>,
  targetPromptId: string,
  activeResumeSessionAt: string | undefined,
  options?: ClaudeRewindCutOptions,
):
  | {
      readonly ok: true;
      readonly keptMessages: ReadonlyArray<SessionMessage>;
      readonly resumeSessionAt: string | undefined;
    }
  | { readonly ok: false } {
  const rowKinds = options?.rowKinds;
  const preBoundaryUuids = options?.preBoundaryUuids;

  let active = allMessages;
  if (activeResumeSessionAt !== undefined) {
    const cutIdx = allMessages.findIndex((m) => m.uuid === activeResumeSessionAt);
    if (cutIdx !== -1) active = allMessages.slice(0, cutIdx + 1);
  }
  const targetIdx = active.findIndex(
    (m) => m.uuid === targetPromptId && isEligibleClaudePrompt(m, rowKinds),
  );
  if (targetIdx === -1) return { ok: false };

  if (preBoundaryUuids?.has(targetPromptId)) {
    return { ok: false };
  }

  // Locate the latest compact summary preceding `targetIdx`, if any.
  let lastSummaryIdx = -1;
  let lastSummaryTs: number | null = null;
  for (let i = targetIdx - 1; i >= 0; i -= 1) {
    const candidate = active[i];
    if (candidate && isCompactSummaryMessage(candidate)) {
      lastSummaryIdx = i;
      lastSummaryTs = messageTimestampMs(candidate);
      break;
    }
  }

  // Preserved prompts relinked after an automatic compaction carry timestamps strictly earlier
  // than the compaction summary; refuse them even when raw JSONL isn't present.
  const targetMsg = active[targetIdx]!;
  if (lastSummaryTs !== null) {
    const targetTs = messageTimestampMs(targetMsg);
    if (targetTs !== null && targetTs < lastSummaryTs) {
      return { ok: false };
    }
  }

  let resumeSessionAt: string | undefined;
  let resumeCandidate: SessionMessage | undefined;
  for (let i = targetIdx - 1; i >= 0; i--) {
    const candidate = active[i];
    if (!candidate) continue;
    if (typeof candidate.uuid !== 'string' || candidate.uuid.length === 0) continue;
    if (candidate.type === 'user') {
      const text = userMessageText(candidate);
      if (text !== null && isMetaUserMessage(candidate, text)) continue;
    }
    resumeSessionAt = candidate.uuid;
    resumeCandidate = candidate;
    break;
  }

  if (lastSummaryIdx >= 0) {
    if (resumeSessionAt === undefined) {
      return { ok: false };
    }
    if (preBoundaryUuids?.has(resumeSessionAt)) {
      return { ok: false };
    }
    // A preserved reply before the boundary has a timestamp earlier than the summary; a manual
    // `/compact` command row is a valid post-boundary resume point even though its start timestamp
    // is earlier than the summary.
    if (
      lastSummaryTs !== null &&
      resumeCandidate !== undefined &&
      !isCompletedLocalCommandRow(resumeCandidate) &&
      rowKinds?.get(resumeSessionAt) !== 'localCommand'
    ) {
      const resumeTs = messageTimestampMs(resumeCandidate);
      if (resumeTs !== null && resumeTs < lastSummaryTs) {
        return { ok: false };
      }
    }
  }

  return {
    ok: true,
    keptMessages: active.slice(0, targetIdx),
    resumeSessionAt,
  };
}
