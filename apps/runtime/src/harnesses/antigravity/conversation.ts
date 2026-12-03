/**
 * Antigravity's reply reader (program design §3.6, §4.4): agy's per-conversation transcript, read in place. A turn is
 * anchored on its own `USER_INPUT` step, the prompt nearest the turn's start, and its reply runs in step order up to
 * the next prompt. The shared reply window is not used: its lower bound is the previous turn's end, which after an
 * interrupted turn is this turn's own start, and agy stamps a prompt step only to the whole second.
 */
import { readFile } from 'node:fs/promises';

import { Effect } from 'effect';

import { describeOperationalCause } from '../../platform/diagnostics/index.js';
import { conversationUnavailable, type ConversationUnavailable } from '../contract.js';
import type { ConversationMessage } from '../types.js';
import { agyTranscriptPaths, isAgyConversationId } from './paths.js';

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
  const steps: AgyStep[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof parsed !== 'object' || parsed === null) continue;
    const record = parsed as Record<string, unknown>;
    if (typeof record.type !== 'string') continue;
    const createdAt =
      typeof record.created_at === 'string' ? Date.parse(record.created_at) : Number.NaN;
    steps.push({
      stepIndex: typeof record.step_index === 'number' ? record.step_index : null,
      type: record.type,
      createdAt: Number.isNaN(createdAt) ? null : createdAt,
      content: typeof record.content === 'string' ? record.content : null,
      truncated:
        Array.isArray(record.truncated_fields) && record.truncated_fields.includes('content'),
    });
  }
  return steps;
}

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

/** A transcript file's text, or null when it is missing or unreadable (the latter logged). */
function readTranscriptFile(input: {
  readonly agentSessionId: number;
  readonly conversation: string;
  readonly path: string;
}): Effect.Effect<string | null> {
  return Effect.tryPromise({
    try: () => readFile(input.path, 'utf8'),
    catch: (cause) => cause,
  }).pipe(
    Effect.catch((cause) =>
      isMissing(cause)
        ? Effect.succeed(null)
        : Effect.logWarning('Antigravity transcript could not be read').pipe(
            Effect.annotateLogs({
              agentSessionId: input.agentSessionId,
              conversation: input.conversation,
              path: input.path,
              cause: describeOperationalCause(cause),
            }),
            Effect.as(null),
          ),
    ),
  );
}

/** A conversation's steps, with trimmed contents replaced from `transcript_full.jsonl` where it has them. */
function readSteps(input: {
  readonly agentSessionId: number;
  readonly conversation: string;
  readonly home?: string | undefined;
}): Effect.Effect<readonly AgyStep[]> {
  return Effect.gen(function* () {
    // Never join anything but a conversation ID into a path.
    if (!isAgyConversationId(input.conversation)) return [];
    const paths = agyTranscriptPaths(input.conversation, input.home);
    const raw = yield* readTranscriptFile({ ...input, path: paths.transcript });
    if (raw === null) return [];
    const steps = parseAntigravityTranscript(raw);
    if (!steps.some((step) => step.truncated)) return steps;
    const fullRaw = yield* readTranscriptFile({ ...input, path: paths.full });
    if (fullRaw === null) return steps;
    const full = new Map<number, string>();
    for (const step of parseAntigravityTranscript(fullRaw)) {
      if (step.stepIndex !== null && step.content !== null) full.set(step.stepIndex, step.content);
    }
    return steps.map((step) => {
      const content =
        step.truncated && step.stepIndex !== null ? full.get(step.stepIndex) : undefined;
      return content === undefined ? step : { ...step, content, truncated: false };
    });
  });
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

function isMissing(error: unknown) {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { readonly code?: unknown }).code === 'ENOENT'
  );
}
