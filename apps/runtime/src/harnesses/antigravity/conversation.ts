/**
 * Antigravity's reply reader (program design §3.6, §4.4): agy's per-conversation transcript, read in place. A turn is
 * anchored on its own `USER_INPUT` step, the prompt nearest the turn's start, and its reply runs in step order up to
 * the next prompt. The shared reply window is not used: its lower bound is the previous turn's end, which after an
 * interrupted turn is this turn's own start, and agy stamps a prompt step only to the whole second.
 */
import { Effect } from 'effect';

import { conversationUnavailable, type ConversationUnavailable } from '../contract.js';
import type { ConversationMessage } from '../types.js';
import { parseAgyTranscript, readAgyTranscript, type AgyTranscriptStep } from './transcript.js';

/** One transcript record. `type` is open: `USER_INPUT`, `PLANNER_RESPONSE`, `GENERIC`, `SYSTEM_MESSAGE`, … */
export interface AgyStep {
  readonly stepIndex: number | null;
  readonly type: string;
  /** Epoch ms of the whole-second `created_at`; null when unparseable. */
  readonly createdAt: number | null;
  readonly content: string | null;
  /** `truncated_fields` includes `content`: the whole value is in `transcript_full.jsonl`. */
  readonly truncated: boolean;
}

/** The steps of a transcript file, skipping malformed lines and records without a string `type`. */
export function parseAntigravityTranscript(raw: string): readonly AgyStep[] {
  return parseAgyTranscript(raw).map(toAgyStep);
}

const toAgyStep = (step: AgyTranscriptStep): AgyStep => ({
  stepIndex: step.stepIndex,
  type: step.type,
  createdAt: step.createdAt,
  content: step.content,
  truncated: step.truncatedFields.includes('content'),
});

/** A `created_at` stamp is the step start truncated to the second, so it stands for `[s, s + 1 s)`. */
const stampMs = 1000;

/**
 * The steps of the turn that started at `startedAt`: its prompt and everything after it up to the next prompt, or
 * null when no prompt is near enough or two are equally near (stamped in the same second).
 */
export function selectTurnSteps(
  steps: readonly AgyStep[],
  turn: { readonly startedAt: string; readonly endedAt: string },
): readonly AgyStep[] | null {
  const start = Date.parse(turn.startedAt);
  let anchor: number | null = null;
  let best = Number.POSITIVE_INFINITY;
  let tied = false;
  steps.forEach((step, index) => {
    if (step.type !== 'USER_INPUT' || step.createdAt === null) return;
    // Eligible when the stamp's interval meets `[start − 1 s, start + 1 s]`.
    if (!(step.createdAt > start - 2 * stampMs && step.createdAt <= start + stampMs)) return;
    const distance = Math.abs(step.createdAt + stampMs / 2 - start);
    if (distance < best) {
      best = distance;
      anchor = index;
      tied = false;
    } else if (distance === best) {
      tied = true;
    }
  });
  if (anchor === null || tied) return null;
  const from: number = anchor;
  const next = steps.findIndex((step, index) => index > from && step.type === 'USER_INPUT');
  return steps.slice(from, next === -1 ? steps.length : next);
}

const userRequest = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/;

/** agy wraps a typed prompt in `<USER_REQUEST>` and appends metadata; a skill-expanded prompt is shown whole. */
function userText(content: string) {
  const request = userRequest.exec(content)?.[1];
  return request === undefined ? content : request.replace(/^\r?\n/, '').replace(/\r?\n$/, '');
}

/** User prompts and the assistant's text replies; tool calls, tool results and system messages are skipped. */
export function messagesFromSteps(steps: readonly AgyStep[]): readonly ConversationMessage[] {
  const messages: ConversationMessage[] = [];
  for (const step of steps) {
    if (step.content === null) continue;
    if (step.type === 'USER_INPUT') {
      const text = userText(step.content);
      if (text) messages.push({ role: 'user', parts: [{ type: 'text', text }] });
    } else if (step.type === 'PLANNER_RESPONSE' && step.content) {
      messages.push({ role: 'assistant', parts: [{ type: 'text', text: step.content }] });
    }
  }
  return messages;
}

/** A conversation's steps, with trimmed contents replaced from `transcript_full.jsonl` where it has them. */
function readSteps(input: {
  readonly agentSessionId: number;
  readonly conversation: string;
  readonly home?: string | undefined;
}): Effect.Effect<readonly AgyStep[]> {
  return readAgyTranscript({
    conversation: input.conversation,
    home: input.home,
    annotations: { agentSessionId: input.agentSessionId },
  }).pipe(Effect.map((steps) => steps.map(toAgyStep)));
}

/**
 * A conversation's messages: the whole conversation, or with `turn`, that turn's prompt and reply. A turn with no
 * anchoring prompt or no assistant text is `reply_not_found`.
 */
export function readAntigravityConversation(input: {
  readonly agentSessionId: number;
  readonly conversation: string;
  readonly turn?: { readonly startedAt: string; readonly endedAt: string } | undefined;
  /** Test seam; defaults to the runtime host's home directory. */
  readonly home?: string | undefined;
}): Effect.Effect<readonly ConversationMessage[], ConversationUnavailable> {
  return Effect.gen(function* () {
    const steps = yield* readSteps(input);
    if (input.turn === undefined) return messagesFromSteps(steps);
    const selected = selectTurnSteps(steps, input.turn);
    const messages = selected === null ? [] : messagesFromSteps(selected);
    if (!messages.some((message) => message.role === 'assistant')) {
      return yield* Effect.fail(conversationUnavailable('reply_not_found'));
    }
    return messages;
  });
}
