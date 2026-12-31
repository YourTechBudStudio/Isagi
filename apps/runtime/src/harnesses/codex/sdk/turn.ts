/**
 * The turn tracker: `codex app-server` notifications in, `LiveSdkEvent`s out. Pure.
 */
import {
  beginWork,
  boundTail,
  buildBackgroundBreakdown,
  COMPACTION_NOTICE_CODES,
  endWork,
  maxSpawnOutputBytes,
  resumeWork,
  type CompactionEntry,
  type ContextGroup,
  type LiveSdkEntry,
  type LiveSdkEvent,
  type SpawnRecord,
} from '../../drivers/sdk/index.js';
import { frameOf, type Frame, type Item, type Notification } from './protocol.js';
import {
  backgroundShellSpawn,
  codexSubagentSpawnKey,
  commandFailed,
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
  type CodexSubagentHydration,
} from './transcript.js';

interface OpenCommand {
  readonly item: Item;
  readonly threadId: string;
  readonly parentToolUseId: string | null;
  readonly startedAt: number;
  readonly outputTail: string;
}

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
  /** Open `commandExecution` items that have not yet completed or been promoted to background shells. */
  readonly openCommands: ReadonlyMap<string, OpenCommand>;
  /** Running background shell spawns promoted from `openCommands`, keyed by `item.id`. */
  readonly shellSpawns: ReadonlyMap<string, SpawnRecord>;
  readonly lastEmittedBgShellCount: number;
  readonly consumed: ReadonlySet<string>;
  readonly resetsAt: number | undefined;
  readonly compacting: boolean;
  readonly allowBaselineCapture: boolean;
  readonly firstRealInputTokens: number | null;
  readonly lastEstimatedAfter: number | null;
  readonly pendingCompactionEstimate: CompactionEntry | null;
}

export const initialTurnState = (
  mainThreadId: string,
  hydration?: CodexSubagentHydration,
  options?: { readonly isNewThread?: boolean },
): TurnState => ({
  mainThreadId,
  activeTurnId: null,
  mainIdle: true,
  turnCompleted: false,
  settled: false,
  subagents: new Map(),
  spawnedBy: hydration ? new Map(hydration.spawnedBy) : new Map(),
  subagentOrdinalByTurn: new Map(),
  spawnKeyByItemId: new Map(),
  spawnByItemId: hydration ? new Map(hydration.spawnByItemId) : new Map(),
  spawnByChildThread: hydration ? new Map(hydration.spawnByChildThread) : new Map(),
  childrenBySpawn: hydration
    ? new Map(
        [...hydration.childrenBySpawn].map(([spawnId, children]) => [spawnId, new Set(children)]),
      )
    : new Map(),
  failedSpawns: new Set(),
  initialPromptSkipped: hydration ? new Set(hydration.initialPromptSkipped) : new Set(),
  thinking: new Map(),
  openCalls: new Set(),
  openCommands: new Map(),
  shellSpawns: new Map(),
  lastEmittedBgShellCount: 0,
  consumed: new Set(),
  resetsAt: undefined,
  compacting: false,
  allowBaselineCapture: options?.isNewThread ?? true,
  firstRealInputTokens: null,
  lastEstimatedAfter: null,
  pendingCompactionEstimate: null,
});

function codexContextGroups(
  usedTokens: number,
  firstRealInputTokens: number | null,
): { readonly items: readonly ContextGroup[]; readonly estimated: true } | null {
  if (usedTokens <= 0 || firstRealInputTokens === null || firstRealInputTokens <= 0) return null;
  if (usedTokens <= firstRealInputTokens) {
    return { items: [{ kind: 'fixed', tokens: usedTokens }], estimated: true };
  }
  return {
    items: [
      { kind: 'fixed', tokens: firstRealInputTokens },
      { kind: 'conversation', tokens: usedTokens - firstRealInputTokens },
    ],
    estimated: true,
  };
}

export type TrackerOutput =
  | LiveSdkEvent
  /** A main-thread turn completed: a held message may be sent again. */
  | { readonly _tag: 'MainTurnCompleted' };

type Step = readonly [TurnState, ReadonlyArray<TrackerOutput>];

const entry = (value: LiveSdkEntry): TrackerOutput => ({ _tag: 'Entry', entry: value });

const parentOf = (state: TurnState, threadId: string): string | null =>
  threadId === state.mainThreadId ? null : (state.spawnedBy.get(threadId) ?? threadId);

const promoteOpenCommands = (state: TurnState, predicate: (cmd: OpenCommand) => boolean): Step => {
  if (state.openCommands.size === 0) return [state, []];
  let openCommands: Map<string, OpenCommand> | null = null;
  let shellSpawns: Map<string, SpawnRecord> | null = null;
  const outputs: TrackerOutput[] = [];
  for (const [id, cmd] of state.openCommands) {
    if (!predicate(cmd)) continue;
    openCommands ??= new Map(state.openCommands);
    openCommands.delete(id);
    shellSpawns ??= new Map(state.shellSpawns);
    const spawn = backgroundShellSpawn(
      cmd.item,
      cmd.parentToolUseId,
      'running',
      beginWork(cmd.startedAt),
      cmd.outputTail,
    );
    shellSpawns.set(id, spawn);
    outputs.push({ _tag: 'SpawnUpserted', spawn });
  }
  if (openCommands === null || shellSpawns === null) return [state, []];
  return [{ ...state, openCommands, shellSpawns }, outputs];
};

const dropOpenCommandsForThread = (state: TurnState, threadId: string): TurnState => {
  if (state.openCommands.size === 0) return state;
  let openCommands: Map<string, OpenCommand> | null = null;
  for (const [id, cmd] of state.openCommands) {
    if (cmd.threadId !== threadId) continue;
    openCommands ??= new Map(state.openCommands);
    openCommands.delete(id);
  }
  return openCommands === null ? state : { ...state, openCommands };
};

const withBackgroundTasks = ([state, outputs]: Step): Step => {
  const count = state.shellSpawns.size;
  if (count === state.lastEmittedBgShellCount) return [state, outputs];
  const byKind = buildBackgroundBreakdown({ shell: count });
  return [
    { ...state, lastEmittedBgShellCount: count },
    [
      ...outputs,
      {
        _tag: 'BackgroundTasks',
        count,
        ...(byKind !== undefined ? { byKind } : {}),
      },
    ],
  ];
};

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

const replaceSpawn = (
  state: Pick<TurnState, 'spawnByChildThread' | 'childrenBySpawn' | 'spawnByItemId'>,
  spawn: SpawnRecord,
  fallbackChildThreadId?: string,
): Pick<TurnState, 'spawnByChildThread' | 'spawnByItemId'> => {
  const siblings = state.childrenBySpawn.get(spawn.id);
  const spawnByChildThread = new Map(state.spawnByChildThread);
  if (siblings) {
    for (const sibling of siblings) spawnByChildThread.set(sibling, spawn);
  } else if (fallbackChildThreadId !== undefined) {
    spawnByChildThread.set(fallbackChildThreadId, spawn);
  }
  const spawnByItemId = new Map(state.spawnByItemId);
  for (const [itemId, tracked] of spawnByItemId) {
    if (tracked.id === spawn.id) {
      spawnByItemId.set(itemId, spawn);
    }
  }
  return { spawnByChildThread, spawnByItemId };
};

const settleChildThread = (state: TurnState, childThreadId: string, failed: boolean): Step => {
  const nextState = setSubagent(state, childThreadId, false);
  const childSpawn = nextState.spawnByChildThread.get(childThreadId);
  if (!childSpawn || childSpawn.status !== 'running') return [nextState, []];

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

  const nextFailedSpawns = new Set(failedSpawns);
  const spawnFailed = nextFailedSpawns.delete(childSpawn.id);
  const settled: SpawnRecord = {
    ...childSpawn,
    status: spawnFailed ? 'failed' : 'completed',
    stretches: endWork(childSpawn.stretches, Date.now()),
  };

  return [
    {
      ...nextState,
      ...replaceSpawn(nextState, settled, childThreadId),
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
    const [promoted, promoOutputs] = promoteOpenCommands(next, (cmd) => cmd.threadId === threadId);
    const summary = reasoningSummary(item);
    const sentSummary = promoted.thinking.get(threadId);
    if (!completed) {
      if (sentSummary !== undefined && (summary.length === 0 || sentSummary)) {
        return [promoted, promoOutputs];
      }
      const thinking = new Map(promoted.thinking).set(threadId, summary.length > 0);
      return [{ ...promoted, thinking }, [...promoOutputs, entry(thinkingEntry(item, parent))]];
    }
    if (summary.length > 0 && sentSummary !== true) {
      const thinking = new Map(promoted.thinking).set(threadId, true);
      return [{ ...promoted, thinking }, [...promoOutputs, entry(thinkingEntry(item, parent))]];
    }
    return [promoted, promoOutputs];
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
    if (item.type === 'contextCompaction' && parent === null) {
      if (!completed) {
        return [
          { ...next, compacting: true, lastEstimatedAfter: null },
          [{ _tag: 'CompactionState', compacting: true }],
        ];
      }
      const entries = completedEntries(item, parent, false);
      const estimatedAfter = next.lastEstimatedAfter;
      let pendingCompactionEstimate = next.pendingCompactionEstimate;
      const enrichedEntries = entries.map((e): LiveSdkEntry => {
        if (e._tag !== 'compaction') return e;
        const afterGroups =
          estimatedAfter !== null
            ? codexContextGroups(estimatedAfter, next.firstRealInputTokens)
            : null;
        const withAfter: CompactionEntry =
          estimatedAfter !== null
            ? {
                ...e,
                after: {
                  tokens: estimatedAfter,
                  estimated: true,
                  groups: afterGroups !== null ? [...afterGroups.items] : null,
                },
              }
            : e;
        pendingCompactionEstimate = withAfter;
        return withAfter;
      });
      return [
        {
          ...next,
          compacting: false,
          lastEstimatedAfter: null,
          pendingCompactionEstimate,
        },
        [{ _tag: 'CompactionState', compacting: false }, ...enrichedEntries.map(entry)],
      ];
    }
    if (item.type === 'agentMessage') {
      const [promoted, promoOutputs] = promoteOpenCommands(
        next,
        (cmd) => cmd.threadId === threadId,
      );
      return [
        promoted,
        [...promoOutputs, ...(completed ? completedEntries(item, parent, false).map(entry) : [])],
      ];
    }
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
    const startedAt = Date.now();
    const mapped = toolCall(item, parent, startedAt, spawnKey);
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
    const openCommands =
      item.type === 'commandExecution' && !next.shellSpawns.has(item.id)
        ? new Map(next.openCommands).set(item.id, {
            item,
            threadId,
            parentToolUseId: parent,
            startedAt,
            outputTail: '',
          })
        : next.openCommands;
    return [
      {
        ...next,
        openCalls: new Set([...next.openCalls, item.id]),
        openCommands,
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
  let openCommands = next.openCommands;
  if (openCommands.has(item.id)) {
    const nextOpenCommands = new Map(openCommands);
    nextOpenCommands.delete(item.id);
    openCommands = nextOpenCommands;
  }
  let shellSpawns = next.shellSpawns;
  const outputs: TrackerOutput[] = [];
  const prevSpawn = next.spawnByItemId.get(item.id);
  const nowMs = Date.now();
  const called = toolCall(item, parent, prevSpawn?.stretches[0]?.startedAt ?? nowMs, spawnKey);
  const mapped =
    prevSpawn !== undefined && called.spawn !== null
      ? { ...called, spawn: { ...called.spawn, stretches: prevSpawn.stretches } }
      : called;
  let spawnByItemId = next.spawnByItemId;
  let spawnByChildThread = next.spawnByChildThread;
  let childrenBySpawn = next.childrenBySpawn;
  let failedSpawns = next.failedSpawns;
  if (!shown) {
    outputs.push(entry(mapped.entry));
  }
  if (item.type === 'commandExecution') {
    const prevShell = shellSpawns.get(item.id);
    if (prevShell !== undefined) {
      const nextShellSpawns = new Map(shellSpawns);
      nextShellSpawns.delete(item.id);
      shellSpawns = nextShellSpawns;
      const settledShell = backgroundShellSpawn(
        item,
        parent,
        commandFailed(item) ? 'failed' : 'completed',
        endWork(prevShell.stretches, nowMs),
        item.aggregatedOutput ?? prevShell.outputTail ?? '',
      );
      outputs.push({ _tag: 'SpawnUpserted', spawn: settledShell });
    }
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
      const nextFailedSpawns = new Set(failedSpawns);
      const childFailed = nextFailedSpawns.delete(mapped.spawn.id);
      failedSpawns = nextFailedSpawns;
      // A call only seen finished has no start to count from.
      const begun = prevSpawn === undefined ? beginWork(null) : prevSpawn.stretches;
      const stretches = endWork(begun, nowMs);
      const settledSpawn: SpawnRecord =
        prevSpawn !== undefined && prevSpawn.status !== 'running'
          ? {
              ...mapped.spawn,
              status:
                prevSpawn.status === 'failed' || failed || childFailed
                  ? 'failed'
                  : prevSpawn.status,
              stretches,
            }
          : {
              ...mapped.spawn,
              status: failed || childFailed ? 'failed' : 'completed',
              stretches,
            };
      const replaced = replaceSpawn(
        {
          spawnByChildThread: bound.spawnByChildThread,
          childrenBySpawn: bound.childrenBySpawn,
          spawnByItemId: new Map(spawnByItemId).set(item.id, settledSpawn),
        },
        settledSpawn,
      );
      spawnByChildThread = replaced.spawnByChildThread;
      childrenBySpawn = bound.childrenBySpawn;
      spawnByItemId = replaced.spawnByItemId;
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
  // A call first seen as it completes has no observed start, so only its own measurement can time it.
  outputs.push(entry(toolResult(item, parent, nowMs, shown ? null : (item.durationMs ?? null))));
  return [
    {
      ...next,
      openCalls,
      openCommands,
      shellSpawns,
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
    case 'TurnStarted': {
      if (main) {
        return [
          {
            ...state,
            activeTurnId: frame.turnId ?? state.activeTurnId,
            turnCompleted: false,
            settled: false,
          },
          [],
        ];
      }
      const busyState: TurnState = { ...setSubagent(state, frame.threadId, true), settled: false };
      const existingSpawn = busyState.spawnByChildThread.get(frame.threadId);
      if (existingSpawn === undefined || existingSpawn.status === 'running') {
        return [busyState, []];
      }
      const revived: SpawnRecord = {
        ...existingSpawn,
        status: 'running',
        stretches: resumeWork(existingSpawn.stretches, Date.now()),
      };
      let failedSpawns = busyState.failedSpawns;
      if (failedSpawns.has(existingSpawn.id)) {
        const nextFailed = new Set(failedSpawns);
        nextFailed.delete(existingSpawn.id);
        failedSpawns = nextFailed;
      }
      return [
        {
          ...busyState,
          ...replaceSpawn(busyState, revived, frame.threadId),
          failedSpawns,
        },
        [{ _tag: 'SpawnUpserted', spawn: revived }],
      ];
    }
    case 'TurnCompleted': {
      const [afterCmds, promoOutputs] =
        frame.status === 'completed'
          ? promoteOpenCommands(state, (cmd) => cmd.threadId === frame.threadId)
          : [dropOpenCommandsForThread(state, frame.threadId), [] as ReadonlyArray<TrackerOutput>];
      if (main) {
        const compactionCloseOutputs: TrackerOutput[] = [];
        if (afterCmds.compacting) {
          compactionCloseOutputs.push({ _tag: 'CompactionState', compacting: false });
          if (frame.status === 'interrupted') {
            compactionCloseOutputs.push({
              _tag: 'Notice',
              tone: 'info',
              code: COMPACTION_NOTICE_CODES.interrupted,
              text: '',
              at: Date.now(),
            });
          } else if (frame.status === 'failed') {
            compactionCloseOutputs.push({
              _tag: 'Notice',
              tone: 'warn',
              code: COMPACTION_NOTICE_CODES.failed,
              text: '',
              at: Date.now(),
            });
          }
        }
        return [
          {
            ...afterCmds,
            turnCompleted: true,
            activeTurnId: null,
            compacting: false,
            lastEstimatedAfter: null,
          },
          [
            ...promoOutputs,
            ...compactionCloseOutputs,
            entry(turnEnd(frame.status, frame.errorInfo, afterCmds.resetsAt)),
            { _tag: 'MainTurnCompleted' },
          ],
        ];
      }
      const [settledState, settledOutputs] = settleChildThread(
        afterCmds,
        frame.threadId,
        frame.status === 'failed' || frame.status === 'interrupted',
      );
      return [settledState, [...promoOutputs, ...settledOutputs]];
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
    case 'AgentMessageDelta': {
      const [promoted, promoOutputs] = promoteOpenCommands(
        state,
        (cmd) => cmd.threadId === frame.threadId,
      );
      return [
        promoted,
        [
          ...promoOutputs,
          {
            _tag: 'TextDelta',
            parentToolUseId: parentOf(promoted, frame.threadId),
            delta: frame.delta,
          },
        ],
      ];
    }
    case 'CommandTerminalInteraction':
      return promoteOpenCommands(state, (cmd) => cmd.item.id === frame.itemId);
    case 'CommandOutputDelta': {
      const outputs: TrackerOutput[] = [
        {
          _tag: 'ToolOutputDelta',
          toolUseId: frame.itemId,
          stream: 'stdout',
          delta: frame.delta,
        },
      ];
      const openCmd = state.openCommands.get(frame.itemId);
      if (openCmd !== undefined) {
        const nextOpenCommands = new Map(state.openCommands).set(frame.itemId, {
          ...openCmd,
          outputTail: boundTail(`${openCmd.outputTail}${frame.delta}`, maxSpawnOutputBytes),
        });
        return [{ ...state, openCommands: nextOpenCommands }, outputs];
      }
      const shell = state.shellSpawns.get(frame.itemId);
      if (shell !== undefined) {
        const nextShell: SpawnRecord = {
          ...shell,
          outputTail: boundTail(`${shell.outputTail ?? ''}${frame.delta}`, maxSpawnOutputBytes),
        };
        const nextShellSpawns = new Map(state.shellSpawns).set(frame.itemId, nextShell);
        outputs.push({ _tag: 'SpawnOutputDelta', spawnId: shell.id, delta: frame.delta });
        return [{ ...state, shellSpawns: nextShellSpawns }, outputs];
      }
      return [state, outputs];
    }
    case 'TokenUsageUpdated': {
      if (!main) return [state, []];
      const isEstimate =
        frame.usedTokens > 0 && (frame.inputTokens ?? 0) === 0 && (frame.outputTokens ?? 0) === 0;
      const usedTokens = frame.usedTokens > 0 ? frame.usedTokens : null;
      const inputTokens =
        frame.inputTokens !== null && frame.inputTokens > 0 ? frame.inputTokens : null;
      const nextFirstRealInput =
        state.allowBaselineCapture &&
        !isEstimate &&
        inputTokens !== null &&
        state.firstRealInputTokens === null
          ? inputTokens
          : state.firstRealInputTokens;
      const groups =
        usedTokens !== null ? codexContextGroups(usedTokens, nextFirstRealInput) : null;
      const outputs: TrackerOutput[] = [
        {
          _tag: 'ContextUpdated',
          context: {
            usedTokens,
            estimated: isEstimate,
            maxTokens: frame.maxTokens,
            percentage:
              usedTokens !== null && frame.maxTokens > 0
                ? Math.min(100, Math.round((usedTokens / frame.maxTokens) * 1000) / 10)
                : null,
            groups,
            autoCompactAtTokens: null,
            mayCompactSooner: false,
            inputTokens: isEstimate ? null : frame.inputTokens,
            cachedTokens: isEstimate ? null : frame.cachedTokens,
            outputTokens: isEstimate ? null : frame.outputTokens,
          },
          sessionCostUsd: null,
          cacheHitRate: isEstimate ? null : frame.cacheHitRate,
        },
      ];
      let nextPendingEstimate = state.pendingCompactionEstimate;
      if (!isEstimate && usedTokens !== null && nextPendingEstimate !== null) {
        outputs.push({
          _tag: 'CompactionUpdated',
          compaction: {
            ...nextPendingEstimate,
            after: {
              tokens: usedTokens,
              estimated: false,
              groups: groups !== null ? [...groups.items] : null,
            },
          },
        });
        nextPendingEstimate = null;
      }
      return [
        {
          ...state,
          firstRealInputTokens: nextFirstRealInput,
          lastEstimatedAfter:
            isEstimate && state.compacting && usedTokens !== null
              ? usedTokens
              : state.lastEstimatedAfter,
          pendingCompactionEstimate: nextPendingEstimate,
        },
        outputs,
      ];
    }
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
  const [next, outputs] = withBackgroundTasks(endStretch(frame, onFrame(state, frame)));
  const entries = outputs.some((output) => output._tag === 'Entry');
  if (next.settled) return [next, entries ? [...outputs, { _tag: 'Settled' }] : outputs];
  if (next.turnCompleted && next.mainIdle && !busySubagent(next)) {
    return [{ ...next, settled: true }, [...outputs, { _tag: 'Settled' }]];
  }
  return [next, outputs];
};
