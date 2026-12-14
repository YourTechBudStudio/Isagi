/**
 * The turn tracker: `codex app-server` notifications in, `LiveSdkEvent`s out. Pure.
 */
import type { LiveSdkEntry, LiveSdkEvent, SpawnRecord } from '../../drivers/sdk/index.js';
import { frameOf, type Frame, type Item, type Notification } from './protocol.js';
import {
  codexSubagentSpawnKey,
  completedEntries,
  isSubagentSpawnItem,
  isToolItem,
  planStatus,
  spawnedThreads,
  toolCall,
  toolResult,
  turnEnd,
} from './transcript.js';

export interface TurnState {
  readonly mainThreadId: string;
  readonly activeTurnId: string | null;
  readonly mainIdle: boolean;
  readonly turnCompleted: boolean;
  readonly settled: boolean;
  readonly subagents: ReadonlyMap<string, boolean>;
  readonly spawnedBy: ReadonlyMap<string, string>;
  readonly subagentOrdinalByTurn: ReadonlyMap<string, number>;
  readonly spawnKeyByItemId: ReadonlyMap<string, string>;
  readonly spawnByChildThread: ReadonlyMap<string, SpawnRecord>;
  readonly thinking: ReadonlySet<string>;
  readonly openCalls: ReadonlySet<string>;
  readonly consumed: ReadonlySet<string>;
  readonly resetsAt: number | undefined;
}

export const initialTurnState = (mainThreadId: string): TurnState => ({
  mainThreadId,
  activeTurnId: null,
  mainIdle: true,
  turnCompleted: false,
  settled: false,
  subagents: new Map(),
  spawnedBy: new Map(),
  subagentOrdinalByTurn: new Map(),
  spawnKeyByItemId: new Map(),
  spawnByChildThread: new Map(),
  thinking: new Set(),
  openCalls: new Set(),
  consumed: new Set(),
  resetsAt: undefined,
});

export type TrackerOutput =
  | LiveSdkEvent
  /** A main-thread turn completed: a held message may be sent again. */
  | { readonly _tag: 'MainTurnCompleted' };

type Step = readonly [TurnState, ReadonlyArray<TrackerOutput>];

const entry = (value: LiveSdkEntry): TrackerOutput => ({ _tag: 'Entry', entry: value });

const parentOf = (state: TurnState, threadId: string): string | null =>
  threadId === state.mainThreadId ? null : (state.spawnedBy.get(threadId) ?? threadId);

const noteSpawn = (state: TurnState, item: Item): TurnState => {
  const children = spawnedThreads(item);
  if (children.length === 0) return state;
  const spawnedBy = new Map(state.spawnedBy);
  const subagents = new Map(state.subagents);
  for (const child of children) {
    spawnedBy.set(child, item.id);
    if (!subagents.has(child)) subagents.set(child, true);
  }
  return { ...state, spawnedBy, subagents };
};

const consumedOf = (state: TurnState, threadId: string, item: Item): Step => {
  const id = item.clientId;
  if (
    threadId !== state.mainThreadId ||
    id === undefined ||
    id === null ||
    state.consumed.has(id)
  ) {
    return [state, []];
  }
  return [
    { ...state, consumed: new Set([...state.consumed, id]) },
    [{ _tag: 'Consumed', ids: [id] }],
  ];
};

const onItem = (
  state: TurnState,
  threadId: string,
  turnId: string | undefined,
  item: Item,
  completed: boolean,
): Step => {
  if (item.type === 'userMessage') return consumedOf(state, threadId, item);
  const next = noteSpawn(state, item);
  const parent = parentOf(next, threadId);
  if (item.type === 'reasoning') {
    return completed || next.thinking.has(threadId)
      ? [next, []]
      : [
          { ...next, thinking: new Set([...next.thinking, threadId]) },
          [entry({ _tag: 'thinking', parentToolUseId: parent, summary: '' })],
        ];
  }
  if (!isToolItem(item)) {
    return [next, completed ? completedEntries(item, parent, false).map(entry) : []];
  }
  const isSubagentItem = isSubagentSpawnItem(item);
  const existingKey = next.spawnKeyByItemId.get(item.id);
  const effectiveTurnId = turnId ?? state.activeTurnId ?? 'turn';
  const ordinalBucket = `${threadId}:${effectiveTurnId}`;
  const currentOrdinal = next.subagentOrdinalByTurn.get(ordinalBucket) ?? 0;
  const spawnKey = isSubagentItem
    ? (existingKey ?? codexSubagentSpawnKey(threadId, effectiveTurnId, currentOrdinal))
    : undefined;
  const subagentOrdinalByTurn =
    isSubagentItem && existingKey === undefined
      ? new Map(next.subagentOrdinalByTurn).set(ordinalBucket, currentOrdinal + 1)
      : next.subagentOrdinalByTurn;
  const spawnKeyByItemId =
    isSubagentItem && existingKey === undefined && spawnKey !== undefined
      ? new Map(next.spawnKeyByItemId).set(item.id, spawnKey)
      : next.spawnKeyByItemId;

  if (!completed) {
    if (next.openCalls.has(item.id)) return [next, []];
    const mapped = toolCall(item, parent, spawnKey);
    const spawnByChildThread =
      mapped.spawn !== null
        ? (() => {
            const m = new Map(next.spawnByChildThread);
            for (const child of spawnedThreads(item)) m.set(child, mapped.spawn!);
            return m;
          })()
        : next.spawnByChildThread;
    return [
      {
        ...next,
        openCalls: new Set([...next.openCalls, item.id]),
        subagentOrdinalByTurn,
        spawnKeyByItemId,
        spawnByChildThread,
      },
      [
        entry(mapped.entry),
        ...(mapped.spawn ? [{ _tag: 'SpawnUpserted' as const, spawn: mapped.spawn }] : []),
      ],
    ];
  }
  const openCalls = new Set(next.openCalls);
  const shown = openCalls.delete(item.id);
  const outputs: TrackerOutput[] = [];
  const mapped = toolCall(item, parent, spawnKey);
  let spawnByChildThread = next.spawnByChildThread;
  if (!shown) {
    outputs.push(entry(mapped.entry));
  }
  if (mapped.spawn) {
    const children = spawnedThreads(item);
    const hasBusyChild = children.some((child) => next.subagents.get(child) === true);
    const failed = item.status === 'failed' || item.status === 'declined';
    if (hasBusyChild && !failed) {
      const m = new Map(spawnByChildThread);
      for (const child of children) m.set(child, mapped.spawn);
      spawnByChildThread = m;
      if (!shown) {
        outputs.push({ _tag: 'SpawnUpserted', spawn: mapped.spawn });
      }
    } else {
      outputs.push({
        _tag: 'SpawnUpserted',
        spawn: {
          ...mapped.spawn,
          status: failed ? 'failed' : 'completed',
          endedAt: Date.now(),
        },
      });
    }
  }
  outputs.push(entry(toolResult(item, parent)));
  return [
    { ...next, openCalls, subagentOrdinalByTurn, spawnKeyByItemId, spawnByChildThread },
    outputs,
  ];
};

const setSubagent = (state: TurnState, threadId: string, busy: boolean): TurnState => ({
  ...state,
  subagents: new Map(state.subagents).set(threadId, busy),
});

const onFrame = (state: TurnState, frame: Frame): Step => {
  const main = 'threadId' in frame && frame.threadId === state.mainThreadId;
  switch (frame._tag) {
    case 'TurnStarted':
      return main
        ? [
            {
              ...state,
              activeTurnId: frame.turnId ?? state.activeTurnId,
              turnCompleted: false,
              settled: false,
            },
            [],
          ]
        : [{ ...setSubagent(state, frame.threadId, true), settled: false }, []];
    case 'TurnCompleted':
      if (main) {
        return [
          { ...state, turnCompleted: true, activeTurnId: null },
          [
            entry(turnEnd(frame.status, frame.errorInfo, state.resetsAt)),
            { _tag: 'MainTurnCompleted' },
          ],
        ];
      }
      {
        const nextState = setSubagent(state, frame.threadId, false);
        const childSpawn = nextState.spawnByChildThread.get(frame.threadId);
        if (!childSpawn) return [nextState, []];
        const spawnByChildThread = new Map(nextState.spawnByChildThread);
        spawnByChildThread.delete(frame.threadId);
        const failed = frame.status === 'failed' || frame.status === 'interrupted';
        return [
          { ...nextState, spawnByChildThread },
          [
            {
              _tag: 'SpawnUpserted',
              spawn: {
                ...childSpawn,
                status: failed ? 'failed' : 'completed',
                endedAt: Date.now(),
              },
            },
          ],
        ];
      }
    case 'ThreadStatus':
      return main
        ? [{ ...state, mainIdle: frame.status === 'idle' || frame.status === 'systemError' }, []]
        : [state, []];
    case 'ItemStarted':
    case 'ItemCompleted':
      return onItem(
        state,
        frame.threadId,
        frame.turnId,
        frame.item,
        frame._tag === 'ItemCompleted',
      );
    case 'AgentMessageDelta':
      return [
        state,
        [
          {
            _tag: 'TextDelta',
            parentToolUseId: parentOf(state, frame.threadId),
            delta: frame.delta,
          },
        ],
      ];
    case 'CommandOutputDelta':
      return [
        state,
        [
          {
            _tag: 'ToolOutputDelta',
            toolUseId: frame.itemId,
            stream: 'stdout',
            delta: frame.delta,
          },
        ],
      ];
    case 'TokenUsageUpdated':
      return main
        ? [
            state,
            [
              {
                _tag: 'ContextUpdated',
                context: {
                  usedTokens: frame.usedTokens,
                  maxTokens: frame.maxTokens,
                  percentage:
                    frame.maxTokens > 0
                      ? Math.min(100, Math.round((frame.usedTokens / frame.maxTokens) * 100))
                      : 0,
                  autoCompactAtPercent: null,
                  inputTokens: frame.inputTokens,
                  cachedTokens: frame.cachedTokens,
                  outputTokens: frame.outputTokens,
                },
                sessionCostUsd: null,
                cacheHitRate: frame.cacheHitRate,
              },
            ],
          ]
        : [state, []];
    case 'ServerRequestResolved':
      return [state, []];
    case 'PlanUpdated':
      return [
        state,
        [
          entry({
            _tag: 'status',
            parentToolUseId: parentOf(state, frame.threadId),
            text: planStatus(frame.explanation, frame.plan),
          }),
        ],
      ];
    case 'RateLimits':
      return [{ ...state, resetsAt: frame.fullResetsAt }, []];
  }
};

const endStretch = (frame: Frame, [state, outputs]: Step): Step => {
  if (!('threadId' in frame) || !state.thinking.has(frame.threadId)) return [state, outputs];
  const boundary =
    frame._tag === 'TurnStarted' ||
    frame._tag === 'TurnCompleted' ||
    outputs.some((output) => output._tag === 'Entry' && output.entry._tag !== 'thinking');
  if (!boundary) return [state, outputs];
  const thinking = new Set(state.thinking);
  thinking.delete(frame.threadId);
  return [{ ...state, thinking }, outputs];
};

const busySubagent = (state: TurnState) => [...state.subagents.values()].some((busy) => busy);

export const step = (state: TurnState, notification: Notification): Step => {
  const frame = frameOf(notification.method, notification.params);
  if (frame === undefined) return [state, []];
  const [next, outputs] = endStretch(frame, onFrame(state, frame));
  const entries = outputs.some((output) => output._tag === 'Entry');
  if (next.settled) return [next, entries ? [...outputs, { _tag: 'Settled' }] : outputs];
  if (next.turnCompleted && next.mainIdle && !busySubagent(next)) {
    return [{ ...next, settled: true }, [...outputs, { _tag: 'Settled' }]];
  }
  return [next, outputs];
};
