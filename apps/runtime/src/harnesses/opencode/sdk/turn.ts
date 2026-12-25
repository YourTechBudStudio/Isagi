/**
 * Pure OpenCode v2 turn-state reducer (`program-design.md` §3.3, §4.1, §4.2, D-7, G-1).
 *
 * Plain TypeScript with zero IO. Owns root/child isolation, background shell spawns, signal-based
 * turn settlement (root idle + empty pending inbox + zero non-detached running root/descendant
 * jobs + `descendants=true` refresh verification), 5 s undelivered-inbox safety fallback, atomic
 * `InterruptRequested` held-turn release, `rewindLatch`, and `finalSettledEmitted` guard against
 * late root `Entry` emissions.
 */
import type { Deferred } from 'effect';

import {
  classifyStreamingToolCall,
  classifyToolCall,
  extractToolResultDetail,
} from '../../drivers/sdk/classifier.js';
import type {
  CompactionEntry,
  CompactionTrigger,
  DriverCapabilities,
  LiveSdkEntry,
  LiveSdkSourceEvent,
  SessionContextUsage,
  SessionSettings,
  SpawnRecord,
  SpawnStatus,
  ToolCategory,
} from '../../drivers/sdk/contract.js';
import {
  beginWork,
  cutOffWork,
  endWork,
  isWorking,
  resumeWork,
  type JobStretches,
} from '../../drivers/sdk/job-stretches.js';
import {
  buildBackgroundBreakdown,
  commandRejectionEvents,
  COMPACTION_NOTICE_CODES,
} from '../../drivers/sdk/shared.js';
import { computeCacheHitRate, contextFromStepEnded, toOpenCodeModelId } from './capabilities.js';
import {
  asNonEmptyString,
  asNumber,
  asString,
  decodeFormInfo,
  decodeJobInfo,
  decodeModelRef,
  decodePermissionRequest,
  isRecord,
  type OpenCodeFormInfo,
  type OpenCodePermissionRequest,
  type OpenCodeV2Event,
} from './client.js';
import {
  projectFormToInteraction,
  projectPermissionToInteraction,
  type OpenCodeToolMeta,
} from './interactions.js';

export const OPENCODE_SETTLE_FALLBACK_MS = 5_000;
const MAX_CHILD_ENTRIES = 200;
const MAX_STREAMING_TOOL_INPUT_BYTES = 8 * 1024;
export const SUBAGENT_SESSION_ID_RE = /\(sessionID:\s*(ses_[A-Za-z0-9_-]+)\)/;

export interface OpenCodeChildState {
  readonly childSessionId: string;
  readonly toolUseId: string | null;
  readonly title: string;
  readonly agent: string | null;
  readonly prompt: string | null;
  readonly status: SpawnStatus;
  readonly stretches: JobStretches;
  readonly entries: readonly LiveSdkEntry[];
  readonly streamingText: string | null;
  readonly toolMeta: ReadonlyMap<string, OpenCodeToolMeta>;
}

export interface OpenCodeActiveJob {
  readonly kind: 'subagent' | 'shell';
  readonly title: string;
  readonly startedAt: number;
}

export interface OpenCodeStepError {
  readonly type: string;
  readonly message: string;
  readonly status?: number | undefined;
  readonly retryAfterMs?: number | undefined;
}

export interface OpenCodeHydrationDiff {
  readonly entries: readonly { readonly key: string; readonly entry: LiveSdkEntry }[];
  readonly spawns: readonly SpawnRecord[];
  readonly children: ReadonlyMap<string, OpenCodeChildState>;
  readonly shells: ReadonlyMap<string, SpawnRecord>;
  readonly shellOutputUpdates: readonly { readonly shellId: string; readonly output: string }[];
  readonly runningJobIds: ReadonlySet<string>;
  readonly pendingPermissions: readonly OpenCodePermissionRequest[];
  readonly pendingForms: readonly OpenCodeFormInfo[];
  readonly context: SessionContextUsage | null;
  readonly autoCompactAtTokens: number | null;
  readonly cacheHitRate: number | null;
  readonly rootExecuting: boolean;
}

export interface ActiveOpenCodeCompaction {
  readonly lookupId: number;
  readonly trigger: CompactionTrigger | null;
  readonly startedAt: number;
  readonly resolvedId: string | null;
  readonly lookupPending: boolean;
  readonly pendingEntry: CompactionEntry | null;
}

export interface OpenCodeTurnState {
  readonly rootSessionId: string | null;
  readonly rootExecuting: boolean;
  readonly turnOpen: boolean;
  readonly pendingRootInboxIds: ReadonlySet<string>;
  readonly inboxToPromptId: ReadonlyMap<string, string>;
  readonly promptIdToInboxId: ReadonlyMap<string, string>;
  readonly deliveredUnmappedInboxIds: ReadonlySet<string>;
  readonly activeJobs: ReadonlyMap<string, OpenCodeActiveJob>;
  readonly descendantJobIds: ReadonlySet<string>;
  readonly detachedJobIds: ReadonlySet<string>;
  readonly children: ReadonlyMap<string, OpenCodeChildState>;
  readonly shells: ReadonlyMap<string, SpawnRecord>;
  readonly shellCallToId: ReadonlyMap<string, string>;
  readonly rootToolMeta: ReadonlyMap<string, OpenCodeToolMeta>;
  readonly rootStreamingText: ReadonlyMap<string, string>;
  readonly rootThinkingActive: boolean;
  readonly lastStepError: OpenCodeStepError | null;
  readonly activeModelLimitContext: number;
  readonly lastContext: SessionContextUsage | null;
  readonly lastAutoCompactAtTokens: number | null;
  readonly sessionCostUsd: number | null;
  readonly cacheHitRate: number | null;
  readonly fallbackId: number;
  readonly nextFallbackId: number;
  readonly jobsRefreshPending: boolean;
  readonly jobsRefreshId: number;
  readonly nextJobsRefreshId: number;
  readonly jobsVerifiedThisIdle: boolean;
  readonly jobsRefreshFailed: boolean;
  readonly rewindLatch: boolean;
  readonly finalSettledEmitted: boolean;
  readonly emittedEntryKeys: ReadonlySet<string>;
  readonly pendingPermissions: ReadonlyMap<string, OpenCodePermissionRequest>;
  readonly pendingForms: ReadonlyMap<string, OpenCodeFormInfo>;
  readonly suppressedInteractionResolutions: ReadonlySet<string>;
  readonly currentSettings: SessionSettings;
  readonly lastEmittedBgCount: number;
  readonly lastEmittedBgKey: string;
  readonly activeCompaction: ActiveOpenCodeCompaction | null;
  /** Most recent emitted compaction entry awaiting an after-size from `/context/usage`. */
  readonly awaitingAfterCompaction: CompactionEntry | null;
  readonly nextCompactionLookupId: number;
  readonly heldEvents: readonly LiveSdkSourceEvent[];
}

export type InterruptDecision = 'active_execution' | 'released_hold' | 'idle';

export type OpenCodeTurnAction =
  | { readonly _tag: 'SetRootSessionId'; readonly sessionId: string }
  | { readonly _tag: 'SetModelContextLimit'; readonly limitContext: number }
  | { readonly _tag: 'SetCurrentSettings'; readonly settings: SessionSettings }
  | { readonly _tag: 'GetCurrentSettings'; readonly reply: Deferred.Deferred<SessionSettings> }
  | { readonly _tag: 'AgentsRefreshed'; readonly capabilities: DriverCapabilities }
  | { readonly _tag: 'SuppressInteractionResolution'; readonly requestId: string }
  | { readonly _tag: 'SseEvent'; readonly event: OpenCodeV2Event; readonly nowMs: number }
  | { readonly _tag: 'PromptAccepted'; readonly cmdId: string; readonly inboxId: string }
  | {
      readonly _tag: 'PromptRejected';
      readonly code: string;
      readonly text: string;
      readonly nowMs: number;
    }
  | {
      readonly _tag: 'ContextFetched';
      readonly usage: SessionContextUsage;
      readonly autoCompactAtTokens: number | null;
      readonly cacheHitRate: number | null;
    }
  | { readonly _tag: 'HydratedDiff'; readonly diff: OpenCodeHydrationDiff; readonly nowMs: number }
  | {
      readonly _tag: 'JobsRefreshed';
      readonly refreshId: number;
      readonly ok: boolean;
      readonly runningJobIds: ReadonlySet<string>;
      readonly nowMs: number;
    }
  | {
      readonly _tag: 'ChildPromptSent';
      readonly spawnId: string;
      readonly text: string;
      readonly nowMs: number;
    }
  | {
      readonly _tag: 'AutoCompactionIdResolved';
      readonly lookupId: number;
      readonly compactionId: string | null;
      readonly nowMs: number;
    }
  | { readonly _tag: 'FallbackElapsed'; readonly fallbackId: number }
  | { readonly _tag: 'RewindStarted' }
  | {
      readonly _tag: 'RewindFinished';
      readonly survivingUserMessageIds?: ReadonlySet<string> | undefined;
      readonly children?: ReadonlyMap<string, OpenCodeChildState> | undefined;
      readonly shells?: ReadonlyMap<string, SpawnRecord> | undefined;
      readonly emittedEntryKeys?: ReadonlySet<string> | undefined;
    }
  | {
      readonly _tag: 'InterruptRequested';
      readonly reply: Deferred.Deferred<InterruptDecision>;
      readonly nowMs: number;
    };

export type OpenCodeTurnEffect =
  | { readonly _tag: 'StartFallback'; readonly fallbackId: number; readonly delayMs: number }
  | { readonly _tag: 'CancelFallback' }
  | { readonly _tag: 'RefreshJobs'; readonly rootSessionId: string; readonly refreshId: number }
  | { readonly _tag: 'RefreshContext'; readonly rootSessionId: string }
  | { readonly _tag: 'RefreshAgents' }
  | { readonly _tag: 'QuotaObserved'; readonly rejected: boolean; readonly resetsAt: number | null }
  | {
      readonly _tag: 'ResolveInterrupt';
      readonly reply: Deferred.Deferred<InterruptDecision>;
      readonly decision: InterruptDecision;
    }
  | {
      readonly _tag: 'ResolveSettings';
      readonly reply: Deferred.Deferred<SessionSettings>;
      readonly settings: SessionSettings;
    }
  | {
      readonly _tag: 'LookupAutoCompactionId';
      readonly rootSessionId: string;
      readonly lookupId: number;
      readonly startedAt: number;
    }
  | {
      readonly _tag: 'LogFallbackSettled';
      readonly sessionId: string | null;
      readonly pendingInboxIds: readonly string[];
    };

export interface OpenCodeTurnStepResult {
  readonly state: OpenCodeTurnState;
  readonly events: readonly LiveSdkSourceEvent[];
  readonly effects: readonly OpenCodeTurnEffect[];
}

export function createInitialOpenCodeTurnState(input: {
  readonly rootSessionId: string | null;
  readonly settings: SessionSettings;
  readonly activeModelLimitContext?: number | undefined;
  readonly children?: ReadonlyMap<string, OpenCodeChildState> | undefined;
  readonly shells?: ReadonlyMap<string, SpawnRecord> | undefined;
  readonly emittedEntryKeys?: ReadonlySet<string> | undefined;
  readonly lastContext?: SessionContextUsage | null | undefined;
  readonly lastAutoCompactAtTokens?: number | null | undefined;
  readonly cacheHitRate?: number | null | undefined;
  readonly pendingPermissions?: ReadonlyMap<string, OpenCodePermissionRequest> | undefined;
  readonly pendingForms?: ReadonlyMap<string, OpenCodeFormInfo> | undefined;
}): OpenCodeTurnState {
  return {
    rootSessionId: input.rootSessionId,
    rootExecuting: false,
    turnOpen: false,
    pendingRootInboxIds: new Set(),
    inboxToPromptId: new Map(),
    promptIdToInboxId: new Map(),
    deliveredUnmappedInboxIds: new Set(),
    activeJobs: new Map(),
    descendantJobIds: new Set(),
    detachedJobIds: new Set(),
    children: input.children ?? new Map(),
    shells: input.shells ?? new Map(),
    shellCallToId: new Map(),
    rootToolMeta: new Map(),
    rootStreamingText: new Map(),
    rootThinkingActive: false,
    lastStepError: null,
    activeModelLimitContext: input.activeModelLimitContext ?? 0,
    lastContext: input.lastContext ?? null,
    lastAutoCompactAtTokens: input.lastAutoCompactAtTokens ?? null,
    sessionCostUsd: null,
    cacheHitRate: input.cacheHitRate ?? null,
    fallbackId: 0,
    nextFallbackId: 1,
    jobsRefreshPending: false,
    jobsRefreshId: 0,
    nextJobsRefreshId: 1,
    jobsVerifiedThisIdle: false,
    jobsRefreshFailed: false,
    rewindLatch: false,
    finalSettledEmitted: false,
    emittedEntryKeys: input.emittedEntryKeys ?? new Set(),
    pendingPermissions: input.pendingPermissions ?? new Map(),
    pendingForms: input.pendingForms ?? new Map(),
    suppressedInteractionResolutions: new Set(),
    currentSettings: input.settings,
    lastEmittedBgCount: 0,
    lastEmittedBgKey: '',
    activeCompaction: null,
    awaitingAfterCompaction: null,
    nextCompactionLookupId: 1,
    heldEvents: [],
  };
}

export function toolCategoryHintForOpenCode(name: string): ToolCategory | undefined {
  if (name === 'shell' || name === 'execute') return 'cmd';
  if (name === 'question') return 'explore';
  return undefined;
}

/** Shared pure tool-call projector used by root SSE, child SSE, and REST hydration. */
export function projectOpenCodeToolCallEntry(input: {
  readonly toolUseId: string;
  readonly name: string;
  readonly rawInput: Record<string, unknown>;
  readonly inputJson?: string | undefined;
  /** `null` when nothing recorded it. */
  readonly startedAt: number | null;
}): Extract<LiveSdkEntry, { readonly _tag: 'toolCall' }> {
  const inputJson = input.inputJson ?? JSON.stringify(input.rawInput);
  const classified = classifyToolCall({
    toolUseId: input.toolUseId,
    name: input.name,
    rawInput: input.rawInput,
    inputText: inputJson,
    categoryHint: toolCategoryHintForOpenCode(input.name),
    parentToolUseId: null,
    startedAt: input.startedAt,
  });
  return {
    _tag: 'toolCall',
    parentToolUseId: null,
    toolUseId: input.toolUseId,
    name: input.name,
    category: classified.category,
    summary: classified.summary,
    input: inputJson,
    truncated: false,
    ...(input.startedAt !== null ? { startedAt: input.startedAt } : {}),
  };
}

/** Shared pure tool-result projector used by root SSE, child SSE, and REST hydration. */
export function projectOpenCodeToolResultEntry(input: {
  readonly toolUseId: string;
  readonly toolName: string;
  readonly rawInput: Record<string, unknown>;
  readonly content: string;
  readonly isError: boolean;
  readonly exitCode: number | null;
  /** `null` when nothing recorded it. */
  readonly finishedAt: number | null;
}): Extract<LiveSdkEntry, { readonly _tag: 'toolResult' }> {
  const classified = classifyToolCall({
    toolUseId: input.toolUseId,
    name: input.toolName,
    rawInput: input.rawInput,
    categoryHint: toolCategoryHintForOpenCode(input.toolName),
    parentToolUseId: null,
    startedAt: null,
  });
  const detail = extractToolResultDetail({
    category: classified.category,
    toolName: input.toolName,
    rawInput: input.rawInput,
    content: input.content,
    exitCode: input.exitCode,
  });
  return {
    _tag: 'toolResult',
    parentToolUseId: null,
    toolUseId: input.toolUseId,
    content: input.content,
    truncated: false,
    isError: input.isError,
    detail,
    ...(input.finishedAt !== null ? { finishedAt: input.finishedAt } : {}),
  };
}

export function flattenOpenCodeToolContent(rawContent: unknown): string {
  if (typeof rawContent === 'string') return rawContent;
  if (!Array.isArray(rawContent)) return '';
  const parts: string[] = [];
  for (const item of rawContent) {
    if (!isRecord(item)) continue;
    if (item['type'] === 'text' && typeof item['text'] === 'string') {
      parts.push(item['text']);
    } else if (item['type'] === 'file') {
      const label =
        asNonEmptyString(item['name']) ??
        asNonEmptyString(item['uri']) ??
        asNonEmptyString(item['path']) ??
        'attachment';
      parts.push(`[file: ${label}]`);
    }
  }
  return parts.join('\n');
}

export function firstLine(text: string): string {
  const line = text.split('\n', 1)[0]?.trim() ?? '';
  return line.length > 0 ? line : 'Background shell';
}

export function mapJobStatusToSpawnStatus(status: string): SpawnStatus {
  switch (status) {
    case 'running':
    case 'pending':
    case 'queued':
      return 'running';
    case 'completed':
    case 'succeeded':
    case 'done':
      return 'completed';
    case 'failed':
    case 'error':
      return 'failed';
    case 'cancelled':
    case 'canceled':
    case 'stopped':
    case 'interrupted':
      return 'stopped';
    default:
      return 'completed';
  }
}

export function isJobRunning(status: string): boolean {
  return status === 'running' || status === 'pending' || status === 'queued';
}

/** The server's start of a stretch and Isagi's sight of it are this close at most; a message sent mid-work moves neither. */
const sameStartMs = 1_000;

/**
 * A job's stretches after a reconnect. What Isagi watched is finer than what the server stores, so it stands; the
 * stored record only says how the job went on while the stream was down.
 */
function rehydratedStretches(
  watched: JobStretches | undefined,
  stored: JobStretches,
): JobStretches {
  const last = stored.at(-1);
  if (watched === undefined || last === undefined) return stored;
  const previous = watched.at(-1);
  // Prompted again while Isagi was away: the stretch it was watching ended unseen, before the newest one began.
  if (
    previous?.state === 'running' &&
    previous.startedAt !== null &&
    stored.length > 1 &&
    last.startedAt !== null &&
    last.startedAt - previous.startedAt > sameStartMs
  ) {
    return [...cutOffWork(watched, null), last];
  }
  // It went back to work, and maybe finished again, unseen.
  if (previous?.state === 'ended' && (last.startedAt ?? 0) >= previous.endedAt) {
    return [...watched, last];
  }
  switch (last.state) {
    case 'running':
      return resumeWork(watched, null);
    case 'ended':
      return endWork(watched, last.endedAt);
    case 'endUnknown':
      return cutOffWork(watched, last.lastSeenAt);
  }
}

export function childStateToSpawnRecord(child: OpenCodeChildState): SpawnRecord {
  return {
    id: child.childSessionId,
    kind: 'subagent',
    title: child.title,
    subtitle: child.agent,
    status: child.status,
    parentToolUseId: null,
    ...(child.toolUseId !== null ? { toolUseId: child.toolUseId } : {}),
    stretches: child.stretches,
    canReply: true,
    canStop: child.status === 'running',
    ...(child.prompt !== null ? { prompt: child.prompt } : {}),
    entries: child.entries,
  };
}

function appendChildEntry(
  entries: readonly LiveSdkEntry[],
  entry: LiveSdkEntry,
): readonly LiveSdkEntry[] {
  const next = [...entries, entry];
  return next.length > MAX_CHILD_ENTRIES ? next.slice(next.length - MAX_CHILD_ENTRIES) : next;
}

function activeNonDetachedRootJobs(state: OpenCodeTurnState): readonly OpenCodeActiveJob[] {
  const active: OpenCodeActiveJob[] = [];
  for (const [id, job] of state.activeJobs) {
    if (!state.detachedJobIds.has(id)) active.push(job);
  }
  return active;
}

function hasActiveNonDetachedRootJobs(state: OpenCodeTurnState): boolean {
  for (const id of state.activeJobs.keys()) {
    if (!state.detachedJobIds.has(id)) return true;
  }
  return false;
}

function hasActiveNonDetachedDescendantJobs(state: OpenCodeTurnState): boolean {
  for (const id of state.descendantJobIds) {
    if (!state.detachedJobIds.has(id)) return true;
  }
  return false;
}

function hasActiveNonDetachedJobs(state: OpenCodeTurnState): boolean {
  return hasActiveNonDetachedRootJobs(state) || hasActiveNonDetachedDescendantJobs(state);
}

function emitBackgroundTasksIfChanged(
  state: OpenCodeTurnState,
  events: LiveSdkSourceEvent[],
): OpenCodeTurnState {
  const active = activeNonDetachedRootJobs(state);
  const count = active.length;
  let shell = 0;
  let subagent = 0;
  for (const job of active) {
    if (job.kind === 'shell') shell += 1;
    else subagent += 1;
  }
  const byKind = buildBackgroundBreakdown({ shell, subagent });
  const key = byKind ? `${byKind.shell ?? 0}:${byKind.subagent ?? 0}:${byKind.workflow ?? 0}` : '';
  if (count === state.lastEmittedBgCount && key === state.lastEmittedBgKey) {
    return state;
  }
  events.push({
    _tag: 'BackgroundTasks',
    count,
    ...(byKind !== undefined ? { byKind } : {}),
  });
  return { ...state, lastEmittedBgCount: count, lastEmittedBgKey: key };
}

function emitRootEntryGuarded(
  state: OpenCodeTurnState,
  entry: LiveSdkEntry,
  events: LiveSdkSourceEvent[],
  dedupeKey?: string,
): OpenCodeTurnState {
  if (state.finalSettledEmitted) {
    return state;
  }
  if (dedupeKey !== undefined && state.emittedEntryKeys.has(dedupeKey)) {
    return state;
  }
  events.push({ _tag: 'Entry', entry });
  if (dedupeKey === undefined) return state;
  const nextKeys = new Set(state.emittedEntryKeys);
  nextKeys.add(dedupeKey);
  return { ...state, emittedEntryKeys: nextKeys };
}

function cancelFallbackIfArmed(
  state: OpenCodeTurnState,
  effects: OpenCodeTurnEffect[],
): OpenCodeTurnState {
  if (state.fallbackId === 0) return state;
  effects.push({ _tag: 'CancelFallback' });
  return { ...state, fallbackId: 0 };
}

function armFallback(state: OpenCodeTurnState, effects: OpenCodeTurnEffect[]): OpenCodeTurnState {
  const nextId = state.nextFallbackId;
  effects.push({
    _tag: 'StartFallback',
    fallbackId: nextId,
    delayMs: OPENCODE_SETTLE_FALLBACK_MS,
  });
  return {
    ...state,
    fallbackId: nextId,
    nextFallbackId: nextId + 1,
  };
}

function evaluateSettlement(
  state: OpenCodeTurnState,
  events: LiveSdkSourceEvent[],
  effects: OpenCodeTurnEffect[],
): OpenCodeTurnState {
  let next = state;
  if (!next.turnOpen || next.rootExecuting) {
    return cancelFallbackIfArmed(next, effects);
  }
  if (hasActiveNonDetachedRootJobs(next)) {
    return cancelFallbackIfArmed(next, effects);
  }
  if (hasActiveNonDetachedDescendantJobs(next)) {
    // Only refresh-known descendant jobs hold the turn: the 5 s fallback timer doubles as a
    // bounded poll timer (`FallbackElapsed` requests a fresh `RefreshJobs`) so silent grandchild
    // completion is rediscovered rather than holding forever.
    if (next.fallbackId === 0) {
      next = armFallback(next, effects);
    }
    return next;
  }
  if (next.pendingRootInboxIds.size > 0) {
    if (next.fallbackId === 0) {
      next = armFallback(next, effects);
    }
    return next;
  }

  // Conditions 1, 2, 3, and 4 all hold locally. Verify descendant jobs before settling.
  next = cancelFallbackIfArmed(next, effects);
  if (next.jobsRefreshPending) {
    return next;
  }
  if (!next.jobsVerifiedThisIdle && next.rootSessionId !== null) {
    const refreshId = next.nextJobsRefreshId;
    effects.push({ _tag: 'RefreshJobs', rootSessionId: next.rootSessionId, refreshId });
    return {
      ...next,
      jobsRefreshPending: true,
      jobsRefreshId: refreshId,
      nextJobsRefreshId: refreshId + 1,
      jobsRefreshFailed: false,
    };
  }

  events.push({ _tag: 'Settled' });
  if (next.rootSessionId !== null) {
    effects.push({ _tag: 'RefreshContext', rootSessionId: next.rootSessionId });
  }
  return {
    ...next,
    turnOpen: false,
    finalSettledEmitted: true,
    jobsVerifiedThisIdle: false,
    jobsRefreshFailed: false,
    rootThinkingActive: false,
    rootStreamingText: new Map(),
  };
}

function isUsageLimitError(err: {
  readonly type: string;
  readonly message: string;
  readonly status?: number | undefined;
}): boolean {
  if (err.status === 429) return true;
  const lowerType = err.type.toLowerCase();
  const lowerMsg = err.message.toLowerCase();
  return (
    lowerType.includes('rate_limit') ||
    lowerType.includes('rate-limit') ||
    lowerType.includes('usage_limit') ||
    lowerType.includes('quota') ||
    lowerMsg.includes('rate limit') ||
    lowerMsg.includes('usage limit')
  );
}

function stepChildSseEvent(
  state: OpenCodeTurnState,
  childId: string,
  event: OpenCodeV2Event,
  nowMs: number,
  events: LiveSdkSourceEvent[],
): OpenCodeTurnState {
  const child = state.children.get(childId);
  if (child === undefined) return state;

  const data = event.data;
  let updated: OpenCodeChildState = child;
  let changed = false;

  switch (event.type) {
    case 'session.text.started': {
      updated = { ...child, streamingText: '' };
      break;
    }
    case 'session.text.delta': {
      const delta = asString(data['delta']) ?? '';
      if (delta.length > 0) {
        updated = { ...child, streamingText: (child.streamingText ?? '') + delta };
      }
      break;
    }
    case 'session.text.ended': {
      const text = asString(data['text']) ?? child.streamingText ?? '';
      const entries =
        text.length > 0
          ? appendChildEntry(child.entries, {
              _tag: 'text',
              parentToolUseId: null,
              text,
              createdAt: nowMs,
            })
          : child.entries;
      updated = { ...child, streamingText: null, entries };
      changed = text.length > 0;
      break;
    }
    case 'session.tool.input.started': {
      const id = asNonEmptyString(data['id']);
      const name = asNonEmptyString(data['name']) ?? 'tool';
      if (id !== null) {
        const nextMeta = new Map(child.toolMeta);
        nextMeta.set(id, { name, inputJson: '', rawInput: {}, startedAt: nowMs });
        updated = { ...child, toolMeta: nextMeta };
      }
      break;
    }
    case 'session.tool.input.delta': {
      const id = asNonEmptyString(data['id']);
      const delta = asString(data['delta']) ?? '';
      if (id !== null && delta.length > 0) {
        const existing = child.toolMeta.get(id);
        if (existing && existing.inputJson.length < MAX_STREAMING_TOOL_INPUT_BYTES) {
          const nextMeta = new Map(child.toolMeta);
          nextMeta.set(id, {
            ...existing,
            inputJson: (existing.inputJson + delta).slice(0, MAX_STREAMING_TOOL_INPUT_BYTES),
          });
          updated = { ...child, toolMeta: nextMeta };
        }
      }
      break;
    }
    case 'session.tool.called': {
      const id = asNonEmptyString(data['id']);
      if (id !== null) {
        const existing = child.toolMeta.get(id);
        const name = existing?.name ?? asNonEmptyString(data['name']) ?? 'tool';
        const rawInput = isRecord(data['input']) ? data['input'] : {};
        const inputJson = JSON.stringify(rawInput);
        const nextMeta = new Map(child.toolMeta);
        nextMeta.set(id, {
          name,
          inputJson,
          rawInput,
          startedAt: existing?.startedAt ?? nowMs,
        });
        const entry = projectOpenCodeToolCallEntry({
          toolUseId: id,
          name,
          rawInput,
          inputJson,
          startedAt: existing?.startedAt ?? nowMs,
        });
        updated = {
          ...child,
          toolMeta: nextMeta,
          entries: appendChildEntry(child.entries, entry),
        };
        changed = true;
      }
      break;
    }
    case 'session.tool.success':
    case 'session.tool.failed': {
      const id = asNonEmptyString(data['id']);
      if (id !== null) {
        const isError = event.type === 'session.tool.failed';
        const meta = child.toolMeta.get(id);
        const toolName = meta?.name ?? 'tool';
        const content = isError
          ? ((isRecord(data['error']) ? asString(data['error']['message']) : null) ?? 'Tool failed')
          : flattenOpenCodeToolContent(data['content']);
        const metadata = isRecord(data['metadata']) ? data['metadata'] : null;
        const exitCode = asNumber(metadata?.['exit']);
        const entry = projectOpenCodeToolResultEntry({
          toolUseId: id,
          toolName,
          rawInput: { ...(meta?.rawInput ?? {}) },
          content,
          isError,
          exitCode,
          finishedAt: nowMs,
        });
        updated = {
          ...child,
          entries: appendChildEntry(child.entries, entry),
        };
        changed = true;
      }
      break;
    }
    case 'permission.asked': {
      const req = decodePermissionRequest(data);
      if (req === null) return state;
      const nextPerms = new Map(state.pendingPermissions);
      nextPerms.set(req.id, req);
      const toolMeta = req.sourceId !== null ? child.toolMeta.get(req.sourceId) : undefined;
      events.push({
        _tag: 'InteractionRequested',
        interaction: projectPermissionToInteraction(req, toolMeta, nowMs),
      });
      return { ...state, pendingPermissions: nextPerms };
    }
    case 'permission.replied': {
      const requestId = asNonEmptyString(data['requestID']) ?? asNonEmptyString(data['id']);
      if (requestId === null) return state;
      const nextPerms = new Map(state.pendingPermissions);
      nextPerms.delete(requestId);
      const nextSuppressed = new Set(state.suppressedInteractionResolutions);
      if (nextSuppressed.has(requestId)) {
        nextSuppressed.delete(requestId);
        return {
          ...state,
          pendingPermissions: nextPerms,
          suppressedInteractionResolutions: nextSuppressed,
        };
      }
      const reply = asNonEmptyString(data['reply']);
      events.push({
        _tag: 'InteractionResolved',
        requestId,
        kind: 'approval',
        outcome: reply === 'reject' ? 'denied' : 'approved',
      });
      return { ...state, pendingPermissions: nextPerms };
    }
    case 'form.created': {
      const form = decodeFormInfo(data['form']);
      if (form === null) return state;
      const nextForms = new Map(state.pendingForms);
      nextForms.set(form.id, form);
      events.push({
        _tag: 'InteractionRequested',
        interaction: projectFormToInteraction(form, nowMs),
      });
      return { ...state, pendingForms: nextForms };
    }
    case 'form.replied':
    case 'form.cancelled': {
      const formId = asNonEmptyString(data['id']);
      if (formId === null) return state;
      const nextForms = new Map(state.pendingForms);
      nextForms.delete(formId);
      const nextSuppressed = new Set(state.suppressedInteractionResolutions);
      if (nextSuppressed.has(formId)) {
        nextSuppressed.delete(formId);
        return {
          ...state,
          pendingForms: nextForms,
          suppressedInteractionResolutions: nextSuppressed,
        };
      }
      events.push({
        _tag: 'InteractionResolved',
        requestId: formId,
        kind: 'question',
        outcome: event.type === 'form.cancelled' ? 'cancelled' : 'answered',
      });
      return { ...state, pendingForms: nextForms };
    }
    case 'session.execution.started': {
      if (child.status !== 'running' || !isWorking(child.stretches)) {
        updated = {
          ...child,
          status: 'running',
          stretches: resumeWork(child.stretches, event.created ?? nowMs),
        };
        changed = true;
      }
      break;
    }
    case 'session.execution.succeeded': {
      updated = {
        ...child,
        status: 'completed',
        stretches: endWork(child.stretches, event.created ?? nowMs),
      };
      changed = true;
      break;
    }
    case 'session.execution.failed': {
      updated = {
        ...child,
        status: 'failed',
        stretches: endWork(child.stretches, event.created ?? nowMs),
      };
      changed = true;
      break;
    }
    case 'session.execution.interrupted': {
      updated = {
        ...child,
        status: 'stopped',
        stretches: endWork(child.stretches, event.created ?? nowMs),
      };
      changed = true;
      break;
    }
    default:
      return state;
  }

  const nextChildren = new Map(state.children);
  nextChildren.set(childId, updated);
  if (changed) {
    events.push({ _tag: 'SpawnUpserted', spawn: childStateToSpawnRecord(updated) });
  }
  return { ...state, children: nextChildren };
}

function eventSessionId(event: OpenCodeV2Event): string | null {
  const direct = asNonEmptyString(event.data['sessionID']);
  if (direct !== null) return direct;
  if (event.type === 'form.created') {
    const form = isRecord(event.data['form']) ? event.data['form'] : null;
    return asNonEmptyString(form?.['sessionID']);
  }
  if (event.type === 'shell.created') {
    const info = isRecord(event.data['info']) ? event.data['info'] : null;
    const meta = isRecord(info?.['metadata']) ? info['metadata'] : null;
    return asNonEmptyString(meta?.['sessionID']);
  }
  if (event.type === 'experimental.job.updated') {
    const info = isRecord(event.data['info']) ? event.data['info'] : null;
    return asNonEmptyString(info?.['sessionID']);
  }
  return null;
}

function stepSseEvent(
  state: OpenCodeTurnState,
  event: OpenCodeV2Event,
  nowMs: number,
  events: LiveSdkSourceEvent[],
  effects: OpenCodeTurnEffect[],
): OpenCodeTurnState {
  const data = event.data;

  // Global / server-level events
  if (event.type === 'agent.updated') {
    effects.push({ _tag: 'RefreshAgents' });
    return state;
  }

  // Own rewind suppression
  if (event.type.startsWith('session.revert.')) {
    return state;
  }
  if (state.rewindLatch && event.type.startsWith('session.execution.')) {
    return state;
  }

  // Direct child session creation
  if (event.type === 'session.created') {
    const childId = asNonEmptyString(data['sessionID']) ?? asNonEmptyString(data['id']);
    const parentId = asNonEmptyString(data['parentID']);
    if (childId !== null && parentId !== null && parentId === state.rootSessionId) {
      const existing = state.children.get(childId);
      const child: OpenCodeChildState = {
        childSessionId: childId,
        toolUseId: existing?.toolUseId ?? null,
        title: asNonEmptyString(data['title']) ?? existing?.title ?? 'Sub-agent',
        agent: asNonEmptyString(data['agent']) ?? existing?.agent ?? null,
        prompt: existing?.prompt ?? null,
        status: 'running',
        stretches: resumeWork(existing?.stretches ?? [], event.created ?? nowMs),
        entries: existing?.entries ?? [],
        streamingText: existing?.streamingText ?? null,
        toolMeta: existing?.toolMeta ?? new Map(),
      };
      const nextChildren = new Map(state.children);
      nextChildren.set(childId, child);
      events.push({ _tag: 'SpawnUpserted', spawn: childStateToSpawnRecord(child) });
      return { ...state, children: nextChildren, jobsVerifiedThisIdle: false };
    }
    return state;
  }

  // Background shell created
  if (event.type === 'shell.created') {
    const info = isRecord(data['info']) ? data['info'] : null;
    const meta = isRecord(info?.['metadata']) ? info['metadata'] : null;
    const shellSessionId = asNonEmptyString(meta?.['sessionID']);
    const shellId = asNonEmptyString(info?.['id']);
    if (shellId !== null && shellSessionId === state.rootSessionId) {
      const command = asNonEmptyString(info?.['command']) ?? '';
      const callId = asNonEmptyString(meta?.['callID']) ?? asNonEmptyString(meta?.['toolUseId']);
      const time = isRecord(info?.['time']) ? info['time'] : null;
      const startedAt = asNumber(time?.['started']) ?? nowMs;
      const spawn: SpawnRecord = {
        id: shellId,
        kind: 'shell',
        title: firstLine(command),
        subtitle: command || null,
        status: 'running',
        parentToolUseId: null,
        ...(callId !== null ? { toolUseId: callId } : {}),
        stretches: beginWork(startedAt),
        canReply: false,
        canStop: true,
        ...(command.length > 0 ? { command } : {}),
        outputTail: '',
      };
      const nextShells = new Map(state.shells);
      nextShells.set(shellId, spawn);
      const nextShellCalls = new Map(state.shellCallToId);
      if (callId !== null) nextShellCalls.set(callId, shellId);
      events.push({ _tag: 'SpawnUpserted', spawn });
      return {
        ...state,
        shells: nextShells,
        shellCallToId: nextShellCalls,
        jobsVerifiedThisIdle: false,
      };
    }
    return state;
  }

  // Job updates (root OR descendant)
  if (event.type === 'experimental.job.updated') {
    const job = decodeJobInfo(data['info']);
    if (job === null) return state;

    if (job.sessionID === state.rootSessionId) {
      let next = cancelFallbackIfArmed({ ...state, jobsVerifiedThisIdle: false }, effects);
      const running = isJobRunning(job.status);
      const spawnStatus = mapJobStatusToSpawnStatus(job.status);
      const nextActiveJobs = new Map(next.activeJobs);
      const jobKind: 'subagent' | 'shell' = job.kind === 'shell' ? 'shell' : 'subagent';
      if (running) {
        nextActiveJobs.set(job.id, {
          kind: jobKind,
          title: job.title,
          startedAt: job.startedAt ?? nowMs,
        });
      } else {
        nextActiveJobs.delete(job.id);
      }
      next = { ...next, activeJobs: nextActiveJobs };

      // Update corresponding child or shell spawn
      const targetChildId = job.childSessionID ?? (jobKind === 'subagent' ? job.id : null);
      if (targetChildId !== null && next.children.has(targetChildId)) {
        const child = next.children.get(targetChildId)!;
        const updatedChild: OpenCodeChildState = {
          ...child,
          status: spawnStatus,
          stretches: running
            ? resumeWork(child.stretches, nowMs)
            : endWork(child.stretches, job.completedAt ?? nowMs),
        };
        const nextChildren = new Map(next.children);
        nextChildren.set(targetChildId, updatedChild);
        next = { ...next, children: nextChildren };
        events.push({ _tag: 'SpawnUpserted', spawn: childStateToSpawnRecord(updatedChild) });
      }

      const targetShellId = job.shellID ?? (jobKind === 'shell' ? job.id : null);
      if (targetShellId !== null && next.shells.has(targetShellId)) {
        const shell = next.shells.get(targetShellId)!;
        const updatedShell: SpawnRecord = {
          ...shell,
          status: spawnStatus,
          stretches: running
            ? resumeWork(shell.stretches, nowMs)
            : endWork(shell.stretches, job.completedAt ?? nowMs),
          canStop: running,
        };
        const nextShells = new Map(next.shells);
        nextShells.set(targetShellId, updatedShell);
        next = { ...next, shells: nextShells };
        events.push({ _tag: 'SpawnUpserted', spawn: updatedShell });
      }

      next = emitBackgroundTasksIfChanged(next, events);
      return evaluateSettlement(next, events, effects);
    }

    // Descendant job (known direct child session)
    if (state.children.has(job.sessionID)) {
      let next = cancelFallbackIfArmed({ ...state, jobsVerifiedThisIdle: false }, effects);
      const nextDesc = new Set(next.descendantJobIds);
      if (isJobRunning(job.status)) {
        nextDesc.add(job.id);
      } else {
        nextDesc.delete(job.id);
      }
      next = { ...next, descendantJobIds: nextDesc };
      return evaluateSettlement(next, events, effects);
    }

    return state;
  }

  const sid = eventSessionId(event);
  if (sid === null) return state;

  // Direct child session event isolation (never emits root Entry / TextDelta / ToolCallDelta / ContextUpdated)
  if (sid !== state.rootSessionId) {
    if (state.children.has(sid)) {
      return stepChildSseEvent(state, sid, event, nowMs, events);
    }
    return state;
  }

  // Root session events
  let next = state;
  switch (event.type) {
    case 'session.execution.started': {
      // Invalidate any in-flight job refresh from the previous idle period.
      next = cancelFallbackIfArmed(
        {
          ...next,
          rootExecuting: true,
          turnOpen: true,
          finalSettledEmitted: false,
          jobsRefreshPending: false,
          jobsRefreshId: next.nextJobsRefreshId,
          nextJobsRefreshId: next.nextJobsRefreshId + 1,
          jobsVerifiedThisIdle: false,
          lastStepError: null,
        },
        effects,
      );
      return next;
    }

    case 'session.execution.succeeded': {
      next = { ...next, rootExecuting: false };
      return evaluateSettlement(next, events, effects);
    }

    case 'session.execution.interrupted': {
      const nextDetached = new Set(next.detachedJobIds);
      for (const id of next.activeJobs.keys()) nextDetached.add(id);
      for (const id of next.descendantJobIds) nextDetached.add(id);
      next = cancelFallbackIfArmed(
        {
          ...next,
          rootExecuting: false,
          detachedJobIds: nextDetached,
          pendingRootInboxIds: new Set(),
          jobsRefreshPending: false,
          jobsRefreshId: next.nextJobsRefreshId,
          nextJobsRefreshId: next.nextJobsRefreshId + 1,
          jobsVerifiedThisIdle: false,
          jobsRefreshFailed: false,
        },
        effects,
      );
      next = emitRootEntryGuarded(
        next,
        {
          _tag: 'turnEnd',
          parentToolUseId: null,
          outcome: 'interrupted',
          createdAt: nowMs,
        },
        events,
      );
      next = emitBackgroundTasksIfChanged(next, events);
      if (next.turnOpen || !next.finalSettledEmitted) {
        events.push({ _tag: 'Settled' });
        if (next.rootSessionId !== null) {
          effects.push({ _tag: 'RefreshContext', rootSessionId: next.rootSessionId });
        }
      }
      return {
        ...next,
        turnOpen: false,
        finalSettledEmitted: true,
        rootThinkingActive: false,
        rootStreamingText: new Map(),
      };
    }

    case 'session.execution.failed': {
      const rawErr = isRecord(data['error']) ? data['error'] : null;
      const errType =
        asNonEmptyString(rawErr?.['type']) ?? next.lastStepError?.type ?? 'provider.error';
      const errMessage =
        asNonEmptyString(rawErr?.['message']) ??
        next.lastStepError?.message ??
        'OpenCode execution failed.';
      const errStatus = asNumber(rawErr?.['status']) ?? next.lastStepError?.status;
      const retryAfterMs = asNumber(rawErr?.['retryAfterMs']) ?? next.lastStepError?.retryAfterMs;

      next = { ...next, rootExecuting: false, lastStepError: null };

      if (
        isUsageLimitError({ type: errType, message: errMessage, status: errStatus ?? undefined })
      ) {
        const resetsAt =
          retryAfterMs !== null && retryAfterMs !== undefined ? nowMs + retryAfterMs : null;
        effects.push({ _tag: 'QuotaObserved', rejected: true, resetsAt });
        next = emitRootEntryGuarded(
          next,
          {
            _tag: 'turnEnd',
            parentToolUseId: null,
            outcome: 'usage_limit',
            message: errMessage,
            ...(resetsAt !== null ? { resetsAt } : {}),
            createdAt: nowMs,
          },
          events,
        );
      } else {
        next = emitRootEntryGuarded(
          next,
          {
            _tag: 'turnEnd',
            parentToolUseId: null,
            outcome: 'api_error',
            message: errMessage,
            createdAt: nowMs,
          },
          events,
        );
        events.push({
          _tag: 'Notice',
          tone: 'warn',
          code: errType,
          text: errMessage,
          at: nowMs,
        });
      }

      return evaluateSettlement(next, events, effects);
    }

    case 'session.step.failed': {
      const rawErr = isRecord(data['error']) ? data['error'] : null;
      const errType = asNonEmptyString(rawErr?.['type']) ?? 'step.error';
      const errMessage = asNonEmptyString(rawErr?.['message']) ?? 'Step failed.';
      const status = asNumber(rawErr?.['status']) ?? undefined;
      const retryAfterMs = asNumber(rawErr?.['retryAfterMs']) ?? undefined;
      return {
        ...next,
        lastStepError: { type: errType, message: errMessage, status, retryAfterMs },
      };
    }

    case 'session.step.ended': {
      const tokens = isRecord(data['tokens']) ? data['tokens'] : null;
      if (tokens === null) return next;
      const inputTokens = asNumber(tokens['input']) ?? 0;
      const outputTokens = asNumber(tokens['output']) ?? 0;
      const cache = isRecord(tokens['cache']) ? tokens['cache'] : null;
      const cacheReadTokens = asNumber(cache?.['read']) ?? 0;
      const context = contextFromStepEnded({
        inputTokens,
        cacheReadTokens,
        outputTokens,
        maxTokens: next.activeModelLimitContext,
        autoCompactAtTokens: next.lastAutoCompactAtTokens,
      });
      events.push({
        _tag: 'ContextUpdated',
        context,
        sessionCostUsd: next.sessionCostUsd,
        cacheHitRate: next.cacheHitRate,
      });
      return { ...next, lastContext: context };
    }

    case 'session.usage.updated': {
      // Cumulative totals: update sessionCostUsd and cacheHitRate ONLY; never modify usedTokens/percentage.
      const cost = asNumber(data['cost']);
      const tokens = isRecord(data['tokens']) ? data['tokens'] : null;
      const cache = isRecord(tokens?.['cache']) ? tokens['cache'] : null;
      const inputTokens = asNumber(tokens?.['input']);
      const cacheReadTokens = asNumber(cache?.['read']);
      const nextCost = cost !== null ? cost : next.sessionCostUsd;
      const nextCacheHit =
        cacheReadTokens !== null && inputTokens !== null
          ? computeCacheHitRate(cacheReadTokens, inputTokens)
          : next.cacheHitRate;
      if (next.lastContext !== null) {
        events.push({
          _tag: 'ContextUpdated',
          context: next.lastContext,
          sessionCostUsd: nextCost,
          cacheHitRate: nextCacheHit,
        });
      }
      return {
        ...next,
        sessionCostUsd: nextCost,
        cacheHitRate: nextCacheHit,
      };
    }

    case 'session.text.started': {
      const msgId = asNonEmptyString(data['assistantMessageID']) ?? '';
      const ordinal = asNumber(data['ordinal']) ?? 0;
      const key = `${msgId}:${ordinal}`;
      const nextStreaming = new Map(next.rootStreamingText);
      nextStreaming.set(key, '');
      return { ...next, rootStreamingText: nextStreaming };
    }

    case 'session.text.delta': {
      if (next.finalSettledEmitted) return next;
      const msgId = asNonEmptyString(data['assistantMessageID']) ?? '';
      const ordinal = asNumber(data['ordinal']) ?? 0;
      const delta = asString(data['delta']) ?? '';
      if (delta.length === 0) return next;
      const key = `${msgId}:${ordinal}`;
      const nextStreaming = new Map(next.rootStreamingText);
      nextStreaming.set(key, (nextStreaming.get(key) ?? '') + delta);
      events.push({ _tag: 'TextDelta', parentToolUseId: null, delta });
      return { ...next, rootStreamingText: nextStreaming };
    }

    case 'session.text.ended': {
      const msgId = asNonEmptyString(data['assistantMessageID']) ?? '';
      const ordinal = asNumber(data['ordinal']) ?? 0;
      const streamKey = `${msgId}:${ordinal}`;
      const text = asString(data['text']) ?? next.rootStreamingText.get(streamKey) ?? '';
      const nextStreaming = new Map(next.rootStreamingText);
      nextStreaming.delete(streamKey);
      next = { ...next, rootStreamingText: nextStreaming };
      if (text.length === 0) return next;
      const dedupeKey = msgId.length > 0 ? `text:${msgId}:${ordinal}` : undefined;
      return emitRootEntryGuarded(
        next,
        { _tag: 'text', parentToolUseId: null, text, createdAt: nowMs },
        events,
        dedupeKey,
      );
    }

    case 'session.reasoning.started': {
      if (next.rootThinkingActive || next.finalSettledEmitted) return next;
      next = emitRootEntryGuarded(
        { ...next, rootThinkingActive: true },
        { _tag: 'thinking', parentToolUseId: null, summary: '', startedAt: nowMs },
        events,
      );
      return next;
    }

    case 'session.reasoning.ended': {
      const msgId = asNonEmptyString(data['assistantMessageID']) ?? '';
      const ordinal = asNumber(data['ordinal']) ?? 0;
      const summary = (asString(data['text']) ?? '').trim();
      next = { ...next, rootThinkingActive: false };
      if (summary.length === 0) return next;
      const dedupeKey = msgId.length > 0 ? `reasoning:${msgId}:${ordinal}` : undefined;
      return emitRootEntryGuarded(
        next,
        { _tag: 'thinking', parentToolUseId: null, summary, startedAt: nowMs },
        events,
        dedupeKey,
      );
    }

    case 'session.tool.input.started': {
      const id = asNonEmptyString(data['id']);
      const name = asNonEmptyString(data['name']) ?? 'tool';
      if (id === null) return next;
      const nextMeta = new Map(next.rootToolMeta);
      nextMeta.set(id, { name, inputJson: '', rawInput: {}, startedAt: nowMs });
      if (!next.finalSettledEmitted) {
        const classified = classifyStreamingToolCall(name, '');
        events.push({
          _tag: 'ToolCallDelta',
          parentToolUseId: null,
          toolUseId: id,
          name,
          category: toolCategoryHintForOpenCode(name) ?? classified.category,
          summary: classified.summary,
          startedAt: nowMs,
        });
      }
      return { ...next, rootToolMeta: nextMeta };
    }

    case 'session.tool.input.delta': {
      const id = asNonEmptyString(data['id']);
      const delta = asString(data['delta']) ?? '';
      if (id === null || delta.length === 0) return next;
      const existing = next.rootToolMeta.get(id);
      if (existing === undefined) return next;
      const nextInput = (existing.inputJson + delta).slice(0, MAX_STREAMING_TOOL_INPUT_BYTES);
      const nextMeta = new Map(next.rootToolMeta);
      nextMeta.set(id, { ...existing, inputJson: nextInput });
      if (!next.finalSettledEmitted) {
        const classified = classifyStreamingToolCall(existing.name, nextInput);
        events.push({
          _tag: 'ToolCallDelta',
          parentToolUseId: null,
          toolUseId: id,
          name: existing.name,
          category: toolCategoryHintForOpenCode(existing.name) ?? classified.category,
          summary: classified.summary,
          inputDelta: delta,
          startedAt: existing.startedAt,
        });
      }
      return { ...next, rootToolMeta: nextMeta };
    }

    case 'session.tool.called': {
      const id = asNonEmptyString(data['id']);
      if (id === null) return next;
      const existing = next.rootToolMeta.get(id);
      const name = existing?.name ?? asNonEmptyString(data['name']) ?? 'tool';
      const rawInput = isRecord(data['input']) ? data['input'] : {};
      const inputJson = JSON.stringify(rawInput);
      const startedAt = existing?.startedAt ?? nowMs;
      const nextMeta = new Map(next.rootToolMeta);
      nextMeta.set(id, { name, inputJson, rawInput, startedAt });
      const entry = projectOpenCodeToolCallEntry({
        toolUseId: id,
        name,
        rawInput,
        inputJson,
        startedAt,
      });
      next = { ...next, rootToolMeta: nextMeta };
      return emitRootEntryGuarded(next, entry, events, `toolCall:${id}`);
    }

    case 'session.tool.progress': {
      const id = asNonEmptyString(data['id']);
      const metadata = isRecord(data['metadata']) ? data['metadata'] : null;
      if (id === null || metadata === null) return next;
      const childSessionId = asNonEmptyString(metadata['sessionID']);
      if (childSessionId !== null) {
        const existingChild = next.children.get(childSessionId);
        if (existingChild && existingChild.toolUseId === null) {
          const updated: OpenCodeChildState = { ...existingChild, toolUseId: id };
          const nextChildren = new Map(next.children);
          nextChildren.set(childSessionId, updated);
          events.push({ _tag: 'SpawnUpserted', spawn: childStateToSpawnRecord(updated) });
          next = { ...next, children: nextChildren };
        }
      }
      const shellId = asNonEmptyString(metadata['shellID']);
      if (shellId !== null) {
        const nextShellCalls = new Map(next.shellCallToId);
        nextShellCalls.set(id, shellId);
        const existingShell = next.shells.get(shellId);
        if (existingShell && existingShell.toolUseId !== id) {
          const updatedShell: SpawnRecord = { ...existingShell, toolUseId: id };
          const nextShells = new Map(next.shells);
          nextShells.set(shellId, updatedShell);
          events.push({ _tag: 'SpawnUpserted', spawn: updatedShell });
          next = { ...next, shells: nextShells };
        }
        next = { ...next, shellCallToId: nextShellCalls };
      }
      return next;
    }

    case 'session.tool.success':
    case 'session.tool.failed': {
      const id = asNonEmptyString(data['id']);
      if (id === null) return next;
      const isError = event.type === 'session.tool.failed';
      const meta = next.rootToolMeta.get(id);
      const toolName = meta?.name ?? 'tool';
      const content = isError
        ? ((isRecord(data['error']) ? asString(data['error']['message']) : null) ?? 'Tool failed')
        : flattenOpenCodeToolContent(data['content']);
      const metadata = isRecord(data['metadata']) ? data['metadata'] : null;
      const exitCode = asNumber(metadata?.['exit']);

      // Link subagent child session if metadata or text carries sessionID
      const linkedChildId =
        asNonEmptyString(metadata?.['sessionID']) ??
        SUBAGENT_SESSION_ID_RE.exec(content)?.[1] ??
        null;
      if (linkedChildId !== null) {
        const existingChild = next.children.get(linkedChildId);
        if (existingChild && existingChild.toolUseId === null) {
          const updated: OpenCodeChildState = { ...existingChild, toolUseId: id };
          const nextChildren = new Map(next.children);
          nextChildren.set(linkedChildId, updated);
          events.push({ _tag: 'SpawnUpserted', spawn: childStateToSpawnRecord(updated) });
          next = { ...next, children: nextChildren };
        }
      }

      const entry = projectOpenCodeToolResultEntry({
        toolUseId: id,
        toolName,
        rawInput: { ...(meta?.rawInput ?? {}) },
        content,
        isError,
        exitCode,
        finishedAt: nowMs,
      });
      return emitRootEntryGuarded(next, entry, events, `toolResult:${id}`);
    }

    case 'session.compaction.started': {
      next = flushPendingOpenCodeCompaction(next, events);
      const rawReason = asNonEmptyString(data['reason']);
      const trigger: CompactionTrigger | null =
        rawReason === 'manual' || rawReason === 'auto' ? rawReason : null;
      const inputId = asNonEmptyString(data['inputID']);
      const startedAt = asNumber(event.created) ?? nowMs;
      const lookupId = next.nextCompactionLookupId;
      events.push({ _tag: 'CompactionState', compacting: true, startedAt });
      const needsLookup = inputId === null && next.rootSessionId !== null;
      if (needsLookup) {
        effects.push({
          _tag: 'LookupAutoCompactionId',
          rootSessionId: next.rootSessionId!,
          lookupId,
          startedAt,
        });
      }
      return {
        ...next,
        nextCompactionLookupId: lookupId + 1,
        activeCompaction: {
          lookupId,
          trigger,
          startedAt,
          resolvedId: inputId,
          lookupPending: needsLookup,
          pendingEntry: null,
        },
      };
    }

    case 'session.compaction.ended': {
      next = flushPendingOpenCodeCompaction(next, events);
      events.push({ _tag: 'CompactionState', compacting: false });
      const rawReason = asNonEmptyString(data['reason']);
      const trigger: CompactionTrigger | null =
        rawReason === 'manual' || rawReason === 'auto'
          ? rawReason
          : (next.activeCompaction?.trigger ?? null);
      const endedAt = asNumber(event.created) ?? nowMs;
      const durationMs =
        next.activeCompaction !== null
          ? Math.max(0, endedAt - next.activeCompaction.startedAt)
          : null;
      const active = next.activeCompaction;
      if (next.rootSessionId !== null) {
        effects.push({ _tag: 'RefreshContext', rootSessionId: next.rootSessionId });
      }
      if (active !== null && active.resolvedId !== null) {
        const entry: CompactionEntry = {
          _tag: 'compaction',
          parentToolUseId: null,
          id: active.resolvedId,
          trigger,
          before: null,
          after: null,
          durationMs,
          instructions: null,
          completedAt: endedAt,
        };
        return emitRootEntryGuarded(
          { ...next, activeCompaction: null, awaitingAfterCompaction: entry },
          entry,
          events,
          `compaction:${entry.id}`,
        );
      }
      if (active !== null && active.lookupPending) {
        const pendingEntry: CompactionEntry = {
          _tag: 'compaction',
          parentToolUseId: null,
          id: `opencode-compact-local-${active.lookupId}`,
          trigger,
          before: null,
          after: null,
          durationMs,
          instructions: null,
          completedAt: endedAt,
        };
        return {
          ...next,
          activeCompaction: { ...active, pendingEntry },
        };
      }
      // If the `started` lookup finished before the message was persisted (returning null),
      // retry once at `ended` before falling back to a local id.
      if (
        active !== null &&
        !active.lookupPending &&
        active.resolvedId === null &&
        next.rootSessionId !== null
      ) {
        const retryLookupId = next.nextCompactionLookupId;
        const pendingEntry: CompactionEntry = {
          _tag: 'compaction',
          parentToolUseId: null,
          id: `opencode-compact-local-${retryLookupId}`,
          trigger,
          before: null,
          after: null,
          durationMs,
          instructions: null,
          completedAt: endedAt,
        };
        effects.push({
          _tag: 'LookupAutoCompactionId',
          rootSessionId: next.rootSessionId,
          lookupId: retryLookupId,
          startedAt: active.startedAt,
        });
        return {
          ...next,
          nextCompactionLookupId: retryLookupId + 1,
          activeCompaction: {
            ...active,
            lookupId: retryLookupId,
            lookupPending: true,
            pendingEntry,
          },
        };
      }
      // Fallback when `started` wasn't seen or rootSessionId is absent: emit with a local id.
      const fallbackId = active?.lookupId ?? next.nextCompactionLookupId;
      const entry: CompactionEntry = {
        _tag: 'compaction',
        parentToolUseId: null,
        id: `opencode-compact-local-${fallbackId}`,
        trigger,
        before: null,
        after: null,
        durationMs,
        instructions: null,
        completedAt: endedAt,
      };
      return emitRootEntryGuarded(
        {
          ...next,
          activeCompaction: null,
          awaitingAfterCompaction: entry,
          nextCompactionLookupId:
            active === null ? next.nextCompactionLookupId + 1 : next.nextCompactionLookupId,
        },
        entry,
        events,
        `compaction:${entry.id}`,
      );
    }

    case 'session.compaction.failed': {
      next = flushPendingOpenCodeCompaction(next, events);
      events.push({ _tag: 'CompactionState', compacting: false });
      const rawErr = isRecord(data['error']) ? data['error'] : null;
      const errType = asNonEmptyString(rawErr?.['type']);
      if (errType === 'aborted') {
        events.push({
          _tag: 'Notice',
          tone: 'info',
          code: COMPACTION_NOTICE_CODES.interrupted,
          text: '',
          at: nowMs,
        });
      } else if (errType === 'compaction.unavailable') {
        events.push({
          _tag: 'Notice',
          tone: 'info',
          code: COMPACTION_NOTICE_CODES.nothingToCompact,
          text: '',
          at: nowMs,
        });
      } else {
        events.push({
          _tag: 'Notice',
          tone: 'warn',
          code: COMPACTION_NOTICE_CODES.failed,
          text: '',
          at: nowMs,
        });
      }
      return { ...next, activeCompaction: null, awaitingAfterCompaction: null, heldEvents: [] };
    }

    case 'session.retry.scheduled': {
      const attempt = asNumber(data['attempt']) ?? 1;
      return emitRootEntryGuarded(
        next,
        {
          _tag: 'status',
          parentToolUseId: null,
          text: `Retrying (attempt ${attempt})…`,
          createdAt: nowMs,
        },
        events,
      );
    }

    case 'session.inbox.enqueued': {
      const inboxId = asNonEmptyString(data['inboxID']);
      if (inboxId === null) return next;
      const item = isRecord(data['item']) ? data['item'] : null;
      const itemType = asNonEmptyString(item?.['type']);
      const payload = isRecord(item?.['payload']) ? item['payload'] : null;
      const nextPending = new Set(next.pendingRootInboxIds);
      nextPending.add(inboxId);
      next = cancelFallbackIfArmed(
        { ...next, pendingRootInboxIds: nextPending, jobsVerifiedThisIdle: false },
        effects,
      );

      // Synthetic shell completion populates the shell spawn's outputTail (never a prompt entry)
      if (itemType === 'synthetic' && payload !== null) {
        const meta = isRecord(payload['metadata']) ? payload['metadata'] : null;
        const source = asNonEmptyString(meta?.['source']);
        const shellId = asNonEmptyString(meta?.['shellID']);
        const text = asString(payload['text']) ?? '';
        if (source === 'shell' && shellId !== null && text.length > 0) {
          const existingShell = next.shells.get(shellId);
          if (existingShell !== undefined) {
            const updatedShell: SpawnRecord = { ...existingShell, outputTail: text };
            const nextShells = new Map(next.shells);
            nextShells.set(shellId, updatedShell);
            events.push({ _tag: 'SpawnOutputDelta', spawnId: shellId, delta: text });
            events.push({ _tag: 'SpawnUpserted', spawn: updatedShell });
            next = { ...next, shells: nextShells };
          }
        }
      }
      // Re-evaluate settlement so an idle turn with pending inbox items arms/resets the 5s fallback.
      return evaluateSettlement(next, events, effects);
    }

    case 'session.inbox.delivered': {
      const inboxId = asNonEmptyString(data['inboxID']);
      if (inboxId === null) return next;
      const nextPending = new Set(next.pendingRootInboxIds);
      nextPending.delete(inboxId);
      const nextInboxMap = new Map(next.inboxToPromptId);
      const cmdId = nextInboxMap.get(inboxId);
      const nextUnmapped = new Set(next.deliveredUnmappedInboxIds);
      if (cmdId !== undefined) {
        nextInboxMap.delete(inboxId);
        events.push({ _tag: 'Consumed', ids: [cmdId] });
      } else {
        nextUnmapped.add(inboxId);
      }
      next = {
        ...next,
        pendingRootInboxIds: nextPending,
        inboxToPromptId: nextInboxMap,
        deliveredUnmappedInboxIds: nextUnmapped,
      };
      return evaluateSettlement(next, events, effects);
    }

    case 'permission.asked': {
      const req = decodePermissionRequest(data);
      if (req === null) return next;
      const nextPerms = new Map(next.pendingPermissions);
      nextPerms.set(req.id, req);
      const toolMeta = req.sourceId !== null ? next.rootToolMeta.get(req.sourceId) : undefined;
      events.push({
        _tag: 'InteractionRequested',
        interaction: projectPermissionToInteraction(req, toolMeta, nowMs),
      });
      return { ...next, pendingPermissions: nextPerms };
    }

    case 'permission.replied': {
      const requestId = asNonEmptyString(data['requestID']) ?? asNonEmptyString(data['id']);
      if (requestId === null) return next;
      const nextPerms = new Map(next.pendingPermissions);
      nextPerms.delete(requestId);
      const nextSuppressed = new Set(next.suppressedInteractionResolutions);
      if (nextSuppressed.has(requestId)) {
        nextSuppressed.delete(requestId);
        return {
          ...next,
          pendingPermissions: nextPerms,
          suppressedInteractionResolutions: nextSuppressed,
        };
      }
      const reply = asNonEmptyString(data['reply']);
      const outcome = reply === 'reject' ? 'denied' : 'approved';
      events.push({
        _tag: 'InteractionResolved',
        requestId,
        kind: 'approval',
        outcome,
      });
      return { ...next, pendingPermissions: nextPerms };
    }

    case 'form.created': {
      const form = decodeFormInfo(data['form']);
      if (form === null) return next;
      const nextForms = new Map(next.pendingForms);
      nextForms.set(form.id, form);
      events.push({
        _tag: 'InteractionRequested',
        interaction: projectFormToInteraction(form, nowMs),
      });
      return { ...next, pendingForms: nextForms };
    }

    case 'form.replied':
    case 'form.cancelled': {
      const formId = asNonEmptyString(data['id']);
      if (formId === null) return next;
      const nextForms = new Map(next.pendingForms);
      nextForms.delete(formId);
      const nextSuppressed = new Set(next.suppressedInteractionResolutions);
      if (nextSuppressed.has(formId)) {
        nextSuppressed.delete(formId);
        return {
          ...next,
          pendingForms: nextForms,
          suppressedInteractionResolutions: nextSuppressed,
        };
      }
      events.push({
        _tag: 'InteractionResolved',
        requestId: formId,
        kind: 'question',
        outcome: event.type === 'form.cancelled' ? 'cancelled' : 'answered',
      });
      return { ...next, pendingForms: nextForms };
    }

    case 'session.agent.selected': {
      const agentId = asNonEmptyString(data['agent']);
      if (agentId === null) return next;
      const updatedSettings: SessionSettings = {
        ...next.currentSettings,
        options: { ...next.currentSettings.options, agent: agentId },
        effectiveOptions: { ...next.currentSettings.effectiveOptions, agent: agentId },
      };
      events.push({ _tag: 'SettingsChanged', settings: updatedSettings });
      return { ...next, currentSettings: updatedSettings };
    }

    case 'session.model.selected': {
      const model = decodeModelRef(data['model']);
      if (model === null) return next;
      const modelId = toOpenCodeModelId(model);
      const effort = model.variant && model.variant !== 'default' ? model.variant : null;
      const updatedSettings: SessionSettings = {
        ...next.currentSettings,
        model: modelId,
        effort,
      };
      events.push({ _tag: 'SettingsChanged', settings: updatedSettings });
      return { ...next, currentSettings: updatedSettings };
    }

    default:
      return next;
  }
}

function flushPendingOpenCodeCompaction(
  state: OpenCodeTurnState,
  events: LiveSdkSourceEvent[],
): OpenCodeTurnState {
  if (state.activeCompaction !== null && state.activeCompaction.pendingEntry !== null) {
    const prevEntry = state.activeCompaction.pendingEntry;
    const prevHeld = state.heldEvents;
    const next = emitRootEntryGuarded(
      { ...state, activeCompaction: null, heldEvents: [] },
      prevEntry,
      events,
      `compaction:${prevEntry.id}`,
    );
    events.push(...prevHeld);
    return next;
  }
  if (state.heldEvents.length > 0) {
    events.push(...state.heldEvents);
    return { ...state, heldEvents: [] };
  }
  return state;
}

/** Pure state transition function for the single OpenCode reducer fiber. */
export function stepOpenCodeTurn(
  state: OpenCodeTurnState,
  action: OpenCodeTurnAction,
): OpenCodeTurnStepResult {
  if (action._tag === 'AutoCompactionIdResolved') {
    const active = state.activeCompaction;
    if (active === null || active.lookupId !== action.lookupId) {
      return { state, events: [], effects: [] };
    }
    if (active.pendingEntry === null) {
      return {
        state: {
          ...state,
          activeCompaction: {
            ...active,
            resolvedId: action.compactionId,
            lookupPending: false,
          },
        },
        events: [],
        effects: [],
      };
    }
    const finalEntry: CompactionEntry = {
      ...active.pendingEntry,
      id: action.compactionId ?? active.pendingEntry.id,
    };
    const events: LiveSdkSourceEvent[] = [];
    const next = emitRootEntryGuarded(
      { ...state, activeCompaction: null, awaitingAfterCompaction: finalEntry, heldEvents: [] },
      finalEntry,
      events,
      `compaction:${finalEntry.id}`,
    );
    events.push(...state.heldEvents);
    return { state: next, events, effects: [] };
  }

  const prevLookupId =
    state.activeCompaction !== null && state.activeCompaction.pendingEntry !== null
      ? state.activeCompaction.lookupId
      : null;
  const inner = stepOpenCodeTurnInner(state, action);
  const nextHoldingSame =
    prevLookupId !== null &&
    inner.state.activeCompaction !== null &&
    inner.state.activeCompaction.pendingEntry !== null &&
    inner.state.activeCompaction.lookupId === prevLookupId;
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

function stepOpenCodeTurnInner(
  state: OpenCodeTurnState,
  action: Exclude<OpenCodeTurnAction, { readonly _tag: 'AutoCompactionIdResolved' }>,
): OpenCodeTurnStepResult {
  const events: LiveSdkSourceEvent[] = [];
  const effects: OpenCodeTurnEffect[] = [];

  switch (action._tag) {
    case 'SetRootSessionId':
      return { state: { ...state, rootSessionId: action.sessionId }, events, effects };

    case 'SetModelContextLimit':
      return { state: { ...state, activeModelLimitContext: action.limitContext }, events, effects };

    case 'SetCurrentSettings':
      return { state: { ...state, currentSettings: action.settings }, events, effects };

    case 'GetCurrentSettings':
      effects.push({
        _tag: 'ResolveSettings',
        reply: action.reply,
        settings: state.currentSettings,
      });
      return { state, events, effects };

    case 'AgentsRefreshed':
      events.push({
        _tag: 'SettingsChanged',
        settings: state.currentSettings,
        capabilities: action.capabilities,
      });
      return { state, events, effects };

    case 'SuppressInteractionResolution': {
      const nextSuppressed = new Set(state.suppressedInteractionResolutions);
      nextSuppressed.add(action.requestId);
      return {
        state: { ...state, suppressedInteractionResolutions: nextSuppressed },
        events,
        effects,
      };
    }

    case 'PromptAccepted': {
      const nextKeys = new Set(state.emittedEntryKeys);
      nextKeys.add(`prompt:${action.inboxId}`);
      const nextPromptToInbox = new Map(state.promptIdToInboxId);
      nextPromptToInbox.set(action.cmdId, action.inboxId);

      const nextUnmapped = new Set(state.deliveredUnmappedInboxIds);
      let nextPending = new Set(state.pendingRootInboxIds);
      const nextInboxToPrompt = new Map(state.inboxToPromptId);

      if (nextUnmapped.has(action.inboxId)) {
        // SSE `session.inbox.delivered` raced ahead of HTTP 200 `{ data: { id } }`
        nextUnmapped.delete(action.inboxId);
        events.push({ _tag: 'Consumed', ids: [action.cmdId] });
      } else {
        nextInboxToPrompt.set(action.inboxId, action.cmdId);
        nextPending.add(action.inboxId);
      }

      const nextState = evaluateSettlement(
        cancelFallbackIfArmed(
          {
            ...state,
            turnOpen: true,
            finalSettledEmitted: false,
            jobsVerifiedThisIdle: false,
            emittedEntryKeys: nextKeys,
            promptIdToInboxId: nextPromptToInbox,
            inboxToPromptId: nextInboxToPrompt,
            deliveredUnmappedInboxIds: nextUnmapped,
            pendingRootInboxIds: nextPending,
          },
          effects,
        ),
        events,
        effects,
      );
      return { state: nextState, events, effects };
    }

    case 'PromptRejected': {
      const turnRunning =
        state.rootExecuting || (state.turnOpen && hasActiveNonDetachedJobs(state));
      const rejected = commandRejectionEvents({
        turnRunning,
        code: action.code,
        text: action.text,
        at: action.nowMs,
      });
      for (const ev of rejected) events.push(ev);
      if (turnRunning) {
        return { state, events, effects };
      }
      const nextState = cancelFallbackIfArmed(
        {
          ...state,
          turnOpen: false,
          rootExecuting: false,
          finalSettledEmitted: true,
          pendingRootInboxIds: new Set(),
          rootThinkingActive: false,
          rootStreamingText: new Map(),
        },
        effects,
      );
      return { state: nextState, events, effects };
    }

    case 'ContextFetched': {
      const nextCacheHit = action.cacheHitRate ?? state.cacheHitRate;
      const nextCompact = action.autoCompactAtTokens ?? state.lastAutoCompactAtTokens;
      events.push({
        _tag: 'ContextUpdated',
        context: action.usage,
        sessionCostUsd: state.sessionCostUsd,
        cacheHitRate: nextCacheHit,
      });
      let nextAwaitingAfter = state.awaitingAfterCompaction;
      if (nextAwaitingAfter !== null && action.usage.usedTokens !== null) {
        events.push({
          _tag: 'CompactionUpdated',
          compaction: {
            ...nextAwaitingAfter,
            after: {
              tokens: action.usage.usedTokens,
              estimated: action.usage.estimated,
              groups: action.usage.groups !== null ? [...action.usage.groups.items] : null,
            },
          },
        });
        nextAwaitingAfter = null;
      }
      return {
        state: {
          ...state,
          lastContext: action.usage,
          lastAutoCompactAtTokens: nextCompact,
          cacheHitRate: nextCacheHit,
          awaitingAfterCompaction: nextAwaitingAfter,
        },
        events,
        effects,
      };
    }

    case 'JobsRefreshed': {
      // Ignore stale replies from a superseded refresh or after a new execution started.
      if (action.refreshId !== state.jobsRefreshId) {
        return { state, events, effects };
      }
      if (state.rootExecuting) {
        return { state: { ...state, jobsRefreshPending: false }, events, effects };
      }
      if (!action.ok) {
        // Refresh failed: keep SSE-known root jobs intact and arm the 5s fallback instead of settling early.
        const next: OpenCodeTurnState = {
          ...state,
          jobsRefreshPending: false,
          jobsVerifiedThisIdle: false,
          jobsRefreshFailed: true,
        };
        const armed =
          next.turnOpen && !hasActiveNonDetachedRootJobs(next) && next.fallbackId === 0
            ? armFallback(next, effects)
            : next;
        return { state: armed, events, effects };
      }

      // Keep SSE-known root jobs intact; reconcile descendant jobs from the refresh snapshot.
      const nextDesc = new Set<string>();
      for (const id of action.runningJobIds) {
        if (!state.activeJobs.has(id)) {
          nextDesc.add(id);
        }
      }
      let next: OpenCodeTurnState = {
        ...state,
        descendantJobIds: nextDesc,
        jobsRefreshPending: false,
        jobsVerifiedThisIdle: true,
        jobsRefreshFailed: false,
      };
      next = emitBackgroundTasksIfChanged(next, events);
      next = evaluateSettlement(next, events, effects);
      return { state: next, events, effects };
    }

    case 'HydratedDiff': {
      const { diff } = action;
      let next: OpenCodeTurnState = {
        ...state,
        rootExecuting: diff.rootExecuting,
        turnOpen: state.turnOpen || diff.rootExecuting,
        finalSettledEmitted: diff.rootExecuting ? false : state.finalSettledEmitted,
        jobsVerifiedThisIdle: !diff.rootExecuting,
        jobsRefreshPending: false,
        jobsRefreshId: state.nextJobsRefreshId,
        nextJobsRefreshId: state.nextJobsRefreshId + 1,
        jobsRefreshFailed: false,
      };

      // Emit unseen entries ONLY while a turn is open (§4.1 invariant)
      if (next.turnOpen && !next.finalSettledEmitted) {
        for (const item of diff.entries) {
          next = emitRootEntryGuarded(next, item.entry, events, item.key);
        }
      }

      // Reconcile children & shells
      const nextChildren = new Map(next.children);
      for (const [id, child] of diff.children) {
        nextChildren.set(id, {
          ...child,
          stretches: rehydratedStretches(next.children.get(id)?.stretches, child.stretches),
        });
      }
      const nextShells = new Map(next.shells);
      for (const [id, shell] of diff.shells) {
        nextShells.set(id, {
          ...shell,
          stretches: rehydratedStretches(next.shells.get(id)?.stretches, shell.stretches),
        });
      }
      for (const upd of diff.shellOutputUpdates) {
        const existing = nextShells.get(upd.shellId);
        if (existing && existing.outputTail !== upd.output) {
          const updatedShell = { ...existing, outputTail: upd.output };
          nextShells.set(upd.shellId, updatedShell);
          events.push({ _tag: 'SpawnUpserted', spawn: updatedShell });
        }
      }
      for (const spawn of diff.spawns) {
        const known = nextChildren.get(spawn.id) ?? nextShells.get(spawn.id);
        events.push({
          _tag: 'SpawnUpserted',
          spawn: known === undefined ? spawn : { ...spawn, stretches: known.stretches },
        });
      }

      // Reconcile running jobs
      const nextActive = new Map<string, OpenCodeActiveJob>();
      for (const [id, job] of next.activeJobs) {
        if (diff.runningJobIds.has(id)) nextActive.set(id, job);
      }
      const nextDesc = new Set<string>();
      for (const id of diff.runningJobIds) {
        if (!nextActive.has(id)) nextDesc.add(id);
      }

      // Reconcile pending interactions
      const nextPerms = new Map(next.pendingPermissions);
      for (const perm of diff.pendingPermissions) {
        if (!nextPerms.has(perm.id)) {
          nextPerms.set(perm.id, perm);
          const meta = perm.sourceId !== null ? next.rootToolMeta.get(perm.sourceId) : undefined;
          events.push({
            _tag: 'InteractionRequested',
            interaction: projectPermissionToInteraction(perm, meta, action.nowMs),
          });
        }
      }
      const nextForms = new Map(next.pendingForms);
      for (const form of diff.pendingForms) {
        if (!nextForms.has(form.id)) {
          nextForms.set(form.id, form);
          events.push({
            _tag: 'InteractionRequested',
            interaction: projectFormToInteraction(form, action.nowMs),
          });
        }
      }

      // Reconcile context
      if (diff.context !== null) {
        const cacheHit = diff.cacheHitRate ?? next.cacheHitRate;
        events.push({
          _tag: 'ContextUpdated',
          context: diff.context,
          sessionCostUsd: next.sessionCostUsd,
          cacheHitRate: cacheHit,
        });
        next = {
          ...next,
          lastContext: diff.context,
          lastAutoCompactAtTokens: diff.autoCompactAtTokens ?? next.lastAutoCompactAtTokens,
          cacheHitRate: cacheHit,
        };
      }

      next = {
        ...next,
        children: nextChildren,
        shells: nextShells,
        activeJobs: nextActive,
        descendantJobIds: nextDesc,
        pendingPermissions: nextPerms,
        pendingForms: nextForms,
      };
      next = emitBackgroundTasksIfChanged(next, events);
      next = evaluateSettlement(next, events, effects);
      return { state: next, events, effects };
    }

    case 'ChildPromptSent': {
      const child = state.children.get(action.spawnId);
      if (child === undefined) return { state, events, effects };
      const updated: OpenCodeChildState = {
        ...child,
        status: 'running',
        stretches: resumeWork(child.stretches, action.nowMs),
        entries: appendChildEntry(child.entries, {
          _tag: 'prompt',
          parentToolUseId: null,
          text: action.text,
          isMeta: false,
          delivery: 'steer',
          createdAt: action.nowMs,
        }),
      };
      const nextChildren = new Map(state.children);
      nextChildren.set(action.spawnId, updated);
      events.push({ _tag: 'SpawnUpserted', spawn: childStateToSpawnRecord(updated) });
      return { state: { ...state, children: nextChildren }, events, effects };
    }

    case 'FallbackElapsed': {
      if (state.fallbackId === 0 || state.fallbackId !== action.fallbackId) {
        return { state, events, effects };
      }
      if (!state.turnOpen || state.rootExecuting || hasActiveNonDetachedRootJobs(state)) {
        return { state: { ...state, fallbackId: 0 }, events, effects };
      }
      // If only refresh-known descendant jobs are holding the turn (and the previous refresh did
      // not fail), re-poll `RefreshJobs` so silent grandchild completion is discovered accurately.
      if (
        hasActiveNonDetachedDescendantJobs(state) &&
        !state.jobsRefreshFailed &&
        !state.jobsRefreshPending &&
        state.rootSessionId !== null
      ) {
        const refreshId = state.nextJobsRefreshId;
        effects.push({ _tag: 'RefreshJobs', rootSessionId: state.rootSessionId, refreshId });
        return {
          state: {
            ...state,
            fallbackId: 0,
            jobsRefreshPending: true,
            jobsRefreshId: refreshId,
            nextJobsRefreshId: refreshId + 1,
          },
          events,
          effects,
        };
      }
      effects.push({
        _tag: 'LogFallbackSettled',
        sessionId: state.rootSessionId,
        pendingInboxIds: [...state.pendingRootInboxIds],
      });
      events.push({ _tag: 'Settled' });
      if (state.rootSessionId !== null) {
        effects.push({ _tag: 'RefreshContext', rootSessionId: state.rootSessionId });
      }
      return {
        state: {
          ...state,
          fallbackId: 0,
          turnOpen: false,
          finalSettledEmitted: true,
          pendingRootInboxIds: new Set(),
          jobsVerifiedThisIdle: false,
          jobsRefreshFailed: false,
          rootThinkingActive: false,
          rootStreamingText: new Map(),
        },
        events,
        effects,
      };
    }

    case 'RewindStarted': {
      const next = cancelFallbackIfArmed({ ...state, rewindLatch: true }, effects);
      return { state: next, events, effects };
    }

    case 'RewindFinished': {
      const nextPromptToInbox = new Map<string, string>();
      if (action.survivingUserMessageIds !== undefined) {
        for (const [cmdId, inboxId] of state.promptIdToInboxId) {
          if (action.survivingUserMessageIds.has(inboxId)) {
            nextPromptToInbox.set(cmdId, inboxId);
          }
        }
      }
      return {
        state: {
          ...state,
          rewindLatch: false,
          rootExecuting: false,
          turnOpen: false,
          finalSettledEmitted: true,
          pendingRootInboxIds: new Set(),
          inboxToPromptId: new Map(),
          promptIdToInboxId: nextPromptToInbox,
          deliveredUnmappedInboxIds: new Set(),
          pendingPermissions: new Map(),
          pendingForms: new Map(),
          children: action.children ?? state.children,
          shells: action.shells ?? state.shells,
          emittedEntryKeys: action.emittedEntryKeys ?? state.emittedEntryKeys,
        },
        events,
        effects,
      };
    }

    case 'InterruptRequested': {
      if (state.rootExecuting) {
        effects.push({
          _tag: 'ResolveInterrupt',
          reply: action.reply,
          decision: 'active_execution',
        });
        return { state, events, effects };
      }
      if (state.turnOpen) {
        // Release held background-only wait locally; jobs stay visible/stoppable.
        const nextDetached = new Set(state.detachedJobIds);
        for (const id of state.activeJobs.keys()) nextDetached.add(id);
        for (const id of state.descendantJobIds) nextDetached.add(id);
        let next = cancelFallbackIfArmed(
          {
            ...state,
            detachedJobIds: nextDetached,
            pendingRootInboxIds: new Set(),
            jobsRefreshPending: false,
            jobsRefreshId: state.nextJobsRefreshId,
            nextJobsRefreshId: state.nextJobsRefreshId + 1,
            jobsVerifiedThisIdle: false,
            jobsRefreshFailed: false,
          },
          effects,
        );
        next = emitRootEntryGuarded(
          next,
          {
            _tag: 'turnEnd',
            parentToolUseId: null,
            outcome: 'interrupted',
            createdAt: action.nowMs,
          },
          events,
        );
        next = emitBackgroundTasksIfChanged(next, events);
        events.push({ _tag: 'Settled' });
        effects.push({
          _tag: 'ResolveInterrupt',
          reply: action.reply,
          decision: 'released_hold',
        });
        return {
          state: {
            ...next,
            turnOpen: false,
            finalSettledEmitted: true,
            rootThinkingActive: false,
            rootStreamingText: new Map(),
          },
          events,
          effects,
        };
      }
      effects.push({ _tag: 'ResolveInterrupt', reply: action.reply, decision: 'idle' });
      return { state, events, effects };
    }

    case 'SseEvent': {
      const next = stepSseEvent(state, action.event, action.nowMs, events, effects);
      return { state: next, events, effects };
    }
  }
}
