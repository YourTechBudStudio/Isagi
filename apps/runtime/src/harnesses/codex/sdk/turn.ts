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
  planChecklistEntries,
  promptText,
  reasoningSummary,
  spawnedThreads,
  thinkingEntry,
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
  readonly spawnByItemId: ReadonlyMap<string, SpawnRecord>;
  readonly spawnByChildThread: ReadonlyMap<string, SpawnRecord>;
  readonly childrenBySpawn: ReadonlyMap<string, ReadonlySet<string>>;
  readonly failedSpawns: ReadonlySet<string>;
  readonly initialPromptSkipped: ReadonlySet<string>;
  /** Threads currently in a thinking stretch; value is whether a non-empty summary was emitted. */
  readonly thinking: ReadonlyMap<string, boolean>;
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
  spawnByItemId: new Map(),
  spawnByChildThread: new Map(),
  childrenBySpawn: new Map(),
  failedSpawns: new Set(),
  initialPromptSkipped: new Set(),
  thinking: new Map(),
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

const spawnMetadataChanged = (prev: SpawnRecord | undefined, next: SpawnRecord): boolean => {
  if (prev === undefined) return true;
  return (
    prev.title !== next.title ||
    prev.subtitle !== next.subtitle ||
    prev.model !== next.model ||
    prev.effort !== next.effort ||
    prev.prompt !== next.prompt ||
    prev.status !== next.status
  );
};

const bindSpawnChildren = (
  spawnByChildThread: ReadonlyMap<string, SpawnRecord>,
  childrenBySpawn: ReadonlyMap<string, ReadonlySet<string>>,
  spawn: SpawnRecord,
  children: ReadonlyArray<string>,
): {
  readonly spawnByChildThread: ReadonlyMap<string, SpawnRecord>;
  readonly childrenBySpawn: ReadonlyMap<string, ReadonlySet<string>>;
  readonly allChildren: ReadonlyArray<string>;
} => {
  const merged = new Set(childrenBySpawn.get(spawn.id));
  for (const child of children) merged.add(child);
  const allChildren = [...merged];
  if (allChildren.length === 0) {
    return { spawnByChildThread, childrenBySpawn, allChildren };
  }
  const nextSpawnByChild = new Map(spawnByChildThread);
  for (const child of allChildren) nextSpawnByChild.set(child, spawn);
  const nextChildrenBySpawn = new Map(childrenBySpawn).set(spawn.id, merged);
  return {
    spawnByChildThread: nextSpawnByChild,
    childrenBySpawn: nextChildrenBySpawn,
    allChildren,
  };
};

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

const setSubagent = (state: TurnState, threadId: string, busy: boolean): TurnState => ({
  ...state,
  subagents: new Map(state.subagents).set(threadId, busy),
});

const settleChildThread = (state: TurnState, childThreadId: string, failed: boolean): Step => {
  const nextState = setSubagent(state, childThreadId, false);
  const childSpawn = nextState.spawnByChildThread.get(childThreadId);
  if (!childSpawn) return [nextState, []];

  const failedSpawns = failed
    ? new Set([...nextState.failedSpawns, childSpawn.id])
    : nextState.failedSpawns;
  const siblings = nextState.childrenBySpawn.get(childSpawn.id);
  const stillBusy =
    siblings !== undefined &&
    [...siblings].some((sibling) => nextState.subagents.get(sibling) === true);

  if (stillBusy) {
    return [{ ...nextState, failedSpawns }, []];
  }

  const spawnByChildThread = new Map(nextState.spawnByChildThread);
  if (siblings) {
    for (const sibling of siblings) spawnByChildThread.delete(sibling);
  } else {
    spawnByChildThread.delete(childThreadId);
  }
  const childrenBySpawn = new Map(nextState.childrenBySpawn);
  childrenBySpawn.delete(childSpawn.id);
  const nextFailedSpawns = new Set(failedSpawns);
  const spawnFailed = nextFailedSpawns.delete(childSpawn.id);
  const settled: SpawnRecord = {
    ...childSpawn,
    status: spawnFailed ? 'failed' : 'completed',
    endedAt: Date.now(),
  };
  const spawnByItemId = new Map(nextState.spawnByItemId);
  for (const [itemId, tracked] of spawnByItemId) {
    if (tracked.id === childSpawn.id) {
      spawnByItemId.set(itemId, settled);
    }
  }

  return [
    {
      ...nextState,
      spawnByItemId,
      spawnByChildThread,
      childrenBySpawn,
      failedSpawns: nextFailedSpawns,
    },
    [{ _tag: 'SpawnUpserted', spawn: settled }],
  ];
};

const onItem = (
  state: TurnState,
  threadId: string,
  turnId: string | undefined,
  item: Item,
  completed: boolean,
): Step => {
  if (item.type === 'userMessage') {
    if (threadId === state.mainThreadId) return consumedOf(state, threadId, item);
    if (!completed) return [state, []];
    const text = promptText(item);
    if (text === '') return [state, []];
    const childSpawn = state.spawnByChildThread.get(threadId);
    if (
      childSpawn?.prompt &&
      !state.initialPromptSkipped.has(threadId) &&
      childSpawn.prompt.trim() === text.trim()
    ) {
      return [
        {
          ...state,
          initialPromptSkipped: new Set([...state.initialPromptSkipped, threadId]),
        },
        [],
      ];
    }
    return [
      state,
      [entry({ _tag: 'prompt', parentToolUseId: parentOf(state, threadId), text, isMeta: false })],
    ];
  }
  const next = noteSpawn(state, item);
  const parent = parentOf(next, threadId);
  if (item.type === 'reasoning') {
    const summary = reasoningSummary(item);
    const sentSummary = next.thinking.get(threadId);
    if (!completed) {
      if (sentSummary !== undefined && (summary.length === 0 || sentSummary)) {
        return [next, []];
      }
      const thinking = new Map(next.thinking).set(threadId, summary.length > 0);
      return [{ ...next, thinking }, [entry(thinkingEntry(item, parent))]];
    }
    if (summary.length > 0 && sentSummary !== true) {
      const thinking = new Map(next.thinking).set(threadId, true);
      return [{ ...next, thinking }, [entry(thinkingEntry(item, parent))]];
    }
    return [next, []];
  }
  if (item.type === 'subAgentActivity' && !isToolItem(item)) {
    if (
      completed &&
      item.agentThreadId &&
      (item.kind === 'completed' || item.kind === 'interrupted' || item.kind === 'failed')
    ) {
      return settleChildThread(
        next,
        item.agentThreadId,
        item.kind === 'interrupted' || item.kind === 'failed',
      );
    }
    return [next, []];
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
    const bound =
      mapped.spawn !== null
        ? bindSpawnChildren(
            next.spawnByChildThread,
            next.childrenBySpawn,
            mapped.spawn,
            spawnedThreads(item),
          )
        : {
            spawnByChildThread: next.spawnByChildThread,
            childrenBySpawn: next.childrenBySpawn,
          };
    const spawnByItemId =
      mapped.spawn !== null
        ? new Map(next.spawnByItemId).set(item.id, mapped.spawn)
        : next.spawnByItemId;
    return [
      {
        ...next,
        openCalls: new Set([...next.openCalls, item.id]),
        subagentOrdinalByTurn,
        spawnKeyByItemId,
        spawnByItemId,
        spawnByChildThread: bound.spawnByChildThread,
        childrenBySpawn: bound.childrenBySpawn,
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
  const prevSpawn = next.spawnByItemId.get(item.id);
  const mapped = toolCall(item, parent, spawnKey, prevSpawn?.startedAt);
  let spawnByItemId = next.spawnByItemId;
  let spawnByChildThread = next.spawnByChildThread;
  let childrenBySpawn = next.childrenBySpawn;
  let failedSpawns = next.failedSpawns;
  if (!shown) {
    outputs.push(entry(mapped.entry));
  }
  if (mapped.spawn) {
    const bound = bindSpawnChildren(
      spawnByChildThread,
      childrenBySpawn,
      mapped.spawn,
      spawnedThreads(item),
    );
    const hasBusyChild = bound.allChildren.some((child) => next.subagents.get(child) === true);
    const failed = item.status === 'failed' || item.status === 'declined';
    if (hasBusyChild && !failed) {
      spawnByChildThread = bound.spawnByChildThread;
      childrenBySpawn = bound.childrenBySpawn;
      spawnByItemId = new Map(spawnByItemId).set(item.id, mapped.spawn);
      if (!shown || spawnMetadataChanged(prevSpawn, mapped.spawn)) {
        outputs.push({ _tag: 'SpawnUpserted', spawn: mapped.spawn });
      }
    } else {
      const nextSpawnByChild = new Map(spawnByChildThread);
      for (const child of bound.allChildren) nextSpawnByChild.delete(child);
      spawnByChildThread = nextSpawnByChild;
      const nextChildrenBySpawn = new Map(childrenBySpawn);
      nextChildrenBySpawn.delete(mapped.spawn.id);
      childrenBySpawn = nextChildrenBySpawn;
      const nextFailedSpawns = new Set(failedSpawns);
      const childFailed = nextFailedSpawns.delete(mapped.spawn.id);
      failedSpawns = nextFailedSpawns;
      const settledSpawn: SpawnRecord =
        prevSpawn !== undefined && prevSpawn.status !== 'running'
          ? {
              ...mapped.spawn,
              status:
                prevSpawn.status === 'failed' || failed || childFailed
                  ? 'failed'
                  : prevSpawn.status,
              endedAt: prevSpawn.endedAt ?? Date.now(),
            }
          : {
              ...mapped.spawn,
              status: failed || childFailed ? 'failed' : 'completed',
              endedAt: Date.now(),
            };
      spawnByItemId = new Map(spawnByItemId).set(item.id, settledSpawn);
      if (
        prevSpawn === undefined ||
        prevSpawn.status === 'running' ||
        spawnMetadataChanged(prevSpawn, settledSpawn)
      ) {
        outputs.push({
          _tag: 'SpawnUpserted',
          spawn: settledSpawn,
        });
      }
    }
  }
  outputs.push(entry(toolResult(item, parent)));
  return [
    {
      ...next,
      openCalls,
      subagentOrdinalByTurn,
      spawnKeyByItemId,
      spawnByItemId,
      spawnByChildThread,
      childrenBySpawn,
      failedSpawns,
    },
    outputs,
  ];
};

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
      return settleChildThread(
        state,
        frame.threadId,
        frame.status === 'failed' || frame.status === 'interrupted',
      );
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
        planChecklistEntries(frame.explanation, frame.plan, parentOf(state, frame.threadId)).map(
          entry,
        ),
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
  const thinking = new Map(state.thinking);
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
