/**
 * The turn tracker: Claude Code frames and grace timers in, `LiveSdkEvent`s out. Pure.
 *
 * A worker is settled when a result has been seen since the latest turn start, no non-ambient
 * background task is live, and the session is `idle` (the SDK's authoritative turn-over signal).
 */
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { ToolFault } from '@yourtechbudstudio/fluidcast-harness';

import {
  backgroundBreakdownEqual,
  buildBackgroundBreakdown,
  classifyStreamingToolCall,
  COMPACTION_NOTICE_CODES,
  isSpawnToolName,
  type BackgroundTaskBreakdown,
  type LiveSdkEvent,
  type SpawnRecord,
} from '../../drivers/sdk/index.js';
import { claudeTaskKind } from './background-work.js';
import { faultOf, type RateLimit } from './failure.js';
import { isClaudeTaskTool, type ClaudeTaskTracker } from './tasks.js';
import { frameEntries, type TrackedToolCallMeta } from './transcript.js';

const MAX_STREAMING_TOOL_JSON_CHARS = 8192;

export interface StreamingToolBlock {
  readonly toolUseId: string;
  readonly name: string;
  readonly parentToolUseId: string | null;
  readonly partialJson: string;
  readonly startedAt: number;
}

export interface TurnState {
  readonly session: 'idle' | 'running' | 'requires_action';
  /** Non-ambient background task IDs, replaced on each change. */
  readonly background: ReadonlySet<string>;
  /** Last reported per-kind breakdown of non-ambient background tasks. */
  readonly backgroundByKind: BackgroundTaskBreakdown | undefined;
  /** The main agent is in a thinking stretch that already has its marker. */
  readonly thinking: boolean;
  /** The session is currently compacting context. */
  readonly compacting: boolean;
  /** Whether a real assistant reply has run since the last compaction boundary (for `preTokens` validity). */
  readonly ranTurnSinceLastCompaction: boolean;
  /** Outcome recorded within the active compaction run (`'succeeded'`, `'failed'`, `'interrupted'`, `'nothing'`, or `null`). */
  readonly compactRunOutcome: 'succeeded' | 'failed' | 'interrupted' | 'nothing' | null;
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
  /** In-flight `tool_use` content blocks being streamed, keyed by Anthropic block index. */
  readonly streamingBlocks: ReadonlyMap<number, StreamingToolBlock>;
}

/** The state of a connection; `newSession`: it reports the ID Claude Code chooses. */
export const initialTurnState = (
  newSession: boolean,
  ranTurnSinceLastCompaction = true,
): TurnState => ({
  session: 'idle',
  background: new Set(),
  backgroundByKind: undefined,
  thinking: false,
  compacting: false,
  ranTurnSinceLastCompaction,
  compactRunOutcome: null,
  resultSeen: false,
  grace: 0,
  graces: 0,
  rateLimit: undefined,
  reportSession: newSession,
  streamingBlocks: new Map(),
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

const claudeBackgroundBreakdown = (
  tasks: ReadonlyArray<{ readonly task_type?: string | undefined }>,
): BackgroundTaskBreakdown | undefined => {
  let shell = 0;
  let subagent = 0;
  let workflow = 0;
  for (const task of tasks) {
    const kind = claudeTaskKind(task.task_type);
    if (kind === 'shell') shell += 1;
    else if (kind === 'subagent') subagent += 1;
    else if (kind === 'workflow') workflow += 1;
  }
  return buildBackgroundBreakdown({ shell, subagent, workflow });
};

const cancelGrace = (state: TurnState): Step =>
  state.grace === 0 ? [state, []] : [{ ...state, grace: 0 }, [{ _tag: 'CancelGrace' }]];

const evaluate = (state: TurnState): Step => {
  if (!state.resultSeen || state.background.size > 0 || state.session !== 'idle') {
    return [state, []];
  }
  const [next, outputs] = cancelGrace({
    ...state,
    resultSeen: false,
    streamingBlocks: new Map(),
  });
  return [next, [...outputs, { _tag: 'Settled' }]];
};

const consumedIds = (frame: SDKMessage): ReadonlyArray<string> => {
  if (frame.type !== 'assistant' && frame.type !== 'result') return [];
  if (frame.user_message_uuids !== undefined) return frame.user_message_uuids;
  return frame.user_message_uuid === undefined ? [] : [frame.user_message_uuid];
};

/** Handles Claude `stream_event` frames (`text_delta` and `tool_use` streaming blocks). */
const handleStreamEvent = (state: TurnState, frame: SDKMessage, nowMs: number): Step | null => {
  if (frame.type !== 'stream_event') return null;
  const ev = frame.event as unknown as Readonly<Record<string, unknown>> | undefined;
  if (!ev || typeof ev['type'] !== 'string') return [state, []];
  const parentToolUseId = frame.parent_tool_use_id ?? null;

  if (ev['type'] === 'content_block_start') {
    const index = ev['index'];
    const block = ev['content_block'] as Readonly<Record<string, unknown>> | undefined;
    if (
      typeof index !== 'number' ||
      !block ||
      block['type'] !== 'tool_use' ||
      typeof block['id'] !== 'string' ||
      typeof block['name'] !== 'string'
    ) {
      return [state, []];
    }
    const name = block['name'];
    if ((parentToolUseId === null && isClaudeTaskTool(name)) || isSpawnToolName(name)) {
      return [state, []];
    }
    const toolUseId = block['id'];
    const streamingBlocks = new Map(state.streamingBlocks);
    streamingBlocks.set(index, {
      toolUseId,
      name,
      parentToolUseId,
      partialJson: '',
      startedAt: nowMs,
    });
    const { category, summary } = classifyStreamingToolCall(name, '');
    return [
      { ...state, streamingBlocks },
      [
        {
          _tag: 'ToolCallDelta',
          parentToolUseId,
          toolUseId,
          name,
          category,
          summary,
          startedAt: nowMs,
        },
      ],
    ];
  }

  if (ev['type'] === 'content_block_delta') {
    const delta = ev['delta'] as Readonly<Record<string, unknown>> | undefined;
    if (!delta || typeof delta['type'] !== 'string') return [state, []];
    if (delta['type'] === 'text_delta' && typeof delta['text'] === 'string') {
      return [
        state,
        [
          {
            _tag: 'TextDelta',
            parentToolUseId,
            delta: delta['text'],
          },
        ],
      ];
    }
    if (delta['type'] === 'input_json_delta' && typeof delta['partial_json'] === 'string') {
      const index = ev['index'];
      if (typeof index !== 'number') return [state, []];
      const existing = state.streamingBlocks.get(index);
      if (existing === undefined) return [state, []];
      const chunk = delta['partial_json'];
      const combined = `${existing.partialJson}${chunk}`;
      const partialJson =
        combined.length <= MAX_STREAMING_TOOL_JSON_CHARS
          ? combined
          : combined.slice(0, MAX_STREAMING_TOOL_JSON_CHARS);
      const updated: StreamingToolBlock = { ...existing, partialJson };
      const streamingBlocks = new Map(state.streamingBlocks);
      streamingBlocks.set(index, updated);
      const { category, summary } = classifyStreamingToolCall(updated.name, partialJson);
      return [
        { ...state, streamingBlocks },
        [
          {
            _tag: 'ToolCallDelta',
            parentToolUseId: updated.parentToolUseId,
            toolUseId: updated.toolUseId,
            name: updated.name,
            category,
            summary,
            inputDelta: chunk,
          },
        ],
      ];
    }
    return [state, []];
  }

  if (ev['type'] === 'content_block_stop') {
    const index = ev['index'];
    if (typeof index !== 'number' || !state.streamingBlocks.has(index)) return [state, []];
    const streamingBlocks = new Map(state.streamingBlocks);
    streamingBlocks.delete(index);
    return [{ ...state, streamingBlocks }, []];
  }

  return [state, []];
};

const onFrame = (
  state: TurnState,
  frame: SDKMessage,
  options?: Pick<StepOptions, 'isManualCompactRun' | 'wasInterrupted' | 'nowMs'>,
): Step => {
  const nowMs = options?.nowMs ?? Date.now();
  const isManualCompactRun = options?.isManualCompactRun === true;
  switch (frame.type) {
    case 'result':
      return evaluate({
        ...state,
        resultSeen: true,
        rateLimit: undefined,
        compactRunOutcome: null,
      });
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
              compactRunOutcome: null,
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
        case 'status': {
          if (frame.status === 'compacting') {
            return [
              { ...state, compacting: true },
              [{ _tag: 'CompactionState', compacting: true }],
            ];
          }
          if (
            frame.status === null &&
            (frame.compact_result !== undefined ||
              (state.compacting && frame.permissionMode === undefined))
          ) {
            const outputs: TrackerOutput[] = [{ _tag: 'CompactionState', compacting: false }];
            let compactRunOutcome = state.compactRunOutcome;
            if (frame.compact_result === 'failed') {
              const compactError =
                typeof frame.compact_error === 'string' ? frame.compact_error.trim() : '';
              if (!isManualCompactRun && compactError === 'too_few_groups') {
                // Failed automatic compaction with `too_few_groups`: log in worker, show nothing to user.
                return [{ ...state, compacting: false }, outputs];
              }
              if (options?.wasInterrupted === true) {
                compactRunOutcome = 'interrupted';
                outputs.push({
                  _tag: 'Notice',
                  tone: 'info',
                  code: COMPACTION_NOTICE_CODES.interrupted,
                  text: '',
                  at: nowMs,
                });
              } else {
                compactRunOutcome = 'failed';
                outputs.push({
                  _tag: 'Notice',
                  tone: 'warn',
                  code: COMPACTION_NOTICE_CODES.failed,
                  text: '',
                  at: nowMs,
                });
              }
            }
            return [{ ...state, compacting: false, compactRunOutcome }, outputs];
          }
          return [state, []];
        }
        case 'compact_boundary': {
          const raw = frame as unknown as Record<string, unknown>;
          const meta =
            raw['compact_metadata'] !== null && typeof raw['compact_metadata'] === 'object'
              ? (raw['compact_metadata'] as Record<string, unknown>)
              : null;
          const rawTrigger = meta?.['trigger'];
          const trigger = rawTrigger === 'manual' || rawTrigger === 'auto' ? rawTrigger : null;
          // `preTokens` is far too low when nothing has run since the previous compaction; leave
          // `before: null` so `live-session.ts` fills it from the last known context reading.
          const preTokens =
            state.ranTurnSinceLastCompaction &&
            typeof meta?.['pre_tokens'] === 'number' &&
            Number.isFinite(meta['pre_tokens'])
              ? meta['pre_tokens']
              : null;
          const durationMs =
            typeof meta?.['duration_ms'] === 'number' && Number.isFinite(meta['duration_ms'])
              ? meta['duration_ms']
              : null;
          const uuid =
            typeof raw['uuid'] === 'string' && raw['uuid'].length > 0
              ? raw['uuid']
              : `claude-compact-${nowMs}`;
          return [
            {
              ...state,
              compacting: false,
              ranTurnSinceLastCompaction: false,
              compactRunOutcome: 'succeeded',
            },
            [
              { _tag: 'CompactionState', compacting: false },
              {
                _tag: 'Entry',
                entry: {
                  _tag: 'compaction',
                  parentToolUseId: null,
                  id: uuid,
                  trigger,
                  before:
                    preTokens !== null
                      ? { tokens: preTokens, estimated: false, groups: null }
                      : null,
                  after: null,
                  durationMs,
                  instructions: null,
                  completedAt: nowMs,
                },
              },
            ],
          ];
        }
        case 'init':
          return state.reportSession
            ? [
                { ...state, reportSession: false },
                [{ _tag: 'SessionStarted', sessionId: frame.session_id }],
              ]
            : [state, []];
        case 'background_tasks_changed': {
          const active = frame.tasks.filter((task) => task.ambient !== true);
          const background = new Set(active.map((task) => task.task_id));
          const byKind = claudeBackgroundBreakdown(active);
          const next = { ...state, background, backgroundByKind: byKind };
          const changed =
            background.size !== state.background.size ||
            !backgroundBreakdownEqual(byKind, state.backgroundByKind);
          const count: ReadonlyArray<TrackerOutput> = changed
            ? [
                {
                  _tag: 'BackgroundTasks',
                  count: background.size,
                  ...(byKind !== undefined ? { byKind } : {}),
                },
              ]
            : [];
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
  readonly isManualCompactRun?: boolean;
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
  const nowMs = options?.nowMs ?? Date.now();
  const isManualCompactRun = options?.isManualCompactRun === true;

  // Suppress synthetic text deltas and assistant replies emitted by Claude during a manual
  // `/compact` run (e.g. "Compaction canceled." after interrupt, or "No messages to compact").
  const suppressCompactAssistant = isManualCompactRun && state.compactRunOutcome !== 'succeeded';
  if (
    frame.type === 'stream_event' &&
    suppressCompactAssistant &&
    (frame.parent_tool_use_id ?? null) === null
  ) {
    return [state, []];
  }
  const streamStep = handleStreamEvent(state, frame, nowMs);
  if (streamStep !== null) {
    return streamStep;
  }
  if (
    frame.type === 'assistant' &&
    (frame.parent_tool_use_id ?? null) === null &&
    suppressCompactAssistant
  ) {
    const ids = consumedIds(frame);
    const consumed: ReadonlyArray<TrackerOutput> =
      ids.length === 0 ? [] : [{ _tag: 'Consumed', ids }];
    if (state.compactRunOutcome === null) {
      // Synchronous rejection with no `compacting` status or `compact_boundary` (e.g. empty/too small).
      return [
        { ...state, compacting: false, compactRunOutcome: 'nothing' },
        [
          ...consumed,
          { _tag: 'CompactionState', compacting: false },
          {
            _tag: 'Notice',
            tone: 'info',
            code: COMPACTION_NOTICE_CODES.nothingToCompact,
            text: '',
            at: nowMs,
          },
        ],
      ];
    }
    return [state, consumed];
  }

  const spawns: SpawnRecord[] = [];
  const rawFound = frameEntries(frame, state.rateLimit, {
    ...(options?.toolMeta ? { toolMeta: options.toolMeta } : {}),
    ...(options?.tasks ? { tasks: options.tasks } : {}),
    spawns,
    ...(options?.wasInterrupted !== undefined ? { wasInterrupted: options.wasInterrupted } : {}),
    ...(options?.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
  });
  // Claude's SDK emits `result/success` even after an interrupted or failed manual compaction;
  // align the main-thread `turnEnd` outcome only for manual compaction runs so ordinary turns
  // that recover after a failed automatic compaction keep Claude's own result.
  const found =
    frame.type === 'result' &&
    isManualCompactRun &&
    (state.compactRunOutcome === 'interrupted' || state.compactRunOutcome === 'failed')
      ? rawFound.map((entry) =>
          entry._tag === 'turnEnd' && entry.parentToolUseId === null
            ? {
                ...entry,
                outcome:
                  state.compactRunOutcome === 'interrupted'
                    ? ('interrupted' as const)
                    : ('error' as const),
              }
            : entry,
        )
      : rawFound;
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
  const sawRealAssistantReply =
    frame.type === 'assistant' &&
    (frame.parent_tool_use_id ?? null) === null &&
    !isManualCompactRun &&
    found.some((entry) => entry.parentToolUseId === null && entry._tag !== 'thinking');
  const clearStreams =
    (frame.type === 'assistant' || frame.type === 'result') && state.streamingBlocks.size > 0;
  const preFrameState: TurnState =
    ended || clearStreams || sawRealAssistantReply
      ? {
          ...state,
          ...(ended ? { thinking: false } : {}),
          ...(clearStreams ? { streamingBlocks: new Map() } : {}),
          ...(sawRealAssistantReply ? { ranTurnSinceLastCompaction: true } : {}),
        }
      : state;
  const [next, outputs] = onFrame(preFrameState, frame, options);
  return [next, [...entries, ...spawnOutputs, ...consumed, ...outputs]];
};
