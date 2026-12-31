/**
 * Pure Pi SDK turn reducer (`program-design.md` §3.6, §4.1, §4.3).
 *
 * Plain TypeScript (ADR 0011). Owns streaming deltas, compaction/retry status entries, live
 * Context Ring updates, passive `pi-subagents` async tracking with `3_500 ms` grace hold,
 * `subagent-notify` fallback, atomic `InterruptRequested`, and the `finalSettledEmitted` guard
 * ensuring no root `Entry` is ever emitted after a turn's final `Settled`.
 */
import type { Deferred } from 'effect';

import {
  classifyStreamingToolCall,
  classifyToolCall,
  extractToolResultDetail,
} from '../../drivers/sdk/classifier.js';
import type {
  BackgroundTaskBreakdown,
  CompactionEntry,
  CompactionTrigger,
  LiveSdkSourceEvent,
  LiveSdkTurnOutcome,
  SessionContextUsage,
  SessionTokens,
  SessionUsageTotals,
  SpawnRecord,
  ToolCategory,
} from '../../drivers/sdk/contract.js';
import { endWork } from '../../drivers/sdk/job-stretches.js';
import {
  backgroundBreakdownEqual,
  boundStart,
  buildBackgroundBreakdown,
  commandRejectionEvents,
  COMPACTION_NOTICE_CODES,
} from '../../drivers/sdk/shared.js';
import {
  contextFromPiSessionStats,
  contextFromPiUsage,
  type PiMessagesEstimate,
  type PiSessionStats,
} from './capabilities.js';
import type { PiEntry } from './hydrate.js';
import { asFiniteNumber as asNumber, asRecord, asString, extractTextFromContent } from './json.js';
import type { PiRpcEvent } from './rpc.js';
import {
  isPiAsyncRunActiveState,
  mapPiRunStateToSpawnStatus,
  parseAsyncStatusSnapshot,
  PI_SUBAGENT_ASYNC_WIDGET_KEY,
  PI_SUBAGENTS_SETTLE_GRACE_MS,
  projectAsyncRunToSpawn,
  projectForegroundSubagentResult,
  toolEndIndicatesPiSubagents,
  widgetIndicatesPiSubagents,
  type ForegroundSubagentProjection,
} from './subagents.js';

export type PiInterruptDecision = 'active_execution' | 'released_hold' | 'idle';

export interface PiCompactionMatch {
  readonly firstKeptEntryId: string | null;
  readonly tokensBefore: number | null;
  readonly summary: string | null;
}

export interface PendingPiCompaction {
  readonly lookupId: number;
  readonly entry: CompactionEntry;
  readonly match: PiCompactionMatch;
}

export interface PiTurnState {
  readonly sessionId: string | null;
  readonly sessionStartedEmitted: boolean;
  readonly piStreaming: boolean;
  readonly turnOpen: boolean;
  readonly manualCompactionActive: boolean;
  readonly manualCompactionOutcomeReported: boolean;
  readonly thinkingActive: boolean;
  readonly activeToolMeta: ReadonlyMap<
    string,
    {
      readonly name: string;
      readonly category: ToolCategory;
      readonly rawInput: Record<string, unknown>;
      readonly startedAt: number;
    }
  >;
  readonly streamingTools: ReadonlyMap<
    number,
    {
      readonly toolUseId: string;
      readonly name: string;
      readonly partialJson: string;
      readonly startedAt: number;
    }
  >;
  readonly lastAssistantStopReason: string | null;
  readonly lastAssistantError: string | null;
  readonly activeModelContextWindow: number;
  readonly cumulativeCostUsd: number;
  readonly sessionTokens: SessionTokens | null;
  readonly lastContext: SessionContextUsage | null;
  readonly cacheHitRate: number | null;
  readonly piSubagentsDetected: boolean;
  readonly trackedAsyncRuns: ReadonlySet<string>;
  readonly detachedAsyncIds: ReadonlySet<string>;
  readonly asyncIdToToolUseId: ReadonlyMap<string, string>;
  readonly spawns: ReadonlyMap<string, SpawnRecord>;
  readonly backgroundCount: number;
  readonly backgroundByKind: BackgroundTaskBreakdown | undefined;
  readonly graceId: number;
  readonly nextGraceId: number;
  readonly pendingUserPrompts: readonly {
    readonly cmdId: string;
    readonly eligible: boolean;
  }[];
  readonly ineligiblePromptIds: ReadonlySet<string>;
  readonly boundEntryIds: ReadonlySet<string>;
  readonly promptIdToEntryId: ReadonlyMap<string, string>;
  readonly lastSeenEntryId: string | null;
  readonly finalSettledEmitted: boolean;
  readonly compactionStartedAt: number | null;
  readonly lastEstimatedAfterTokens: number | null;
  readonly suppressNextManualCompactionEnd: boolean;
  readonly pendingCompaction: PendingPiCompaction | null;
  readonly nextCompactionLookupId: number;
  readonly heldEvents: readonly LiveSdkSourceEvent[];
}

export type PiTurnAction =
  | { readonly _tag: 'RpcEvent'; readonly event: PiRpcEvent; readonly nowMs: number }
  | {
      readonly _tag: 'PromptDispatched';
      readonly cmdId: string;
      readonly isSteer: boolean;
    }
  | {
      readonly _tag: 'PromptAccepted';
      readonly cmdId: string;
      readonly disposition: 'started' | 'queued' | 'handled';
      readonly nowMs: number;
    }
  | {
      readonly _tag: 'PromptRejected';
      readonly cmdId?: string | undefined;
      readonly code: string;
      readonly text: string;
      readonly nowMs: number;
    }
  | { readonly _tag: 'ManualCompactionStarted'; readonly nowMs?: number | undefined }
  | {
      readonly _tag: 'ManualCompactionFinished';
      readonly ok: boolean;
      readonly data?: unknown;
      readonly errorMessage?: string | undefined;
      readonly nowMs: number;
    }
  | {
      readonly _tag: 'CompactionEntryIdResolved';
      readonly lookupId: number;
      readonly entryId: string | null;
    }
  | {
      readonly _tag: 'StatsFetched';
      readonly stats: PiSessionStats;
      readonly messagesEstimate?: PiMessagesEstimate | null | undefined;
    }
  | {
      readonly _tag: 'EntriesFetched';
      readonly entries: readonly PiEntry[];
      readonly leafId: string | null;
      readonly since: string | null;
      readonly promptId: string | null;
    }
  | { readonly _tag: 'SubagentsDetected' }
  | {
      readonly _tag: 'SessionInfoUpdated';
      readonly sessionId: string | null;
      readonly contextWindow?: number | undefined;
    }
  | {
      readonly _tag: 'RewindCompleted';
      readonly liveSessionId: string | null;
      readonly resetSessionStarted: boolean;
      readonly promptEntryIds: ReadonlySet<string>;
      readonly lastSeenEntryId: string | null;
      readonly spawns: readonly SpawnRecord[];
      readonly piSubagentsDetected: boolean;
    }
  | { readonly _tag: 'GraceElapsed'; readonly graceId: number }
  | {
      readonly _tag: 'InterruptRequested';
      readonly reply: Deferred.Deferred<PiInterruptDecision>;
    };

export type PiTurnEffect =
  | { readonly _tag: 'StartGrace'; readonly graceId: number; readonly delayMs: number }
  | { readonly _tag: 'CancelGrace' }
  | { readonly _tag: 'FetchStats' }
  | {
      readonly _tag: 'FetchEntries';
      readonly since: string | null;
      readonly promptId: string | null;
    }
  | {
      readonly _tag: 'LookupCompactionEntryId';
      readonly lookupId: number;
      readonly match: PiCompactionMatch;
    }
  | {
      readonly _tag: 'ResolveInterrupt';
      readonly reply: Deferred.Deferred<PiInterruptDecision>;
      readonly decision: PiInterruptDecision;
    }
  | {
      readonly _tag: 'CacheForegroundTranscripts';
      readonly spawnId: string;
      readonly transcripts: ForegroundSubagentProjection['transcripts'];
    };

export interface PiTurnStepResult {
  readonly state: PiTurnState;
  readonly events: readonly LiveSdkSourceEvent[];
  readonly effects: readonly PiTurnEffect[];
}

export function createInitialPiTurnState(input: {
  readonly sessionId: string | null;
  readonly isResume: boolean;
  readonly activeModelContextWindow?: number | undefined;
  readonly initialContext?: SessionContextUsage | null | undefined;
  readonly initialSessionUsage?: SessionUsageTotals | null | undefined;
  readonly initialSpawns?: readonly SpawnRecord[] | undefined;
  readonly promptEntryIds?: ReadonlySet<string> | undefined;
  readonly lastSeenEntryId?: string | null | undefined;
  readonly piSubagentsDetected?: boolean | undefined;
}): PiTurnState {
  const spawns = new Map<string, SpawnRecord>();
  for (const spawn of input.initialSpawns ?? []) {
    spawns.set(spawn.id, spawn);
  }
  const promptIdToEntryId = new Map<string, string>();
  const boundEntryIds = new Set<string>();
  for (const entryId of input.promptEntryIds ?? []) {
    promptIdToEntryId.set(entryId, entryId);
    boundEntryIds.add(entryId);
  }
  return {
    sessionId: input.sessionId,
    sessionStartedEmitted: input.isResume,
    piStreaming: false,
    turnOpen: false,
    manualCompactionActive: false,
    manualCompactionOutcomeReported: false,
    thinkingActive: false,
    activeToolMeta: new Map(),
    streamingTools: new Map(),
    lastAssistantStopReason: null,
    lastAssistantError: null,
    activeModelContextWindow: input.activeModelContextWindow ?? 0,
    cumulativeCostUsd: input.initialSessionUsage?.costUsd ?? 0,
    sessionTokens: input.initialSessionUsage?.tokens ?? null,
    lastContext: input.initialContext ?? null,
    cacheHitRate: input.initialSessionUsage?.cacheHitRate ?? null,
    piSubagentsDetected: input.piSubagentsDetected ?? false,
    trackedAsyncRuns: new Set(),
    detachedAsyncIds: new Set(),
    asyncIdToToolUseId: new Map(),
    spawns,
    backgroundCount: 0,
    backgroundByKind: undefined,
    graceId: 0,
    nextGraceId: 1,
    pendingUserPrompts: [],
    ineligiblePromptIds: new Set(),
    boundEntryIds,
    promptIdToEntryId,
    lastSeenEntryId: input.lastSeenEntryId ?? null,
    finalSettledEmitted: false,
    compactionStartedAt: null,
    lastEstimatedAfterTokens: null,
    suppressNextManualCompactionEnd: false,
    pendingCompaction: null,
    nextCompactionLookupId: 1,
    heldEvents: [],
  };
}

function pushRootEntry(
  events: LiveSdkSourceEvent[],
  entry: Extract<LiveSdkSourceEvent, { readonly _tag: 'Entry' }>['entry'],
  settled: boolean,
): void {
  if (settled) return;
  events.push({ _tag: 'Entry', entry });
}

function classifyPiErrorOutcome(
  stopReason: string | null,
  errorMessage: string | null,
): LiveSdkTurnOutcome {
  if (stopReason === 'aborted') return 'interrupted';
  const msg = (errorMessage ?? '').toLowerCase();
  if (msg.includes('rate limit') || msg.includes('usage limit') || msg.includes('429')) {
    return 'usage_limit';
  }
  if (
    msg.includes('context') &&
    (msg.includes('length') || msg.includes('window') || msg.includes('limit'))
  ) {
    return 'api_error';
  }
  if (
    msg.includes('api') ||
    msg.includes('provider') ||
    msg.includes('overloaded') ||
    msg.includes('503')
  ) {
    return 'api_error';
  }
  return 'error';
}

function computeBackgroundUpdate(
  spawns: ReadonlyMap<string, SpawnRecord>,
  prevCount: number,
  prevByKind: BackgroundTaskBreakdown | undefined,
): {
  readonly count: number;
  readonly byKind: BackgroundTaskBreakdown | undefined;
  readonly event: LiveSdkSourceEvent | null;
} {
  let workflow = 0;
  let subagent = 0;
  let shell = 0;
  for (const spawn of spawns.values()) {
    if (spawn.status !== 'running') continue;
    if (spawn.kind === 'workflow') workflow += 1;
    else if (spawn.kind === 'subagent') subagent += 1;
    else if (spawn.kind === 'shell') shell += 1;
  }
  const count = workflow + subagent + shell;
  const byKind = buildBackgroundBreakdown({ shell, subagent, workflow });
  if (count === prevCount && backgroundBreakdownEqual(byKind, prevByKind)) {
    return { count, byKind, event: null };
  }
  return {
    count,
    byKind,
    event: {
      _tag: 'BackgroundTasks',
      count,
      ...(byKind ? { byKind } : {}),
    },
  };
}

function parseUsageFromMessage(message: Readonly<Record<string, unknown>>): {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly costTotal: number | null;
} | null {
  const usage = asRecord(message.usage);
  if (!usage) return null;
  const input = asNumber(usage.input) ?? 0;
  const output = asNumber(usage.output) ?? 0;
  const cacheRead = asNumber(usage.cacheRead) ?? 0;
  const costRec = asRecord(usage.cost);
  const costTotal = asNumber(costRec?.total) ?? asNumber(usage.cost);
  return { input, output, cacheRead, costTotal };
}

function isPiNothingToCompact(message: string): boolean {
  return /nothing to compact|already compacted/i.test(message);
}

function extractPiCompactionPayload(
  raw: unknown,
  reason: unknown,
  lookupId: number,
  compactionStartedAt: number | null,
  nowMs: number,
): {
  readonly entry: CompactionEntry;
  readonly match: PiCompactionMatch;
  readonly estimatedTokensAfter: number | null;
} {
  const rec = asRecord(raw);
  const firstKeptEntryId = asString(rec?.firstKeptEntryId) ?? null;
  const tokensBefore = asNumber(rec?.tokensBefore);
  const estimatedTokensAfter = asNumber(rec?.estimatedTokensAfter);
  const summary = asString(rec?.summary) ?? null;
  const trigger: CompactionTrigger | null =
    reason === 'manual'
      ? 'manual'
      : reason === 'threshold' || reason === 'overflow'
        ? 'auto'
        : null;
  const durationMs = compactionStartedAt !== null ? Math.max(0, nowMs - compactionStartedAt) : null;
  const after =
    estimatedTokensAfter !== null && estimatedTokensAfter > 0
      ? { tokens: Math.round(estimatedTokensAfter), estimated: true, groups: null }
      : null;
  return {
    entry: {
      _tag: 'compaction',
      parentToolUseId: null,
      id: `pi-compact-local-${lookupId}`,
      trigger,
      before:
        tokensBefore !== null ? { tokens: tokensBefore, estimated: false, groups: null } : null,
      after,
      durationMs,
      instructions: null,
      completedAt: nowMs,
    },
    match: { firstKeptEntryId, tokensBefore, summary },
    estimatedTokensAfter:
      estimatedTokensAfter !== null && estimatedTokensAfter > 0
        ? Math.round(estimatedTokensAfter)
        : null,
  };
}

/** Pure transition function for Pi's single-actor turn reducer. */
export function stepPiTurn(state: PiTurnState, action: PiTurnAction): PiTurnStepResult {
  if (action._tag === 'CompactionEntryIdResolved') {
    const pending = state.pendingCompaction;
    if (pending === null || pending.lookupId !== action.lookupId) {
      return { state, events: [], effects: [] };
    }
    const finalEntry: CompactionEntry = {
      ...pending.entry,
      id: action.entryId ?? pending.entry.id,
    };
    return {
      state: {
        ...state,
        pendingCompaction: null,
        heldEvents: [],
      },
      events: [{ _tag: 'Entry', entry: finalEntry }, ...state.heldEvents],
      effects: [],
    };
  }

  const prevLookupId = state.pendingCompaction !== null ? state.pendingCompaction.lookupId : null;
  const inner = stepPiTurnInner(state, action);
  const nextHoldingSame =
    prevLookupId !== null &&
    inner.state.pendingCompaction !== null &&
    inner.state.pendingCompaction.lookupId === prevLookupId;
  if (nextHoldingSame && inner.events.length > 0) {
    return {
      state: {
        ...inner.state,
        heldEvents: [...inner.state.heldEvents, ...inner.events],
      },
      events: [],
      effects: inner.effects,
    };
  }
  return inner;
}

function stepPiTurnInner(
  state: PiTurnState,
  action: Exclude<PiTurnAction, { readonly _tag: 'CompactionEntryIdResolved' }>,
): PiTurnStepResult {
  const events: LiveSdkSourceEvent[] = [];
  const effects: PiTurnEffect[] = [];

  switch (action._tag) {
    case 'SubagentsDetected':
      return {
        state: state.piSubagentsDetected ? state : { ...state, piSubagentsDetected: true },
        events,
        effects,
      };

    case 'SessionInfoUpdated': {
      return {
        state: {
          ...state,
          sessionId: action.sessionId ?? state.sessionId,
          activeModelContextWindow:
            action.contextWindow !== undefined && action.contextWindow > 0
              ? action.contextWindow
              : state.activeModelContextWindow,
        },
        events,
        effects,
      };
    }

    case 'RewindCompleted': {
      const spawns = new Map<string, SpawnRecord>();
      for (const spawn of action.spawns) {
        spawns.set(spawn.id, spawn);
      }
      const promptIdToEntryId = new Map<string, string>();
      const boundEntryIds = new Set<string>();
      for (const entryId of action.promptEntryIds) {
        promptIdToEntryId.set(entryId, entryId);
        boundEntryIds.add(entryId);
      }
      if (state.graceId !== 0) {
        effects.push({ _tag: 'CancelGrace' });
      }
      return {
        state: {
          ...state,
          sessionId: action.liveSessionId,
          sessionStartedEmitted: action.resetSessionStarted ? false : state.sessionStartedEmitted,
          piStreaming: false,
          turnOpen: false,
          thinkingActive: false,
          activeToolMeta: new Map(),
          streamingTools: new Map(),
          lastAssistantStopReason: null,
          lastAssistantError: null,
          piSubagentsDetected: action.piSubagentsDetected,
          trackedAsyncRuns: new Set(),
          detachedAsyncIds: new Set(),
          asyncIdToToolUseId: new Map(),
          spawns,
          backgroundCount: 0,
          backgroundByKind: undefined,
          graceId: 0,
          pendingUserPrompts: [],
          ineligiblePromptIds: new Set(),
          boundEntryIds,
          promptIdToEntryId,
          lastSeenEntryId: action.lastSeenEntryId,
          finalSettledEmitted: false,
        },
        events,
        effects,
      };
    }

    case 'PromptDispatched': {
      return {
        state: {
          ...state,
          pendingUserPrompts: [
            ...state.pendingUserPrompts,
            { cmdId: action.cmdId, eligible: !action.isSteer },
          ],
        },
        events,
        effects,
      };
    }

    case 'PromptAccepted': {
      let nextState = state;
      if (
        (action.disposition === 'started' || action.disposition === 'queued') &&
        !nextState.sessionStartedEmitted &&
        nextState.sessionId
      ) {
        events.push({ _tag: 'SessionStarted', sessionId: nextState.sessionId });
        nextState = { ...nextState, sessionStartedEmitted: true };
      }

      events.push({ _tag: 'Consumed', ids: [action.cmdId] });

      if (action.disposition === 'started') {
        nextState = {
          ...nextState,
          turnOpen: true,
          finalSettledEmitted: false,
        };
      } else if (action.disposition === 'queued') {
        // Steered prompts are ineligible as rewind targets even if `message_end` raced ahead.
        const nextPending = nextState.pendingUserPrompts.map((p) =>
          p.cmdId === action.cmdId ? { ...p, eligible: false } : p,
        );
        const nextIneligible = new Set(nextState.ineligiblePromptIds);
        nextIneligible.add(action.cmdId);
        let nextMap = nextState.promptIdToEntryId;
        if (nextMap.has(action.cmdId)) {
          const copy = new Map(nextMap);
          copy.delete(action.cmdId);
          nextMap = copy;
        }
        nextState = {
          ...nextState,
          turnOpen: true,
          finalSettledEmitted: false,
          pendingUserPrompts: nextPending,
          ineligiblePromptIds: nextIneligible,
          promptIdToEntryId: nextMap,
        };
      } else {
        // `disposition === 'handled'`: never emits `SessionStarted` on Fresh, and emits no user `message_end`.
        const nextPending = nextState.pendingUserPrompts.filter((p) => p.cmdId !== action.cmdId);
        nextState = { ...nextState, pendingUserPrompts: nextPending };
        if (!nextState.turnOpen && !nextState.piStreaming) {
          events.push({ _tag: 'Settled' });
          nextState = { ...nextState, finalSettledEmitted: true };
        }
      }

      return { state: nextState, events, effects };
    }

    case 'PromptRejected': {
      const nextPending = action.cmdId
        ? state.pendingUserPrompts.filter((p) => p.cmdId !== action.cmdId)
        : state.pendingUserPrompts;
      const rejection = commandRejectionEvents({
        turnRunning: state.turnOpen || state.piStreaming,
        code: action.code,
        text: action.text,
        at: action.nowMs,
      });
      for (const ev of rejection) {
        events.push(ev);
      }
      const settled = rejection.some((ev) => ev._tag === 'Settled');
      return {
        state: settled
          ? {
              ...state,
              pendingUserPrompts: nextPending,
              turnOpen: false,
              finalSettledEmitted: true,
            }
          : { ...state, pendingUserPrompts: nextPending },
        events,
        effects,
      };
    }

    case 'ManualCompactionStarted': {
      events.push({ _tag: 'CompactionState', compacting: true });
      return {
        state: {
          ...state,
          manualCompactionActive: true,
          manualCompactionOutcomeReported: false,
          suppressNextManualCompactionEnd: false,
          compactionStartedAt: action.nowMs ?? state.compactionStartedAt ?? Date.now(),
          finalSettledEmitted: false,
        },
        events,
        effects,
      };
    }

    case 'ManualCompactionFinished': {
      if (!state.manualCompactionActive) {
        return { state, events, effects };
      }
      let nextPendingCompaction = state.pendingCompaction;
      let nextLookupId = state.nextCompactionLookupId;
      let nextHeldEvents = state.heldEvents;
      let suppressNextManualCompactionEnd = state.suppressNextManualCompactionEnd;
      let nextEstimatedAfter = state.lastEstimatedAfterTokens;
      if (!state.manualCompactionOutcomeReported) {
        if (nextPendingCompaction !== null) {
          events.push({ _tag: 'Entry', entry: nextPendingCompaction.entry }, ...nextHeldEvents);
          nextPendingCompaction = null;
          nextHeldEvents = [];
        }
        events.push({ _tag: 'CompactionState', compacting: false });
        // Suppress any late `compaction_end` (and late `compaction_start`) for this manual run,
        // whether it succeeded, was aborted, or failed/rejected.
        suppressNextManualCompactionEnd = true;
        if (action.ok) {
          const lookupId = nextLookupId;
          nextLookupId += 1;
          const { entry, match, estimatedTokensAfter } = extractPiCompactionPayload(
            action.data,
            'manual',
            lookupId,
            state.compactionStartedAt,
            action.nowMs,
          );
          nextPendingCompaction = { lookupId, entry, match };
          nextEstimatedAfter = estimatedTokensAfter ?? nextEstimatedAfter;
          effects.push({ _tag: 'LookupCompactionEntryId', lookupId, match });
          effects.push({ _tag: 'FetchStats' });
        } else {
          const msg =
            action.errorMessage && action.errorMessage.trim().length > 0
              ? action.errorMessage.trim()
              : '';
          if (/cancel|abort/i.test(msg)) {
            events.push({
              _tag: 'Notice',
              tone: 'info',
              code: COMPACTION_NOTICE_CODES.interrupted,
              text: '',
              at: action.nowMs,
            });
            pushRootEntry(
              events,
              { _tag: 'turnEnd', parentToolUseId: null, outcome: 'interrupted' },
              state.finalSettledEmitted,
            );
          } else if (isPiNothingToCompact(msg)) {
            events.push({
              _tag: 'Notice',
              tone: 'info',
              code: COMPACTION_NOTICE_CODES.nothingToCompact,
              text: '',
              at: action.nowMs,
            });
          } else {
            events.push({
              _tag: 'Notice',
              tone: 'warn',
              code: COMPACTION_NOTICE_CODES.failed,
              text: '',
              at: action.nowMs,
            });
          }
        }
      }
      if (nextPendingCompaction !== null) {
        nextHeldEvents = [...nextHeldEvents, { _tag: 'Settled' }];
      } else {
        events.push({ _tag: 'Settled' });
      }
      return {
        state: {
          ...state,
          manualCompactionActive: false,
          manualCompactionOutcomeReported: false,
          suppressNextManualCompactionEnd,
          compactionStartedAt: null,
          lastEstimatedAfterTokens: nextEstimatedAfter,
          pendingCompaction: nextPendingCompaction,
          nextCompactionLookupId: nextLookupId,
          heldEvents: nextHeldEvents,
          finalSettledEmitted: true,
        },
        events,
        effects,
      };
    }

    case 'StatsFetched': {
      const hasRealTokens =
        action.stats.contextUsage !== null &&
        action.stats.contextUsage.tokens !== null &&
        action.stats.contextUsage.tokens > 0;
      const payload = contextFromPiSessionStats(action.stats, state.activeModelContextWindow, {
        fallbackEstimatedTokens: state.lastEstimatedAfterTokens,
        messagesEstimate: action.messagesEstimate,
      });
      if (payload) {
        events.push({
          _tag: 'ContextUpdated',
          context: payload.context,
          sessionCostUsd: payload.sessionCostUsd,
          sessionTokens: payload.sessionTokens,
          cacheHitRate: payload.cacheHitRate,
        });
      }
      return {
        state: {
          ...state,
          cumulativeCostUsd: action.stats.cost,
          sessionTokens: payload?.sessionTokens ?? state.sessionTokens,
          lastContext: payload?.context ?? state.lastContext,
          cacheHitRate: payload?.cacheHitRate ?? state.cacheHitRate,
          lastEstimatedAfterTokens: hasRealTokens ? null : state.lastEstimatedAfterTokens,
        },
        events,
        effects,
      };
    }

    case 'EntriesFetched': {
      let lastSeenEntryId = action.leafId ?? state.lastSeenEntryId;
      let startIndex = 0;
      if (action.since !== null) {
        const sinceIndex = action.entries.findIndex((entry) => entry.id === action.since);
        if (sinceIndex >= 0) startIndex = sinceIndex + 1;
      }

      let firstUnboundUserEntryId: string | null = null;
      for (let i = 0; i < action.entries.length; i += 1) {
        const entry = action.entries[i]!;
        if (entry.id) lastSeenEntryId = entry.id;
        if (
          i >= startIndex &&
          firstUnboundUserEntryId === null &&
          entry.type === 'message' &&
          entry.message?.role === 'user' &&
          entry.id &&
          !state.boundEntryIds.has(entry.id)
        ) {
          firstUnboundUserEntryId = entry.id;
        }
      }

      let promptIdToEntryId = state.promptIdToEntryId;
      let boundEntryIds = state.boundEntryIds;
      if (firstUnboundUserEntryId !== null) {
        const nextBound = new Set(boundEntryIds);
        nextBound.add(firstUnboundUserEntryId);
        boundEntryIds = nextBound;
        if (action.promptId && !state.ineligiblePromptIds.has(action.promptId)) {
          const nextMap = new Map(promptIdToEntryId);
          nextMap.set(action.promptId, firstUnboundUserEntryId);
          promptIdToEntryId = nextMap;
        }
      }
      return {
        state: {
          ...state,
          lastSeenEntryId,
          boundEntryIds,
          promptIdToEntryId,
        },
        events,
        effects,
      };
    }

    case 'GraceElapsed': {
      if (
        action.graceId === 0 ||
        action.graceId !== state.graceId ||
        !state.turnOpen ||
        state.piStreaming ||
        state.trackedAsyncRuns.size > 0
      ) {
        return { state, events, effects };
      }
      events.push({ _tag: 'Settled' });
      return {
        state: {
          ...state,
          graceId: 0,
          turnOpen: false,
          finalSettledEmitted: true,
        },
        events,
        effects,
      };
    }

    case 'InterruptRequested': {
      if (state.piStreaming || state.manualCompactionActive) {
        effects.push({
          _tag: 'ResolveInterrupt',
          reply: action.reply,
          decision: 'active_execution',
        });
        return { state, events, effects };
      }
      // Only release locally when a background/grace hold is genuinely active;
      // between `PromptAccepted` and `agent_start` (no hold yet), send RPC `abort` to Pi.
      const isHeldForBackground =
        state.turnOpen && (state.trackedAsyncRuns.size > 0 || state.graceId !== 0);
      if (isHeldForBackground) {
        const detached = new Set(state.detachedAsyncIds);
        for (const id of state.trackedAsyncRuns) {
          detached.add(id);
        }
        if (state.graceId !== 0) {
          effects.push({ _tag: 'CancelGrace' });
        }
        pushRootEntry(
          events,
          { _tag: 'turnEnd', parentToolUseId: null, outcome: 'interrupted' },
          state.finalSettledEmitted,
        );
        events.push({ _tag: 'Settled' });
        effects.push({
          _tag: 'ResolveInterrupt',
          reply: action.reply,
          decision: 'released_hold',
        });
        return {
          state: {
            ...state,
            trackedAsyncRuns: new Set(),
            detachedAsyncIds: detached,
            graceId: 0,
            turnOpen: false,
            finalSettledEmitted: true,
          },
          events,
          effects,
        };
      }
      if (state.turnOpen) {
        effects.push({
          _tag: 'ResolveInterrupt',
          reply: action.reply,
          decision: 'active_execution',
        });
        return { state, events, effects };
      }
      effects.push({
        _tag: 'ResolveInterrupt',
        reply: action.reply,
        decision: 'idle',
      });
      return { state, events, effects };
    }

    case 'RpcEvent':
      return stepPiRpcEvent(state, action.event, action.nowMs);
  }
}

function stepPiRpcEvent(state: PiTurnState, event: PiRpcEvent, nowMs: number): PiTurnStepResult {
  const events: LiveSdkSourceEvent[] = [];
  const effects: PiTurnEffect[] = [];

  const emitRootEntry = (
    entry: Extract<LiveSdkSourceEvent, { readonly _tag: 'Entry' }>['entry'],
    settled: boolean,
  ) => pushRootEntry(events, entry, settled);

  switch (event.type) {
    case 'agent_start': {
      let nextState = state;
      if (!nextState.sessionStartedEmitted && nextState.sessionId) {
        events.push({ _tag: 'SessionStarted', sessionId: nextState.sessionId });
        nextState = { ...nextState, sessionStartedEmitted: true };
      }
      if (nextState.graceId !== 0) {
        effects.push({ _tag: 'CancelGrace' });
      }
      return {
        state: {
          ...nextState,
          piStreaming: true,
          turnOpen: true,
          finalSettledEmitted: false,
          graceId: 0,
          thinkingActive: false,
          streamingTools: new Map(),
          lastAssistantStopReason: null,
          lastAssistantError: null,
        },
        events,
        effects,
      };
    }

    case 'message_update': {
      const msg = asRecord(event.message);
      const ae = asRecord(event.assistantMessageEvent);
      let nextState = state;

      if (ae) {
        const aeType = asString(ae.type);
        if (aeType === 'text_delta') {
          const delta = asString(ae.delta);
          if (delta && delta.length > 0 && !nextState.finalSettledEmitted) {
            events.push({ _tag: 'TextDelta', parentToolUseId: null, delta });
          }
        } else if (aeType === 'thinking_start') {
          if (!nextState.thinkingActive) {
            nextState = { ...nextState, thinkingActive: true };
            emitRootEntry(
              { _tag: 'thinking', parentToolUseId: null, summary: '' },
              nextState.finalSettledEmitted,
            );
          }
        } else if (aeType === 'thinking_end') {
          const summary = (asString(ae.content) ?? asString(ae.text) ?? '').trim();
          nextState = { ...nextState, thinkingActive: false };
          if (summary.length > 0) {
            emitRootEntry(
              { _tag: 'thinking', parentToolUseId: null, summary },
              nextState.finalSettledEmitted,
            );
          }
        } else if (aeType === 'toolcall_start') {
          const contentIndex = asNumber(ae.contentIndex) ?? 0;
          const partial = asRecord(ae.partial);
          const contentArr = Array.isArray(partial?.content) ? partial.content : [];
          const toolPart = asRecord(contentArr[contentIndex]);
          const toolUseId =
            asString(ae.toolCallId) ?? asString(toolPart?.id) ?? `pi-tool-${contentIndex}`;
          const name = asString(ae.toolName) ?? asString(toolPart?.name) ?? 'tool';
          const nextStreaming = new Map(nextState.streamingTools);
          nextStreaming.set(contentIndex, {
            toolUseId,
            name,
            partialJson: '',
            startedAt: nowMs,
          });
          nextState = { ...nextState, streamingTools: nextStreaming };
          if (!nextState.finalSettledEmitted) {
            const classified = classifyStreamingToolCall(name, '');
            events.push({
              _tag: 'ToolCallDelta',
              parentToolUseId: null,
              toolUseId,
              name,
              category: classified.category,
              summary: classified.summary,
              input: '',
              startedAt: nowMs,
            });
          }
        } else if (aeType === 'toolcall_delta') {
          const contentIndex = asNumber(ae.contentIndex) ?? 0;
          const delta = asString(ae.delta) ?? '';
          const existing = nextState.streamingTools.get(contentIndex);
          if (existing && delta.length > 0) {
            const partialJson =
              existing.partialJson.length < 8192
                ? `${existing.partialJson}${delta}`.slice(0, 8192)
                : existing.partialJson;
            const nextStreaming = new Map(nextState.streamingTools);
            nextStreaming.set(contentIndex, { ...existing, partialJson });
            nextState = { ...nextState, streamingTools: nextStreaming };
            if (!nextState.finalSettledEmitted) {
              const classified = classifyStreamingToolCall(existing.name, partialJson);
              events.push({
                _tag: 'ToolCallDelta',
                parentToolUseId: null,
                toolUseId: existing.toolUseId,
                name: existing.name,
                category: classified.category,
                summary: classified.summary,
                input: partialJson,
                startedAt: existing.startedAt,
              });
            }
          }
        }
      }

      if (msg) {
        const usage = parseUsageFromMessage(msg);
        if (usage && usage.input + usage.cacheRead > 0) {
          const payload = contextFromPiUsage({
            usage,
            maxTokens: nextState.activeModelContextWindow,
            sessionCostUsd: nextState.cumulativeCostUsd,
            sessionTokens: nextState.sessionTokens,
            cacheHitRate: nextState.cacheHitRate,
          });
          if (payload) {
            nextState = {
              ...nextState,
              lastContext: payload.context,
              cacheHitRate: payload.cacheHitRate,
            };
            events.push({
              _tag: 'ContextUpdated',
              context: payload.context,
              sessionCostUsd: payload.sessionCostUsd,
              sessionTokens: payload.sessionTokens,
              cacheHitRate: payload.cacheHitRate,
            });
          }
        }
      }

      return { state: nextState, events, effects };
    }

    case 'message_end': {
      const msg = asRecord(event.message);
      if (!msg) return { state, events, effects };
      const role = asString(msg.role);

      // Ignore Pi's empty system message.
      if (role === 'system') return { state, events, effects };

      if (role === 'custom') {
        const customType = asString(msg.customType);
        // Ignore idle incremental/slash custom messages.
        if (
          customType === 'subagent-incremental-child-notify' ||
          customType === 'subagent-slash-result'
        ) {
          return { state, events, effects };
        }
        // `subagent-notify` fallback when `asyncWidget: false`.
        if (customType === 'subagent-notify') {
          const details = asRecord(msg.details);
          const runs = Array.isArray(details?.runs) ? details.runs : [];
          if (runs.length === 0) return { state, events, effects };
          const tracked = new Set(state.trackedAsyncRuns);
          const spawns = new Map(state.spawns);
          for (const rawRun of runs) {
            const runRec = asRecord(rawRun);
            const runId = asString(runRec?.runId) ?? asString(runRec?.id);
            if (!runId) continue;
            tracked.delete(runId);
            const existing = spawns.get(runId);
            if (existing) {
              const rawStatus = asString(runRec?.status) ?? 'completed';
              const nextStatus = mapPiRunStateToSpawnStatus(rawStatus);
              const terminalAgentState = nextStatus === 'completed' ? 'completed' : 'failed';
              const updated: SpawnRecord = {
                ...existing,
                status: nextStatus,
                stretches:
                  nextStatus === 'running'
                    ? existing.stretches
                    : endWork(existing.stretches, nowMs),
                canStop: false,
                ...(existing.workflow
                  ? {
                      workflow: {
                        ...existing.workflow,
                        agents: existing.workflow.agents.map((agent) =>
                          agent.state === 'running' || agent.state === 'queued'
                            ? {
                                ...agent,
                                state: terminalAgentState,
                                endedAt: agent.endedAt ?? nowMs,
                              }
                            : agent,
                        ),
                      },
                    }
                  : {}),
              };
              spawns.set(runId, updated);
              events.push({ _tag: 'SpawnUpserted', spawn: updated });
            }
          }
          const bg = computeBackgroundUpdate(spawns, state.backgroundCount, state.backgroundByKind);
          if (bg.event) events.push(bg.event);
          return {
            state: {
              ...state,
              trackedAsyncRuns: tracked,
              spawns,
              backgroundCount: bg.count,
              backgroundByKind: bg.byKind,
            },
            events,
            effects,
          };
        }
        return { state, events, effects };
      }

      if (role === 'user') {
        const [head, ...rest] = state.pendingUserPrompts;
        effects.push({
          _tag: 'FetchEntries',
          since: state.lastSeenEntryId,
          promptId: head && head.eligible ? head.cmdId : null,
        });
        return {
          state: {
            ...state,
            pendingUserPrompts: rest,
          },
          events,
          effects,
        };
      }

      if (role === 'assistant') {
        const stopReason = asString(msg.stopReason);
        const errorMessage = asString(msg.errorMessage);
        let nextState: PiTurnState = {
          ...state,
          thinkingActive: false,
          streamingTools: new Map(),
          lastAssistantStopReason: stopReason ?? state.lastAssistantStopReason,
          lastAssistantError: errorMessage ?? state.lastAssistantError,
        };

        const content = msg.content;
        if (typeof content === 'string') {
          if (content.length > 0) {
            emitRootEntry(
              { _tag: 'text', parentToolUseId: null, text: content },
              nextState.finalSettledEmitted,
            );
          }
        } else if (Array.isArray(content)) {
          for (const part of content) {
            const rec = asRecord(part);
            if (!rec) continue;
            if (rec.type === 'thinking') {
              const summary = (asString(rec.thinking) ?? asString(rec.text) ?? '').trim();
              if (summary.length > 0) {
                emitRootEntry(
                  { _tag: 'thinking', parentToolUseId: null, summary },
                  nextState.finalSettledEmitted,
                );
              }
            } else if (rec.type === 'text') {
              const text = asString(rec.text) ?? '';
              if (text.length > 0) {
                emitRootEntry(
                  { _tag: 'text', parentToolUseId: null, text },
                  nextState.finalSettledEmitted,
                );
              }
            }
          }
        }

        const usage = parseUsageFromMessage(msg);
        if (usage) {
          const nextCost =
            usage.costTotal !== null
              ? nextState.cumulativeCostUsd + usage.costTotal
              : nextState.cumulativeCostUsd;
          const payload = contextFromPiUsage({
            usage,
            maxTokens: nextState.activeModelContextWindow,
            sessionCostUsd: nextCost,
            sessionTokens: nextState.sessionTokens,
            cacheHitRate: nextState.cacheHitRate,
          });
          if (payload) {
            nextState = {
              ...nextState,
              cumulativeCostUsd: nextCost,
              lastContext: payload.context,
              cacheHitRate: payload.cacheHitRate,
            };
            events.push({
              _tag: 'ContextUpdated',
              context: payload.context,
              sessionCostUsd: payload.sessionCostUsd,
              sessionTokens: payload.sessionTokens,
              cacheHitRate: payload.cacheHitRate,
            });
          } else if (nextCost !== nextState.cumulativeCostUsd) {
            nextState = { ...nextState, cumulativeCostUsd: nextCost };
          }
        }

        return { state: nextState, events, effects };
      }

      return { state, events, effects };
    }

    case 'tool_execution_start': {
      const toolUseId = asString(event.toolCallId) ?? `pi-tool-${nowMs}`;
      const name = asString(event.toolName) ?? 'tool';
      const rawInput = asRecord(event.args) ?? {};
      let inputJson = '{}';
      try {
        inputJson = JSON.stringify(rawInput);
      } catch {
        inputJson = '{}';
      }
      const classified = classifyToolCall({
        toolUseId,
        name,
        rawInput,
        inputText: inputJson,
        parentToolUseId: null,
        startedAt: nowMs,
      });
      const nextMeta = new Map(state.activeToolMeta);
      nextMeta.set(toolUseId, { name, category: classified.category, rawInput, startedAt: nowMs });
      const bounded = boundStart(inputJson);
      emitRootEntry(
        {
          _tag: 'toolCall',
          parentToolUseId: null,
          toolUseId,
          name,
          input: bounded.text,
          truncated: bounded.truncated,
          category: classified.category,
          summary: classified.summary,
          startedAt: nowMs,
        },
        state.finalSettledEmitted,
      );

      return {
        state: { ...state, activeToolMeta: nextMeta },
        events,
        effects,
      };
    }

    case 'tool_execution_end': {
      const toolUseId = asString(event.toolCallId) ?? '';
      const meta = toolUseId ? state.activeToolMeta.get(toolUseId) : undefined;
      const toolName = asString(event.toolName) ?? meta?.name ?? 'tool';
      const isError = event.isError === true;
      const resultRec = asRecord(event.result);
      const outputText = resultRec
        ? extractTextFromContent(resultRec.content)
        : typeof event.result === 'string'
          ? event.result
          : '';
      const bounded = boundStart(outputText);
      const detail = extractToolResultDetail({
        category: meta?.category ?? 'cmd',
        toolName,
        rawInput: meta?.rawInput,
        content: bounded.text,
      });

      const nextMeta = new Map(state.activeToolMeta);
      if (toolUseId) nextMeta.delete(toolUseId);

      emitRootEntry(
        {
          _tag: 'toolResult',
          parentToolUseId: null,
          toolUseId,
          content: bounded.text,
          truncated: bounded.truncated,
          isError,
          ...(detail ? { detail } : {}),
          finishedAt: nowMs,
          durationMs: asNumber(event.durationMs) ?? undefined,
        },
        state.finalSettledEmitted,
      );

      let nextState: PiTurnState = { ...state, activeToolMeta: nextMeta };
      const details = resultRec ? asRecord(resultRec.details) : null;
      const detectedNow = toolEndIndicatesPiSubagents(toolName, details);

      if (detectedNow || (nextState.piSubagentsDetected && toolName === 'subagent' && details)) {
        if (detectedNow && !nextState.piSubagentsDetected) {
          nextState = { ...nextState, piSubagentsDetected: true };
        }
        const asyncId = details ? asString(details.asyncId) : null;
        if (asyncId && !isError) {
          const tracked = new Set(nextState.trackedAsyncRuns);
          if (!nextState.detachedAsyncIds.has(asyncId)) {
            tracked.add(asyncId);
          }
          const asyncIdToToolUseId = new Map(nextState.asyncIdToToolUseId);
          if (toolUseId) asyncIdToToolUseId.set(asyncId, toolUseId);

          const spawns = new Map(nextState.spawns);
          const existing = spawns.get(asyncId);
          if (existing) {
            if (toolUseId && !existing.toolUseId) {
              const linked: SpawnRecord = { ...existing, toolUseId };
              spawns.set(asyncId, linked);
              events.push({ _tag: 'SpawnUpserted', spawn: linked });
            }
          } else {
            const initialSpawn = projectAsyncRunToSpawn(
              {
                id: asyncId,
                kind: asString(details?.mode) ?? 'workflow',
                label: asString(details?.label) ?? asString(details?.agent) ?? 'Sub-agent',
                state: 'running',
                startedAt: meta?.startedAt ?? nowMs,
                agent: asString(details?.agent) ?? undefined,
              },
              nowMs,
              toolUseId || undefined,
            );
            spawns.set(asyncId, initialSpawn);
            events.push({ _tag: 'SpawnUpserted', spawn: initialSpawn });
          }

          const bg = computeBackgroundUpdate(
            spawns,
            nextState.backgroundCount,
            nextState.backgroundByKind,
          );
          if (bg.event) events.push(bg.event);

          nextState = {
            ...nextState,
            trackedAsyncRuns: tracked,
            asyncIdToToolUseId,
            spawns,
            backgroundCount: bg.count,
            backgroundByKind: bg.byKind,
          };
        } else if (details) {
          const fg = projectForegroundSubagentResult({
            toolUseId: toolUseId || `fg-${nowMs}`,
            details,
            startedAt: meta?.startedAt ?? nowMs,
            endedAt: nowMs,
          });
          if (fg) {
            const spawns = new Map(nextState.spawns);
            spawns.set(fg.spawn.id, fg.spawn);
            events.push({ _tag: 'SpawnUpserted', spawn: fg.spawn });
            effects.push({
              _tag: 'CacheForegroundTranscripts',
              spawnId: fg.spawn.id,
              transcripts: fg.transcripts,
            });
            nextState = { ...nextState, spawns };
          }
        }
      }

      return { state: nextState, events, effects };
    }

    case 'compaction_start': {
      // Ignore a late `compaction_start` arriving after `Settled` when no compaction or turn is active.
      if (
        state.suppressNextManualCompactionEnd ||
        (state.finalSettledEmitted && !state.manualCompactionActive && !state.turnOpen)
      ) {
        return { state, events, effects };
      }
      events.push({ _tag: 'CompactionState', compacting: true });
      return {
        state: {
          ...state,
          compactionStartedAt: state.compactionStartedAt ?? nowMs,
        },
        events,
        effects,
      };
    }

    case 'compaction_end': {
      const aborted = event.aborted === true;
      const errorMessage =
        typeof event.errorMessage === 'string' && event.errorMessage.trim().length > 0
          ? event.errorMessage.trim()
          : null;
      if (state.suppressNextManualCompactionEnd) {
        return {
          state: { ...state, suppressNextManualCompactionEnd: false, compactionStartedAt: null },
          events,
          effects,
        };
      }
      events.push({ _tag: 'CompactionState', compacting: false });
      if (errorMessage !== null && !aborted) {
        const isNothing = isPiNothingToCompact(errorMessage);
        events.push({
          _tag: 'Notice',
          tone: isNothing ? 'info' : 'warn',
          code: isNothing
            ? COMPACTION_NOTICE_CODES.nothingToCompact
            : COMPACTION_NOTICE_CODES.failed,
          text: '',
          at: nowMs,
        });
        effects.push({ _tag: 'FetchStats' });
        return {
          state: {
            ...state,
            compactionStartedAt: null,
            ...(state.manualCompactionActive ? { manualCompactionOutcomeReported: true } : {}),
          },
          events,
          effects,
        };
      }
      if (aborted) {
        events.push({
          _tag: 'Notice',
          tone: 'info',
          code: COMPACTION_NOTICE_CODES.interrupted,
          text: '',
          at: nowMs,
        });
        if (state.manualCompactionActive) {
          emitRootEntry(
            { _tag: 'turnEnd', parentToolUseId: null, outcome: 'interrupted' },
            state.finalSettledEmitted,
          );
        }
        effects.push({ _tag: 'FetchStats' });
        return {
          state: {
            ...state,
            compactionStartedAt: null,
            ...(state.manualCompactionActive ? { manualCompactionOutcomeReported: true } : {}),
          },
          events,
          effects,
        };
      }
      // Successful compaction: flush any prior pending compaction first so overlapping compactions
      // never overwrite entries or drop held events, then resolve the new stored entry id.
      let heldToKeep = state.heldEvents;
      if (state.pendingCompaction !== null) {
        events.push({ _tag: 'Entry', entry: state.pendingCompaction.entry }, ...state.heldEvents);
        heldToKeep = [];
      }
      const lookupId = state.nextCompactionLookupId;
      const { entry, match, estimatedTokensAfter } = extractPiCompactionPayload(
        event.result,
        event.reason,
        lookupId,
        state.compactionStartedAt,
        nowMs,
      );
      effects.push({ _tag: 'LookupCompactionEntryId', lookupId, match });
      effects.push({ _tag: 'FetchStats' });
      return {
        state: {
          ...state,
          compactionStartedAt: null,
          lastEstimatedAfterTokens: estimatedTokensAfter ?? state.lastEstimatedAfterTokens,
          nextCompactionLookupId: lookupId + 1,
          pendingCompaction: { lookupId, entry, match },
          heldEvents: heldToKeep,
          ...(state.manualCompactionActive ? { manualCompactionOutcomeReported: true } : {}),
        },
        events,
        effects,
      };
    }

    case 'auto_retry_start': {
      const attempt = asNumber(event.attempt);
      const maxAttempts = asNumber(event.maxAttempts);
      const label =
        attempt !== null && maxAttempts !== null
          ? `Retrying request (${attempt}/${maxAttempts})...`
          : 'Retrying request...';
      emitRootEntry(
        { _tag: 'status', parentToolUseId: null, text: label },
        state.finalSettledEmitted,
      );
      return { state, events, effects };
    }

    case 'auto_retry_end': {
      const success = event.success === true;
      if (!success) {
        const finalError = asString(event.finalError);
        emitRootEntry(
          {
            _tag: 'status',
            parentToolUseId: null,
            text: finalError ? `Retry failed: ${finalError}` : 'Retry failed.',
          },
          state.finalSettledEmitted,
        );
      }
      return { state, events, effects };
    }

    case 'extension_ui_request': {
      if (event.method === 'setWidget' && event.widgetKey === PI_SUBAGENT_ASYNC_WIDGET_KEY) {
        // Delayed widget clear (`widgetLines === undefined`) is ignored for settlement.
        if (!widgetIndicatesPiSubagents(event.widgetKey, event.widgetLines)) {
          return { state, events, effects };
        }
        const snapshot = parseAsyncStatusSnapshot(event.widgetLines);
        if (!snapshot) return { state, events, effects };

        const hadActive = state.trackedAsyncRuns.size > 0;
        const nextTracked = new Set<string>();
        const spawns = new Map(state.spawns);

        for (const run of snapshot.runs) {
          const previous = spawns.get(run.id);
          const toolUseId = state.asyncIdToToolUseId.get(run.id) ?? previous?.toolUseId;
          const spawn = projectAsyncRunToSpawn(run, snapshot.generatedAt, toolUseId, previous);
          spawns.set(run.id, spawn);
          events.push({ _tag: 'SpawnUpserted', spawn });
          if (isPiAsyncRunActiveState(run.state) && !state.detachedAsyncIds.has(run.id)) {
            nextTracked.add(run.id);
          }
        }

        const bg = computeBackgroundUpdate(spawns, state.backgroundCount, state.backgroundByKind);
        if (bg.event) events.push(bg.event);

        let graceId = state.graceId;
        let nextGraceId = state.nextGraceId;

        if (nextTracked.size > 0 && graceId !== 0) {
          graceId = 0;
          effects.push({ _tag: 'CancelGrace' });
        } else if (hadActive && nextTracked.size === 0 && state.turnOpen && !state.piStreaming) {
          graceId = nextGraceId;
          nextGraceId += 1;
          effects.push({
            _tag: 'StartGrace',
            graceId,
            delayMs: PI_SUBAGENTS_SETTLE_GRACE_MS,
          });
        }

        return {
          state: {
            ...state,
            piSubagentsDetected: true,
            trackedAsyncRuns: nextTracked,
            spawns,
            backgroundCount: bg.count,
            backgroundByKind: bg.byKind,
            graceId,
            nextGraceId,
          },
          events,
          effects,
        };
      }
      return { state, events, effects };
    }

    case 'agent_settled': {
      effects.push({ _tag: 'FetchStats' });
      const aborted = event.aborted === true;

      if (aborted) {
        const detached = new Set(state.detachedAsyncIds);
        for (const id of state.trackedAsyncRuns) {
          detached.add(id);
        }
        if (state.graceId !== 0) {
          effects.push({ _tag: 'CancelGrace' });
        }
        emitRootEntry(
          { _tag: 'turnEnd', parentToolUseId: null, outcome: 'interrupted' },
          state.finalSettledEmitted,
        );
        events.push({ _tag: 'Settled' });
        return {
          state: {
            ...state,
            piStreaming: false,
            turnOpen: false,
            thinkingActive: false,
            streamingTools: new Map(),
            lastAssistantStopReason: null,
            lastAssistantError: null,
            trackedAsyncRuns: new Set(),
            detachedAsyncIds: detached,
            graceId: 0,
            finalSettledEmitted: true,
          },
          events,
          effects,
        };
      }

      // Normal `agent_settled { aborted: false }`.
      if (state.lastAssistantStopReason === 'error' || state.lastAssistantError !== null) {
        const outcome = classifyPiErrorOutcome(
          state.lastAssistantStopReason,
          state.lastAssistantError,
        );
        emitRootEntry(
          {
            _tag: 'turnEnd',
            parentToolUseId: null,
            outcome,
            ...(state.lastAssistantError ? { message: state.lastAssistantError } : {}),
          },
          state.finalSettledEmitted,
        );
      }

      const canSettleNow = state.trackedAsyncRuns.size === 0 && state.graceId === 0;
      if (canSettleNow) {
        events.push({ _tag: 'Settled' });
      }

      return {
        state: {
          ...state,
          piStreaming: false,
          turnOpen: canSettleNow ? false : state.turnOpen,
          thinkingActive: false,
          streamingTools: new Map(),
          lastAssistantStopReason: null,
          lastAssistantError: null,
          finalSettledEmitted: canSettleNow ? true : state.finalSettledEmitted,
        },
        events,
        effects,
      };
    }

    default:
      return { state, events, effects };
  }
}
