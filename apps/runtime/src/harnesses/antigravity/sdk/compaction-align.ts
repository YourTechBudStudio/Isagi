/**
 * Aligns Antigravity's ACP `session/load` replay with its `transcript.jsonl` step log so
 * `CHECKPOINT` steps become structured `compaction` entries and glued `/compact` user chunks are
 * cleanly split using the step log (never by text-trimming heuristics). Pure.
 *
 * Returns `{ status: 'noop' }` when the step log is empty or has no compaction/command steps, and
 * `{ status: 'ambiguous', reason }` when it cannot be matched unambiguously to the replay, so the
 * caller logs a warning and falls back to the unmodified ACP replay.
 */
import type { CompactionEntry, ContextSize, LiveSdkEntry } from '../../drivers/sdk/index.js';
import type { AgyTranscriptStep } from '../transcript.js';
import type { AcpSessionUpdate } from './acp-updates.js';

const USER_REQUEST_RE = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/;
const STEP_MESSAGE_ID_RE = /^step-(\d+)$/;

export function extractAgyUserRequest(content: string | null): string | null {
  if (content === null) return null;
  const match = USER_REQUEST_RE.exec(content);
  if (match?.[1] !== undefined) return match[1].trim();
  const trimmed = content.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function stepTokenTotal(step: AgyTranscriptStep): number | null {
  const input = typeof step.inputTokens === 'number' ? step.inputTokens : 0;
  const cacheRead = typeof step.cacheReadTokens === 'number' ? step.cacheReadTokens : 0;
  const total = input + cacheRead;
  return total > 0 ? total : null;
}

function parseStepId(messageId: string | undefined): number | null {
  if (!messageId) return null;
  const match = STEP_MESSAGE_ID_RE.exec(messageId);
  if (!match?.[1]) return null;
  const n = Number(match[1]);
  return Number.isInteger(n) ? n : null;
}

interface ParsedCompactCommand {
  readonly kind: 'bare' | 'with_text';
  readonly followUpText: string;
}

function parseCompactCommand(text: string): ParsedCompactCommand | null {
  const trimmed = text.trim();
  if (trimmed === '/compact') {
    return { kind: 'bare', followUpText: '' };
  }
  if (trimmed.startsWith('/compact ')) {
    const rest = trimmed.slice('/compact '.length).trim();
    if (rest.length > 0) {
      return { kind: 'with_text', followUpText: rest };
    }
    return { kind: 'bare', followUpText: '' };
  }
  return null;
}

interface IndexedCheckpoint {
  readonly stepPos: number;
  readonly stepIndex: number;
  readonly entry: CompactionEntry;
  /** True when the step immediately before this checkpoint is a `/compact` `USER_INPUT`. */
  readonly manual: boolean;
  /** Step position of the `USER_INPUT` that triggered this manual checkpoint, else null. */
  readonly manualUserStepPos: number | null;
}

interface IndexedUserStep {
  readonly stepPos: number;
  readonly stepIndex: number | null;
  readonly text: string;
  readonly compact: ParsedCompactCommand | null;
}

export type AlignAntigravityResult =
  | { readonly status: 'noop' }
  | { readonly status: 'aligned'; readonly segments: readonly ReplaySegment[] }
  | { readonly status: 'ambiguous'; readonly reason: string };

export type ReplaySegment =
  | { readonly kind: 'updates'; readonly updates: readonly AcpSessionUpdate[] }
  | { readonly kind: 'prompt'; readonly text: string }
  | { readonly kind: 'compaction'; readonly entry: CompactionEntry };

export interface AlignedReplayAnchor {
  readonly promptId: string;
  readonly lastAgentMessageId: string | null;
}

/**
 * Aligns `updates` with `steps`.
 * - Returns `{ status: 'noop' }` when there are no compaction/`/compact` steps to process.
 * - Returns `{ status: 'ambiguous', reason }` when alignment cannot be verified unambiguously
 *   (callers log a warning and keep the unmodified replay).
 * - Returns `{ status: 'aligned', segments }` when alignment succeeds.
 */
export function alignAntigravityReplayWithSteps(
  updates: readonly AcpSessionUpdate[],
  steps: readonly AgyTranscriptStep[],
): AlignAntigravityResult {
  if (steps.length === 0) return { status: 'noop' };

  const userSteps: IndexedUserStep[] = [];
  const checkpoints: IndexedCheckpoint[] = [];
  const checkpointByManualUserPos = new Map<number, IndexedCheckpoint>();

  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i]!;
    if (step.type === 'USER_INPUT') {
      const text = extractAgyUserRequest(step.content);
      if (text === null) continue;
      userSteps.push({
        stepPos: i,
        stepIndex: step.stepIndex,
        text,
        compact: parseCompactCommand(text),
      });
      continue;
    }
    if (step.type === 'CHECKPOINT' && step.status === 'DONE') {
      if (step.stepIndex === null) {
        return { status: 'ambiguous', reason: 'checkpoint_missing_step_index' };
      }
      const prevUser = userSteps.at(-1);
      const isManual =
        prevUser !== undefined && prevUser.stepPos === i - 1 && prevUser.compact !== null;
      const beforeTokens = stepTokenTotal(step);
      const before: ContextSize | null =
        beforeTokens !== null ? { tokens: beforeTokens, estimated: false, groups: null } : null;

      let after: ContextSize | null = null;
      for (let j = i + 1; j < steps.length; j += 1) {
        const next = steps[j]!;
        if (next.type === 'CHECKPOINT' && next.status === 'DONE') break;
        if (next.type !== 'PLANNER_RESPONSE') continue;
        const afterTokens = stepTokenTotal(next);
        if (afterTokens !== null) {
          after = { tokens: afterTokens, estimated: true, groups: null };
          break;
        }
      }

      const cp: IndexedCheckpoint = {
        stepPos: i,
        stepIndex: step.stepIndex,
        manual: isManual,
        manualUserStepPos: isManual ? prevUser!.stepPos : null,
        entry: {
          _tag: 'compaction',
          parentToolUseId: null,
          id: `checkpoint-${step.stepIndex}`,
          trigger: isManual ? 'manual' : 'auto',
          before,
          after,
          durationMs: null,
          instructions: null,
          completedAt: step.createdAt,
        },
      };
      checkpoints.push(cp);
      if (isManual && prevUser !== undefined) {
        checkpointByManualUserPos.set(prevUser.stepPos, cp);
      }
    }
  }

  const hasCompactOrCheckpoint =
    checkpoints.length > 0 || userSteps.some((u) => u.compact !== null);
  if (!hasCompactOrCheckpoint) return { status: 'noop' };

  const autoCheckpoints = checkpoints.filter((cp) => !cp.manual);
  const emittedCheckpoints = new Set<number>();

  const segments: ReplaySegment[] = [];
  let userCursor = 0;
  let autoCursor = 0;
  let updateIdx = 0;

  const pushUpdates = (batch: AcpSessionUpdate[]) => {
    if (batch.length === 0) return;
    segments.push({ kind: 'updates', updates: batch });
  };

  while (updateIdx < updates.length) {
    const current = updates[updateIdx]!;

    // Collect a contiguous run of `user_message_chunk` updates.
    if (current.kind === 'user_message_chunk') {
      const chunks: string[] = [];
      while (updateIdx < updates.length && updates[updateIdx]!.kind === 'user_message_chunk') {
        const u = updates[updateIdx]!;
        if (u.kind === 'user_message_chunk' && u.text !== null) {
          chunks.push(u.text);
        }
        updateIdx += 1;
      }

      // Consume `chunks` against `userSteps` starting at `userCursor`.
      let chunkIdx = 0;
      while (chunkIdx < chunks.length) {
        if (userCursor >= userSteps.length) {
          return { status: 'ambiguous', reason: 'extra_user_chunks' };
        }
        const step = userSteps[userCursor]!;
        const chunk = chunks[chunkIdx]!;

        // Emit any pending auto-checkpoint that occurred strictly before this user step.
        while (
          autoCursor < autoCheckpoints.length &&
          step.stepIndex !== null &&
          autoCheckpoints[autoCursor]!.stepIndex < step.stepIndex
        ) {
          const cp = autoCheckpoints[autoCursor]!;
          if (!emittedCheckpoints.has(cp.stepIndex)) {
            emittedCheckpoints.add(cp.stepIndex);
            segments.push({ kind: 'compaction', entry: cp.entry });
          }
          autoCursor += 1;
        }

        if (step.compact?.kind === 'bare') {
          if (chunk.trim() !== '/compact') {
            return { status: 'ambiguous', reason: 'bare_compact_chunk_mismatch' };
          }
          chunkIdx += 1;
          userCursor += 1;
          const cp = checkpointByManualUserPos.get(step.stepPos);
          if (cp && !emittedCheckpoints.has(cp.stepIndex)) {
            emittedCheckpoints.add(cp.stepIndex);
            segments.push({ kind: 'compaction', entry: cp.entry });
          } else if (!cp && steps[step.stepPos + 1]?.type === 'PLANNER_RESPONSE') {
            // Empty-session `/compact` was answered by the model as a normal prompt: keep the prompt
            // so its reply stays anchored and never shifts subsequent rewind IDs.
            segments.push({ kind: 'prompt', text: chunk });
          }
          continue;
        }

        if (step.compact?.kind === 'with_text') {
          const cp = checkpointByManualUserPos.get(step.stepPos);
          if (
            chunk.trim() === '/compact' &&
            chunkIdx + 1 < chunks.length &&
            chunks[chunkIdx + 1]!.trim() === step.compact.followUpText
          ) {
            chunkIdx += 2;
            userCursor += 1;
            if (cp && !emittedCheckpoints.has(cp.stepIndex)) {
              emittedCheckpoints.add(cp.stepIndex);
              segments.push({ kind: 'compaction', entry: cp.entry });
            }
            segments.push({ kind: 'prompt', text: step.compact.followUpText });
            continue;
          }
          if (chunk.trim() === step.text) {
            chunkIdx += 1;
            userCursor += 1;
            if (cp && !emittedCheckpoints.has(cp.stepIndex)) {
              emittedCheckpoints.add(cp.stepIndex);
              segments.push({ kind: 'compaction', entry: cp.entry });
            }
            segments.push({ kind: 'prompt', text: step.compact.followUpText });
            continue;
          }
          return { status: 'ambiguous', reason: 'compact_with_text_chunk_mismatch' };
        }

        // Normal user prompt: match one or more chunks that join to `step.text`.
        let acc = '';
        let matched = false;
        let endIdx = chunkIdx;
        while (endIdx < chunks.length) {
          acc += chunks[endIdx]!;
          endIdx += 1;
          if (acc.trim() === step.text) {
            matched = true;
            break;
          }
        }
        if (!matched) {
          return { status: 'ambiguous', reason: 'prompt_text_mismatch' };
        }
        chunkIdx = endIdx;
        userCursor += 1;
        segments.push({ kind: 'prompt', text: acc });
      }
      continue;
    }

    // Non-user update: check if an auto-checkpoint precedes this agent step (`step-N`).
    const nonUserBatch: AcpSessionUpdate[] = [];
    while (updateIdx < updates.length && updates[updateIdx]!.kind !== 'user_message_chunk') {
      const u = updates[updateIdx]!;
      const stepNum =
        u.kind === 'agent_message_chunk' || u.kind === 'agent_thought_chunk'
          ? parseStepId(u.messageId)
          : null;
      if (stepNum !== null) {
        while (
          autoCursor < autoCheckpoints.length &&
          autoCheckpoints[autoCursor]!.stepIndex < stepNum
        ) {
          pushUpdates(nonUserBatch.splice(0, nonUserBatch.length));
          const cp = autoCheckpoints[autoCursor]!;
          if (!emittedCheckpoints.has(cp.stepIndex)) {
            emittedCheckpoints.add(cp.stepIndex);
            segments.push({ kind: 'compaction', entry: cp.entry });
          }
          autoCursor += 1;
        }
      }
      nonUserBatch.push(u);
      updateIdx += 1;
    }
    pushUpdates(nonUserBatch);
  }

  // Emit any trailing auto-checkpoints after the last replay update.
  while (autoCursor < autoCheckpoints.length) {
    const cp = autoCheckpoints[autoCursor]!;
    if (!emittedCheckpoints.has(cp.stepIndex)) {
      emittedCheckpoints.add(cp.stepIndex);
      segments.push({ kind: 'compaction', entry: cp.entry });
    }
    autoCursor += 1;
  }

  // Verify every `DONE` checkpoint was placed; otherwise treat as ambiguous and fall back.
  if (emittedCheckpoints.size !== checkpoints.length) {
    return { status: 'ambiguous', reason: 'unplaced_checkpoint' };
  }

  return { status: 'aligned', segments };
}

/**
 * Renders aligned segments into both `entries` and `anchors` in a single pass so displayed
 * `agy-replay-<n>` prompt IDs and rewind turn anchors can never diverge.
 */
export function renderAlignedAntigravityReplayWithAnchors(
  segments: readonly ReplaySegment[],
  projectUpdates: (updates: readonly AcpSessionUpdate[]) => readonly LiveSdkEntry[],
): { readonly entries: LiveSdkEntry[]; readonly anchors: readonly AlignedReplayAnchor[] } {
  const entries: LiveSdkEntry[] = [];
  const anchors: Array<{ promptId: string; lastAgentMessageId: string | null }> = [];
  let promptSeq = 0;

  for (const segment of segments) {
    if (segment.kind === 'compaction') {
      entries.push(segment.entry);
    } else if (segment.kind === 'prompt') {
      const promptId = `agy-replay-${++promptSeq}`;
      entries.push({
        _tag: 'prompt',
        id: promptId,
        parentToolUseId: null,
        isMeta: false,
        text: segment.text,
      });
      anchors.push({ promptId, lastAgentMessageId: null });
    } else {
      for (const entry of projectUpdates(segment.updates)) {
        if (entry._tag === 'prompt') {
          const promptId = `agy-replay-${++promptSeq}`;
          entries.push({ ...entry, id: promptId });
          anchors.push({ promptId, lastAgentMessageId: null });
        } else {
          entries.push(entry);
        }
      }
      if (anchors.length > 0) {
        for (const u of segment.updates) {
          if (
            (u.kind === 'agent_message_chunk' || u.kind === 'agent_thought_chunk') &&
            u.messageId !== undefined
          ) {
            anchors[anchors.length - 1]!.lastAgentMessageId = u.messageId;
          }
        }
      }
    }
  }
  return { entries, anchors };
}
