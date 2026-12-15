/**
 * The turn tracker: Claude Code frames and grace timers in, `LiveSdkEvent`s out. Pure.
 *
 * A worker is settled when a result has been seen since the latest turn start, no non-ambient
 * background task is live, and the session is `idle` (the SDK's authoritative turn-over signal).
 */
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { ToolFault } from '@yourtechbudstudio/fluidcast-harness';

import type { LiveSdkEvent, SpawnRecord } from '../../drivers/sdk/index.js';
import { faultOf, type RateLimit } from './failure.js';
import type { ClaudeTaskTracker } from './tasks.js';
import { frameEntries, type TrackedToolCallMeta } from './transcript.js';

export interface TurnState {
  readonly session: 'idle' | 'running' | 'requires_action';
  /** Non-ambient background task IDs, replaced on each change. */
  readonly background: ReadonlySet<string>;
  /** The main agent is in a thinking stretch that already has its marker. */
  readonly thinking: boolean;
  /** A result arrived since the latest turn start. */
  readonly resultSeen: boolean;
  /** The pending grace timer's identity; 0: none. */
  readonly grace: number;
  /** The last grace identity issued, so a new timer never reuses an earlier one's. */
  readonly graces: number;
  /** A rejected rate-limit event in the current turn. */
  readonly rateLimit: RateLimit | undefined;
  /** A new session whose ID is not reported yet: the first `init` frame reports it. */
  readonly reportSession: boolean;
}

/** The state of a connection; `newSession`: it reports the ID Claude Code chooses. */
export const initialTurnState = (newSession: boolean): TurnState => ({
  session: 'idle',
  background: new Set(),
  thinking: false,
  resultSeen: false,
  grace: 0,
  graces: 0,
  rateLimit: undefined,
  reportSession: newSession,
});

export type TrackerInput =
  | { readonly _tag: 'Frame'; readonly frame: SDKMessage }
  | { readonly _tag: 'GraceElapsed'; readonly grace: number };

export type TrackerOutput =
  | LiveSdkEvent
  | { readonly _tag: 'StartGrace'; readonly grace: number }
  | { readonly _tag: 'CancelGrace' }
  /** Ends the stream: nothing after it is processed. */
  | { readonly _tag: 'Fault'; readonly fault: ToolFault };

type Step = readonly [TurnState, ReadonlyArray<TrackerOutput>];

const cancelGrace = (state: TurnState): Step =>
  state.grace === 0 ? [state, []] : [{ ...state, grace: 0 }, [{ _tag: 'CancelGrace' }]];

const evaluate = (state: TurnState): Step => {
  if (!state.resultSeen || state.background.size > 0 || state.session !== 'idle') {
    return [state, []];
  }
  const [next, outputs] = cancelGrace({ ...state, resultSeen: false });
  return [next, [...outputs, { _tag: 'Settled' }]];
};

const consumedIds = (frame: SDKMessage): ReadonlyArray<string> => {
  if (frame.type !== 'assistant' && frame.type !== 'result') return [];
  if (frame.user_message_uuids !== undefined) return frame.user_message_uuids;
  return frame.user_message_uuid === undefined ? [] : [frame.user_message_uuid];
};

/** Extracts a `TextDelta` from a Claude `stream_event` (`content_block_delta` / `text_delta`). */
const streamTextDelta = (frame: SDKMessage): LiveSdkEvent | null => {
  if (frame.type !== 'stream_event') return null;
  const ev = frame.event as unknown as Readonly<Record<string, unknown>> | undefined;
  if (!ev || ev['type'] !== 'content_block_delta') return null;
  const delta = ev['delta'] as Readonly<Record<string, unknown>> | undefined;
  if (!delta || delta['type'] !== 'text_delta' || typeof delta['text'] !== 'string') return null;
  return {
    _tag: 'TextDelta',
    parentToolUseId: frame.parent_tool_use_id ?? null,
    delta: delta['text'],
  };
};

const onFrame = (state: TurnState, frame: SDKMessage): Step => {
  switch (frame.type) {
    case 'result':
      return evaluate({ ...state, resultSeen: true, rateLimit: undefined });
    case 'rate_limit_event':
      return frame.rate_limit_info.status === 'rejected'
        ? [{ ...state, rateLimit: { resetsAt: frame.rate_limit_info.resetsAt } }, []]
        : [state, []];
    case 'system':
      switch (frame.subtype) {
        case 'session_state_changed': {
          if (frame.state === 'running') {
            return cancelGrace({
              ...state,
              session: 'running',
              resultSeen: false,
              rateLimit: undefined,
            });
          }
          const next = { ...state, session: frame.state };
          return frame.state === 'idle' ? evaluate(next) : [next, []];
        }
        case 'thinking_tokens':
          return state.thinking
            ? [state, []]
            : [
                { ...state, thinking: true },
                [
                  {
                    _tag: 'Entry',
                    entry: { _tag: 'thinking', parentToolUseId: null, summary: '' },
                  },
                ],
              ];
        case 'init':
          return state.reportSession
            ? [
                { ...state, reportSession: false },
                [{ _tag: 'SessionStarted', sessionId: frame.session_id }],
              ]
            : [state, []];
        case 'background_tasks_changed': {
          const background = new Set(
            frame.tasks.filter((task) => task.ambient !== true).map((task) => task.task_id),
          );
          const next = { ...state, background };
          const count: ReadonlyArray<TrackerOutput> =
            background.size === state.background.size
              ? []
              : [{ _tag: 'BackgroundTasks', count: background.size }];
          if (!state.resultSeen || state.background.size === 0 || background.size > 0) {
            return [next, count];
          }
          const grace = state.graces + 1;
          return [{ ...next, grace, graces: grace }, [...count, { _tag: 'StartGrace', grace }]];
        }
        default:
          return [state, []];
      }
    default:
      return [state, []];
  }
};

export interface StepOptions {
  readonly toolMeta?: Map<string, TrackedToolCallMeta>;
  readonly tasks?: ClaudeTaskTracker;
  readonly wasInterrupted?: boolean;
  readonly nowMs?: number;
}

/**
 * One input. A frame first yields its transcript entries (plus any intercepted spawns or text
 * deltas), then a fault (which ends the stream) or the messages it reports consumed, then whatever
 * its kind changes.
 */
export const step = (state: TurnState, input: TrackerInput, options?: StepOptions): Step => {
  if (input._tag === 'GraceElapsed') {
    return input.grace === 0 || input.grace !== state.grace
      ? [state, []]
      : evaluate({ ...state, grace: 0 });
  }
  const { frame } = input;
  const delta = streamTextDelta(frame);
  if (delta !== null) {
    return [state, [delta]];
  }
  const spawns: SpawnRecord[] = [];
  const found = frameEntries(frame, state.rateLimit, {
    ...(options?.toolMeta ? { toolMeta: options.toolMeta } : {}),
    ...(options?.tasks ? { tasks: options.tasks } : {}),
    spawns,
    ...(options?.wasInterrupted !== undefined ? { wasInterrupted: options.wasInterrupted } : {}),
    ...(options?.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
  });
  const entries: TrackerOutput[] = found.map((entry): TrackerOutput => ({ _tag: 'Entry', entry }));
  const spawnOutputs: TrackerOutput[] = spawns.map((spawn) => ({
    _tag: 'SpawnUpserted',
    spawn,
  }));
  const fault = faultOf(frame);
  if (fault !== undefined) return [state, [...entries, ...spawnOutputs, { _tag: 'Fault', fault }]];
  const ids = consumedIds(frame);
  const consumed: ReadonlyArray<TrackerOutput> =
    ids.length === 0 ? [] : [{ _tag: 'Consumed', ids }];
  const ended = found.some((entry) => entry.parentToolUseId === null);
  const [next, outputs] = onFrame(ended ? { ...state, thinking: false } : state, frame);
  return [next, [...entries, ...spawnOutputs, ...consumed, ...outputs]];
};
