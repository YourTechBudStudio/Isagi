/**
 * Unified Pi `get_entries` active-branch walker and `AgentMessage[] -> LiveSdkEntry[]` projector
 * (`program-design.md` §3.6, §4.3).
 *
 * Reused across Resume `get_entries`, post-rewind `get_entries`, `/subagents-inspect-rpc` replies,
 * and foreground `pi-subagents` `details.results[].messages`. Pure plain TypeScript except for
 * `hydratePiSession` which reads `get_entries` + `get_session_stats` over `PiRpcClient`.
 */
import { Effect } from 'effect';

import { classifyToolCall, extractToolResultDetail } from '../../drivers/sdk/classifier.js';
import type {
  CompactionEntry,
  LiveSdkEntry,
  SessionContextUsage,
  SessionUsageTotals,
  SpawnRecord,
  ToolCategory,
} from '../../drivers/sdk/contract.js';
import { beginWork, cutOffWork } from '../../drivers/sdk/job-stretches.js';
import { boundStart, oneThinkingPerStretch, WorkerSetupError } from '../../drivers/sdk/shared.js';
import {
  contextFromPiSessionStats,
  estimatePiMessagesContext,
  parsePiSessionStats,
} from './capabilities.js';
import { asFiniteNumber as asNumber, asRecord, asString, extractTextFromContent } from './json.js';
import type { PiRpcClient } from './rpc.js';
import {
  projectForegroundSubagentResult,
  toolEndIndicatesPiSubagents,
  type ForegroundSubagentProjection,
} from './subagents.js';

export interface PiEntry {
  readonly id?: string | undefined;
  readonly parentId?: string | null | undefined;
  readonly type: string;
  readonly timestamp?: string | undefined;
  readonly message?: Readonly<Record<string, unknown>> | undefined;
  readonly summary?: string | undefined;
  readonly firstKeptEntryId?: string | undefined;
  readonly tokensBefore?: number | undefined;
}

export interface ParsedGetEntries {
  readonly entries: readonly PiEntry[];
  readonly leafId: string | null;
}

export interface PiMessageInput {
  readonly message: Readonly<Record<string, unknown>>;
  readonly entryId?: string | undefined;
  readonly timestampMs?: number | null | undefined;
}

export interface ProjectedPiHistory {
  readonly entries: readonly LiveSdkEntry[];
  readonly spawns: readonly SpawnRecord[];
  readonly foregroundTranscripts: ReadonlyMap<string, ForegroundSubagentProjection['transcripts']>;
  readonly promptEntryIds: ReadonlySet<string>;
}

export interface HydratedPiSession {
  readonly history: readonly LiveSdkEntry[];
  readonly spawns: readonly SpawnRecord[];
  readonly foregroundTranscripts: ReadonlyMap<string, ForegroundSubagentProjection['transcripts']>;
  readonly promptEntryIds: ReadonlySet<string>;
  readonly lastSeenEntryId: string | null;
  readonly context: SessionContextUsage | null;
  readonly sessionUsage: SessionUsageTotals | null;
  readonly piSubagentsDetected: boolean;
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.length > 0) {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

export function parseGetEntriesResponse(raw: unknown): ParsedGetEntries {
  const rec = asRecord(raw);
  const rawEntries = Array.isArray(rec?.entries) ? rec.entries : [];
  const entries: PiEntry[] = [];
  for (const item of rawEntries) {
    const obj = asRecord(item);
    if (!obj || typeof obj.type !== 'string') continue;
    const msg = asRecord(obj.message) ?? undefined;
    entries.push({
      id: typeof obj.id === 'string' ? obj.id : undefined,
      parentId:
        typeof obj.parentId === 'string' ? obj.parentId : obj.parentId === null ? null : undefined,
      type: obj.type,
      timestamp: typeof obj.timestamp === 'string' ? obj.timestamp : undefined,
      message: msg,
      ...(typeof obj.summary === 'string' ? { summary: obj.summary } : {}),
      ...(typeof obj.firstKeptEntryId === 'string'
        ? { firstKeptEntryId: obj.firstKeptEntryId }
        : {}),
      ...(typeof obj.tokensBefore === 'number' && Number.isFinite(obj.tokensBefore)
        ? { tokensBefore: obj.tokensBefore }
        : {}),
    });
  }
  const leafId = typeof rec?.leafId === 'string' && rec.leafId.length > 0 ? rec.leafId : null;
  return { entries, leafId };
}

/** Walks the active branch from `leafId` back to the root via `parentId`, returning entries in ascending order. */
export function walkActivePiBranch(
  entries: readonly PiEntry[],
  leafId: string | null,
): readonly PiEntry[] {
  if (entries.length === 0) return [];
  const byId = new Map<string, PiEntry>();
  let fallbackLeaf: string | null = null;
  for (const entry of entries) {
    if (entry.id) {
      byId.set(entry.id, entry);
      fallbackLeaf = entry.id;
    }
  }
  const startId = leafId && byId.has(leafId) ? leafId : fallbackLeaf;
  if (!startId) return entries;

  const branch: PiEntry[] = [];
  const seen = new Set<string>();
  let currentId: string | null = startId;
  while (currentId) {
    if (seen.has(currentId)) break;
    seen.add(currentId);
    const entry = byId.get(currentId);
    if (!entry) break;
    branch.push(entry);
    currentId = entry.parentId ?? null;
  }
  branch.reverse();
  return branch;
}

function hasImageContent(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  return content.some((part) => {
    const rec = asRecord(part);
    return rec?.type === 'image';
  });
}

function serializeToolInput(rawInput: unknown): {
  readonly rawObj: Record<string, unknown>;
  readonly inputJson: string;
} {
  const rawObj = asRecord(rawInput) ?? {};
  try {
    return { rawObj, inputJson: JSON.stringify(rawObj) };
  } catch {
    return { rawObj, inputJson: '{}' };
  }
}

export type PiHistoryInput =
  | PiMessageInput
  | { readonly compactionEntry: CompactionEntry }
  | Readonly<Record<string, unknown>>;

/**
 * When an assistant message was complete, which is when its tools start. Pi stamps a message as it
 * begins, so without a measured duration the end is unknown: the span would count the model's own time.
 */
function messageEndedAt(message: Readonly<Record<string, unknown>>): number | null {
  const beganAt = parseTimestampMs(message.timestamp);
  const durationMs = asNumber(message.durationMs);
  return beganAt === null || durationMs === null ? null : beganAt + durationMs;
}

/**
 * Unified projector converting Pi `AgentMessage[]` into `LiveSdkEntry[]` (and optional spawns for
 * hydrated `pi-subagents` tool results).
 *
 * Used for Resume `get_entries`, post-rewind `get_entries`, `/subagents-inspect-rpc`, and
 * foreground `pi-subagents` `details.results[].messages`.
 */
export function projectPiMessagesToEntries(
  messages: readonly PiHistoryInput[],
  options?: {
    readonly fallbackText?: string | undefined;
    readonly collectSpawns?: boolean | undefined;
  },
): ProjectedPiHistory {
  const rawEntries: LiveSdkEntry[] = [];
  const spawns = new Map<string, SpawnRecord>();
  const foregroundTranscripts = new Map<string, ForegroundSubagentProjection['transcripts']>();
  const promptEntryIds = new Set<string>();
  const toolMeta = new Map<
    string,
    {
      readonly name: string;
      readonly category: ToolCategory;
      readonly rawInput: Record<string, unknown>;
      readonly startedAt: number | null;
    }
  >();

  for (const item of messages) {
    if ('compactionEntry' in item && item.compactionEntry !== undefined) {
      rawEntries.push(item.compactionEntry as CompactionEntry);
      continue;
    }
    const wrapped = 'message' in item && asRecord(item.message) !== null;
    const message = wrapped
      ? (item as PiMessageInput).message
      : (item as Readonly<Record<string, unknown>>);
    const entryId = wrapped ? (item as PiMessageInput).entryId : undefined;
    /** When a stored session wrote the message, which is once it was complete. */
    const recordedAt = wrapped ? (item as PiMessageInput).timestampMs : undefined;
    const timestampMs = recordedAt ?? parseTimestampMs(message.timestamp);

    const role = asString(message.role);
    if (!role || role === 'system' || role === 'custom') continue;

    if (role === 'user') {
      const text = extractTextFromContent(message.content);
      const imageOnly = text.trim().length === 0 && hasImageContent(message.content);
      if (text.trim().length === 0 && !imageOnly) continue;
      if (entryId) promptEntryIds.add(entryId);
      rawEntries.push({
        _tag: 'prompt',
        ...(entryId ? { id: entryId } : {}),
        parentToolUseId: null,
        text: imageOnly ? '[image]' : text,
        isMeta: false,
      });
      continue;
    }

    if (role === 'assistant') {
      const content = message.content;
      if (typeof content === 'string') {
        if (content.length > 0) {
          rawEntries.push({ _tag: 'text', parentToolUseId: null, text: content });
        }
        continue;
      }
      if (!Array.isArray(content)) continue;
      const calledAt = recordedAt ?? messageEndedAt(message);
      for (const part of content) {
        const rec = asRecord(part);
        if (!rec) continue;
        const partType = asString(rec.type);
        if (partType === 'thinking') {
          const text = asString(rec.thinking) ?? asString(rec.text) ?? '';
          rawEntries.push({
            _tag: 'thinking',
            parentToolUseId: null,
            summary: text.trim(),
          });
        } else if (partType === 'text') {
          const text = asString(rec.text) ?? '';
          if (text.length > 0) {
            rawEntries.push({ _tag: 'text', parentToolUseId: null, text });
          }
        } else if (partType === 'toolCall' || partType === 'tool_use') {
          const toolUseId = asString(rec.id) ?? asString(rec.toolCallId) ?? '';
          const name = asString(rec.name) ?? 'tool';
          const { rawObj, inputJson } = serializeToolInput(rec.arguments ?? rec.input);
          const classified = classifyToolCall({
            toolUseId: toolUseId || `${name}:${rawEntries.length}`,
            name,
            rawInput: rawObj,
            inputText: inputJson,
            parentToolUseId: null,
            startedAt: calledAt,
          });
          if (toolUseId) {
            toolMeta.set(toolUseId, {
              name,
              category: classified.category,
              rawInput: rawObj,
              startedAt: calledAt,
            });
          }
          const bounded = boundStart(inputJson);
          rawEntries.push({
            _tag: 'toolCall',
            parentToolUseId: null,
            toolUseId: toolUseId || `${name}:${rawEntries.length}`,
            name,
            input: bounded.text,
            truncated: bounded.truncated,
            category: classified.category,
            summary: classified.summary,
            startedAt: calledAt ?? undefined,
          });
        }
      }
      continue;
    }

    if (role === 'toolResult' || role === 'tool') {
      const toolUseId = asString(message.toolCallId) ?? asString(message.toolUseId) ?? '';
      const meta = toolUseId ? toolMeta.get(toolUseId) : undefined;
      const toolName = asString(message.toolName) ?? meta?.name ?? 'tool';
      const isError = message.isError === true;
      const outputText = extractTextFromContent(message.content);
      const bounded = boundStart(outputText);
      const detail = extractToolResultDetail({
        category: meta?.category ?? 'cmd',
        toolName,
        rawInput: meta?.rawInput,
        content: bounded.text,
      });

      rawEntries.push({
        _tag: 'toolResult',
        parentToolUseId: null,
        toolUseId,
        content: bounded.text,
        truncated: bounded.truncated,
        isError,
        ...(detail ? { detail } : {}),
        finishedAt: timestampMs ?? undefined,
        // Pi writes parallel results together, once the slowest is done, so its own measurement matters.
        durationMs: asNumber(message.durationMs) ?? undefined,
      });

      if (options?.collectSpawns && toolEndIndicatesPiSubagents(toolName, message.details)) {
        const details = asRecord(message.details)!;
        const asyncId = asString(details.asyncId);
        if (asyncId) {
          // Restored async runs with no live run project as `stopped`/terminal, never `running`.
          const status = 'stopped' as const;
          const label =
            asString(details.label) ??
            asString(details.agent) ??
            asString(details.mode) ??
            'Sub-agent';
          spawns.set(asyncId, {
            id: asyncId,
            kind: 'workflow',
            title: label,
            subtitle: asString(details.mode) ?? null,
            status,
            parentToolUseId: null,
            ...(toolUseId ? { toolUseId } : {}),
            // Its result only reports the launch; nothing in the session says when the run ended.
            stretches: cutOffWork(beginWork(meta?.startedAt ?? timestampMs), null),
            canReply: false,
            canStop: false,
            workflow: {
              runId: asyncId,
              taskId: null,
              workflowName: label,
              tabs: ['ledger', 'timeline'],
              script: null,
              scriptLanguage: 'text',
              phases: [{ index: 0, title: 'Agents', kind: asString(details.mode) ?? null }],
              agents: [],
              totalTokens: null,
              totalToolCalls: null,
              summary: null,
            },
          });
        } else {
          const fg = projectForegroundSubagentResult({
            toolUseId: toolUseId || `fg-${timestampMs}`,
            details,
            startedAt: meta?.startedAt ?? null,
            endedAt: timestampMs,
          });
          if (fg) {
            spawns.set(fg.spawn.id, fg.spawn);
            foregroundTranscripts.set(fg.spawn.id, fg.transcripts);
          }
        }
      }
    }
  }

  if (rawEntries.length === 0 && options?.fallbackText && options.fallbackText.trim().length > 0) {
    rawEntries.push({
      _tag: 'text',
      parentToolUseId: null,
      text: options.fallbackText,
    });
  }

  return {
    entries: oneThinkingPerStretch(rawEntries),
    spawns: [...spawns.values()],
    foregroundTranscripts,
    promptEntryIds,
  };
}

/** Projects active-branch `PiEntry[]` into history, spawns, and prompt entry IDs. */
export function projectPiEntriesToHistory(
  entries: readonly PiEntry[],
  leafId: string | null,
): ProjectedPiHistory & {
  readonly lastSeenEntryId: string | null;
  readonly piSubagentsDetected: boolean;
} {
  const branch = walkActivePiBranch(entries, leafId);
  const historyInputs: PiHistoryInput[] = [];
  let lastSeenEntryId: string | null = leafId;
  let piSubagentsDetected = false;

  for (let i = 0; i < branch.length; i += 1) {
    const entry = branch[i]!;
    if (entry.id) lastSeenEntryId = entry.id;
    if (entry.type === 'compaction') {
      const completedAt = parseTimestampMs(entry.timestamp);
      historyInputs.push({
        compactionEntry: {
          _tag: 'compaction',
          parentToolUseId: null,
          id: entry.id ?? `pi-compact-${i}`,
          trigger: null,
          before:
            typeof entry.tokensBefore === 'number' && Number.isFinite(entry.tokensBefore)
              ? { tokens: entry.tokensBefore, estimated: false, groups: null }
              : null,
          after: null,
          durationMs: null,
          instructions: null,
          completedAt,
        },
      });
      continue;
    }
    if (entry.type !== 'message' || !entry.message) continue;
    const role = asString(entry.message.role);
    if (
      (role === 'toolResult' || role === 'tool') &&
      toolEndIndicatesPiSubagents(entry.message.toolName, entry.message.details)
    ) {
      piSubagentsDetected = true;
    }
    historyInputs.push({
      message: entry.message,
      entryId: entry.id,
      timestampMs: parseTimestampMs(entry.timestamp),
    });
  }

  const projected = projectPiMessagesToEntries(historyInputs, {
    collectSpawns: true,
  });

  return {
    ...projected,
    lastSeenEntryId,
    piSubagentsDetected,
  };
}

/**
 * Hydrates a resumed Pi session via `get_entries` and `get_session_stats`.
 * Fails with `WorkerSetupError('SessionUnreadable')` if `get_entries` fails.
 */
export function hydratePiSession(
  rpc: PiRpcClient,
  sessionId: string,
  activeModelContextWindow: number = 0,
): Effect.Effect<HydratedPiSession, WorkerSetupError> {
  return Effect.gen(function* () {
    const rawEntries = yield* rpc
      .request('get_entries')
      .pipe(
        Effect.mapError(() => new WorkerSetupError({ sessionId, reason: 'SessionUnreadable' })),
      );
    const { entries, leafId } = parseGetEntriesResponse(rawEntries);
    const projected = projectPiEntriesToHistory(entries, leafId);

    const rawStats = yield* rpc
      .request('get_session_stats')
      .pipe(
        Effect.catch((fault) =>
          Effect.logDebug('Pi hydrate get_session_stats failed; continuing without context').pipe(
            Effect.annotateLogs({ harness: 'pi', sessionId, reason: fault.reason }),
            Effect.as(null),
          ),
        ),
      );
    const stats = parsePiSessionStats(rawStats);
    const rawMessages = yield* rpc
      .request('get_messages')
      .pipe(Effect.catch(() => Effect.succeed(null)));
    const messagesEstimate = estimatePiMessagesContext(rawMessages);
    const usage = stats
      ? contextFromPiSessionStats(stats, activeModelContextWindow, { messagesEstimate })
      : null;

    return {
      history: projected.entries,
      spawns: projected.spawns,
      foregroundTranscripts: projected.foregroundTranscripts,
      promptEntryIds: projected.promptEntryIds,
      lastSeenEntryId: projected.lastSeenEntryId,
      context: usage?.context ?? null,
      sessionUsage:
        usage === null
          ? null
          : {
              costUsd: usage.sessionCostUsd,
              tokens: usage.sessionTokens,
              cacheHitRate: usage.cacheHitRate,
            },
      piSubagentsDetected: projected.piSubagentsDetected,
    };
  });
}
