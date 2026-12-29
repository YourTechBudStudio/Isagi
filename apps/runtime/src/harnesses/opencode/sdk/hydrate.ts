/**
 * OpenCode v2 REST session hydration (`program-design.md` §3.3, §4.2, D-8, D-9).
 *
 * Handles cursor pagination (`order=desc&limit=200` -> `?cursor=<next>&limit=200`, never combining
 * `cursor` with `order`), single reversal to log order, per-type `text`/`reasoning` ordinal dedupe
 * keys, `mode: 'resume' | 'reconnect'` mid-step gating, `@isagi-<n>` alias normalization, terminal
 * restored spawns, surviving-child rewind filtering, and synthetic shell `outputTail`.
 */
import { Effect } from 'effect';

import { buildShellSpawn } from '../../drivers/sdk/classifier.js';
import type {
  CompactionTrigger,
  ContextSize,
  LiveSdkEntry,
  ModelCapability,
  SessionContextUsage,
  SpawnRecord,
  SpawnStatus,
} from '../../drivers/sdk/contract.js';
import {
  beginWork,
  cutOffWork,
  endWork,
  resumeWork,
  type JobStretches,
} from '../../drivers/sdk/job-stretches.js';
import { WorkerSetupError } from '../../drivers/sdk/shared.js';
import {
  contextFromUsageEndpoint,
  normalizeStoredAliasModel,
  toOpenCodeModelId,
  type OpenCodeContextCalibration,
} from './capabilities.js';
import {
  asNonEmptyString,
  asNumber,
  asString,
  decodeModelRef,
  isRecord,
  OpenCodeHttpError,
  type OpenCodeClient,
  type OpenCodeClientError,
  type OpenCodeFormInfo,
  type OpenCodeJobInfo,
  type OpenCodeModelRef,
  type OpenCodePermissionRequest,
  type OpenCodeSessionInfo,
  type UnknownRecord,
} from './client.js';
import {
  childStateToSpawnRecord,
  firstLine,
  flattenOpenCodeToolContent,
  isJobRunning,
  mapJobStatusToSpawnStatus,
  projectOpenCodeToolCallEntry,
  projectOpenCodeToolResultEntry,
  SUBAGENT_SESSION_ID_RE,
  type OpenCodeChildState,
  type OpenCodeHydrationDiff,
} from './turn.js';

export const OPENCODE_ROOT_MESSAGE_CAP = 2_000;
export const OPENCODE_CHILD_MESSAGE_CAP = 200;
export const OPENCODE_MAX_HYDRATED_CHILDREN = 20;
const OPENCODE_PAGE_LIMIT = 200;

export function extractLatestAssistantModelFromMessages(
  messages: readonly UnknownRecord[],
): ReturnType<typeof decodeModelRef> {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || msg['type'] !== 'assistant') continue;
    const model = decodeModelRef(msg['model']);
    if (model !== null) return model;
  }
  return null;
}

export interface ProjectedMessagesResult {
  readonly entries: readonly { readonly key: string; readonly entry: LiveSdkEntry }[];
  readonly shellOutputs: ReadonlyMap<string, string>;
  readonly referencedChildIds: ReadonlySet<string>;
  readonly childToolUseIds: ReadonlyMap<string, string>;
  readonly shellMetaById: ReadonlyMap<
    string,
    { readonly toolUseId: string; readonly command: string; readonly startedAt: number | null }
  >;
  readonly turnOpeningUserMessageIds: readonly string[];
  readonly allUserMessageIds: readonly string[];
}

/**
 * Paginates `GET /api/session/{id}/message` backwards (`order=desc&limit=200`, then
 * `?cursor=<next>&limit=200` without `order`), stopping on empty page, nullish cursor, or cap,
 * and reverses once into ascending log order (never sorting by `id`).
 */
export function fetchPaginatedOpenCodeMessages(
  client: Pick<OpenCodeClient, 'listMessages'>,
  sessionId: string,
  maxMessages: number,
): Effect.Effect<readonly UnknownRecord[], OpenCodeClientError> {
  return Effect.gen(function* () {
    const collected: UnknownRecord[] = [];
    let cursor: string | undefined;

    while (collected.length < maxMessages) {
      const remaining = maxMessages - collected.length;
      const page = yield* client.listMessages(sessionId, {
        ...(cursor !== undefined ? { cursor } : {}),
        limit: Math.min(OPENCODE_PAGE_LIMIT, remaining),
      });
      if (page.data.length === 0) break;
      collected.push(...page.data);
      if (page.nextCursor === null) break;
      cursor = page.nextCursor;
    }

    const bounded = collected.length > maxMessages ? collected.slice(0, maxMessages) : collected;
    return bounded.reverse();
  });
}

function extractMessageTimestamp(msg: UnknownRecord): number | undefined {
  const time = isRecord(msg['time']) ? msg['time'] : null;
  return (
    asNumber(time?.['created']) ??
    asNumber(time?.['completed']) ??
    asNumber(msg['created']) ??
    undefined
  );
}

function extractAssistantInputTokens(msg: UnknownRecord): number | null {
  const tokens = isRecord(msg['tokens']) ? msg['tokens'] : null;
  if (!tokens) return null;
  const input = asNumber(tokens['input']) ?? 0;
  const cache = isRecord(tokens['cache']) ? tokens['cache'] : null;
  const cacheRead = asNumber(cache?.['read']) ?? 0;
  const cacheWrite = asNumber(cache?.['write']) ?? 0;
  const total = input + cacheRead + cacheWrite;
  return total > 0 ? total : null;
}

/**
 * Pure message projector shared by Resume hydration (`mode: 'resume'`) and SSE reconnect diffing
 * (`mode: 'reconnect'`). Maintains separate per-type `text` and `reasoning` ordinals per assistant
 * message to match live SSE dedupe keys.
 */
export function projectOpenCodeMessagesToEntries(
  messages: readonly UnknownRecord[],
  mode: 'resume' | 'reconnect',
): ProjectedMessagesResult {
  const entries: { readonly key: string; readonly entry: LiveSdkEntry }[] = [];
  const shellOutputs = new Map<string, string>();
  const referencedChildIds = new Set<string>();
  const childToolUseIds = new Map<string, string>();
  const shellMetaById = new Map<
    string,
    { readonly toolUseId: string; readonly command: string; readonly startedAt: number | null }
  >();
  const turnOpeningUserMessageIds: string[] = [];
  const allUserMessageIds: string[] = [];

  let awaitingTurnStart = true;
  let lastAssistantTokens: number | null = null;

  for (let msgIdx = 0; msgIdx < messages.length; msgIdx += 1) {
    const msg = messages[msgIdx]!;
    const type = asNonEmptyString(msg['type']);
    const msgId = asNonEmptyString(msg['id']) ?? '';
    const ts = extractMessageTimestamp(msg);

    if (type === 'idle') {
      awaitingTurnStart = true;
      continue;
    }

    if (
      type === 'system' ||
      type === 'agent-switched' ||
      type === 'model-switched' ||
      type === 'location-switched'
    ) {
      continue;
    }

    if (type === 'compaction') {
      if (asNonEmptyString(msg['status']) !== 'completed') continue;
      const rawReason = asNonEmptyString(msg['reason']);
      const trigger: CompactionTrigger | null =
        rawReason === 'manual' || rawReason === 'auto' ? rawReason : null;
      const before: ContextSize | null =
        lastAssistantTokens !== null
          ? { tokens: lastAssistantTokens, estimated: false, groups: null }
          : null;
      let after: ContextSize | null = null;
      for (let j = msgIdx + 1; j < messages.length; j += 1) {
        const next = messages[j]!;
        const nextType = asNonEmptyString(next['type']);
        if (nextType === 'compaction' && asNonEmptyString(next['status']) === 'completed') break;
        if (nextType !== 'assistant') continue;
        const nextTokens = extractAssistantInputTokens(next);
        if (nextTokens !== null) {
          after = { tokens: nextTokens, estimated: true, groups: null };
          break;
        }
      }
      const id = msgId.length > 0 ? msgId : `opencode-compact-${entries.length}`;
      entries.push({
        key: `compaction:${id}`,
        entry: {
          _tag: 'compaction',
          parentToolUseId: null,
          id,
          trigger,
          before,
          after,
          durationMs: null,
          instructions: null,
          completedAt: ts ?? null,
        },
      });
      lastAssistantTokens = null;
      continue;
    }

    if (type === 'synthetic') {
      const meta = isRecord(msg['metadata']) ? msg['metadata'] : null;
      const source = asNonEmptyString(meta?.['source']);
      const shellId = asNonEmptyString(meta?.['shellID']);
      const text = asString(msg['text']) ?? '';
      if (source === 'shell' && shellId !== null && text.length > 0) {
        shellOutputs.set(shellId, text);
      }
      continue;
    }

    if (type === 'user') {
      const text = asString(msg['text']) ?? '';
      if (msgId.length > 0) {
        allUserMessageIds.push(msgId);
        if (awaitingTurnStart) {
          turnOpeningUserMessageIds.push(msgId);
          awaitingTurnStart = false;
        }
      }
      entries.push({
        key: msgId.length > 0 ? `prompt:${msgId}` : `prompt:idx:${entries.length}`,
        entry: {
          _tag: 'prompt',
          parentToolUseId: null,
          text,
          isMeta: false,
          ...(msgId.length > 0 ? { id: msgId } : {}),
          ...(ts !== undefined ? { createdAt: ts } : {}),
        },
      });
      continue;
    }

    if (type !== 'assistant') continue;
    const assistantTokens = extractAssistantInputTokens(msg);
    if (assistantTokens !== null) {
      lastAssistantTokens = assistantTokens;
    }

    const time = isRecord(msg['time']) ? msg['time'] : null;
    const isCompleted = time?.['completed'] !== undefined && time?.['completed'] !== null;
    const content = Array.isArray(msg['content']) ? msg['content'] : [];

    let textOrdinal = 0;
    let reasoningOrdinal = 0;

    for (const part of content) {
      if (!isRecord(part)) continue;
      const partType = asNonEmptyString(part['type']);

      if (partType === 'text') {
        const ordinal = textOrdinal;
        textOrdinal += 1;
        if (mode === 'reconnect' && !isCompleted) continue;
        const text = asString(part['text']) ?? '';
        if (text.length === 0) continue;
        entries.push({
          key: `text:${msgId}:${ordinal}`,
          entry: {
            _tag: 'text',
            parentToolUseId: null,
            text,
            ...(ts !== undefined ? { createdAt: ts } : {}),
          },
        });
        continue;
      }

      if (partType === 'reasoning') {
        const ordinal = reasoningOrdinal;
        reasoningOrdinal += 1;
        if (mode === 'reconnect' && !isCompleted) continue;
        const summary = (asString(part['text']) ?? '').trim();
        if (summary.length === 0) continue;
        entries.push({
          key: `reasoning:${msgId}:${ordinal}`,
          entry: {
            _tag: 'thinking',
            parentToolUseId: null,
            summary,
            ...(ts !== undefined ? { startedAt: ts } : {}),
          },
        });
        continue;
      }

      if (partType === 'tool') {
        const partId = asNonEmptyString(part['id']);
        const name = asNonEmptyString(part['name']) ?? 'tool';
        if (partId === null) continue;
        const state = isRecord(part['state']) ? part['state'] : null;
        const rawInput = isRecord(state?.['input']) ? state['input'] : {};
        const inputJson = JSON.stringify(rawInput);
        const partTime = isRecord(part['time']) ? part['time'] : null;
        const startedAt = asNumber(partTime?.['created']) ?? null;
        const finishedAt = asNumber(partTime?.['completed']) ?? null;

        const callEntry = projectOpenCodeToolCallEntry({
          toolUseId: partId,
          name,
          rawInput,
          inputJson,
          startedAt,
        });
        entries.push({ key: `toolCall:${partId}`, entry: callEntry });

        const metadata = isRecord(state?.['metadata']) ? state['metadata'] : null;
        const metaShellId = asNonEmptyString(metadata?.['shellID']);
        if (metaShellId !== null) {
          const command = typeof rawInput['command'] === 'string' ? rawInput['command'] : name;
          shellMetaById.set(metaShellId, { toolUseId: partId, command, startedAt });
        }

        const status = asNonEmptyString(state?.['status']);
        const isTerminal = status === 'completed' || status === 'error';
        if (mode === 'reconnect' && !isTerminal) continue;
        if (!isTerminal && mode === 'resume') continue;

        const isError = status === 'error';
        const resultContent = isError
          ? ((isRecord(state?.['error']) ? asString(state['error']['message']) : null) ??
            'Tool failed')
          : flattenOpenCodeToolContent(state?.['content']);
        const exitCode = asNumber(metadata?.['exit']);

        const metaChildId =
          asNonEmptyString(metadata?.['sessionID']) ??
          SUBAGENT_SESSION_ID_RE.exec(resultContent)?.[1] ??
          null;
        if (metaChildId !== null) {
          referencedChildIds.add(metaChildId);
          if (!childToolUseIds.has(metaChildId)) {
            childToolUseIds.set(metaChildId, partId);
          }
        }

        const resultEntry = projectOpenCodeToolResultEntry({
          toolUseId: partId,
          toolName: name,
          rawInput,
          content: resultContent,
          isError,
          exitCode,
          finishedAt,
        });
        entries.push({ key: `toolResult:${partId}`, entry: resultEntry });
      }
    }
  }

  return {
    entries,
    shellOutputs,
    referencedChildIds,
    childToolUseIds,
    shellMetaById,
    turnOpeningUserMessageIds,
    allUserMessageIds,
  };
}

export interface HydratedOpenCodeSession {
  readonly sessionInfo: OpenCodeSessionInfo;
  readonly history: readonly LiveSdkEntry[];
  readonly spawns: readonly SpawnRecord[];
  readonly children: ReadonlyMap<string, OpenCodeChildState>;
  readonly shells: ReadonlyMap<string, SpawnRecord>;
  readonly emittedEntryKeys: ReadonlySet<string>;
  readonly turnOpeningUserMessageIds: readonly string[];
  readonly allUserMessageIds: readonly string[];
  readonly pendingPermissions: readonly OpenCodePermissionRequest[];
  readonly pendingForms: readonly OpenCodeFormInfo[];
  readonly runningJobIds: ReadonlySet<string>;
  readonly context: SessionContextUsage | null;
  readonly contextCalibration: OpenCodeContextCalibration | null;
  readonly autoCompactAtTokens: number | null;
  readonly cacheHitRate: number | null;
  readonly normalizedModel: OpenCodeModelRef | null;
  readonly aliasNormalizationFailed: boolean;
  readonly rootExecuting: boolean;
  readonly diff: OpenCodeHydrationDiff;
}

function mapHydrationError(sessionId: string, error: OpenCodeClientError): WorkerSetupError {
  if (error instanceof OpenCodeHttpError && error.status === 404) {
    return new WorkerSetupError({
      sessionId,
      reason: 'SessionNotFound',
    });
  }
  return new WorkerSetupError({
    sessionId,
    reason: 'SessionUnreadable',
  });
}

function terminalRestoredStatus(
  job: OpenCodeJobInfo | undefined,
  isRunningNow: boolean,
): SpawnStatus {
  if (isRunningNow) return 'running';
  if (job !== undefined) {
    const mapped = mapJobStatusToSpawnStatus(job.status);
    return mapped === 'running' ? 'stopped' : mapped;
  }
  return 'stopped';
}

/**
 * A child session's stretches. The server stores when the session was created and when it last went busy and idle, so
 * of a child prompted more than once only the newest stretch is timed.
 */
function storedChildStretches(
  child: OpenCodeSessionInfo,
  job: OpenCodeJobInfo | undefined,
  status: SpawnStatus,
  prompts: number,
): JobStretches {
  const lastStart = job?.startedAt ?? child.busy;
  const begun =
    prompts > 1
      ? resumeWork(cutOffWork(beginWork(child.created), null), lastStart)
      : beginWork(child.created ?? lastStart);
  if (status === 'running') return begun;
  const wentIdle = child.busy === null || (child.idle !== null && child.idle >= child.busy);
  const endedAt = job?.completedAt ?? (wentIdle ? child.idle : null);
  return endedAt !== null ? endWork(begun, endedAt) : cutOffWork(begun, child.updated);
}

export function hydrateOpenCodeSession(
  client: OpenCodeClient,
  sessionId: string,
  options: {
    readonly mode: 'resume' | 'reconnect';
    readonly catalogModels?: readonly ModelCapability[] | undefined;
    readonly fallbackMaxTokens?: number | undefined;
    readonly filterChildrenToSurviving?: boolean | undefined;
    readonly normalizeAlias?: boolean | undefined;
  },
): Effect.Effect<HydratedOpenCodeSession, WorkerSetupError> {
  return Effect.gen(function* () {
    const sessionInfo = yield* client
      .getSession(sessionId)
      .pipe(Effect.mapError((err) => mapHydrationError(sessionId, err)));

    const [rootMessages, childSessions, jobs, pendingPermissions, pendingForms, contextUsageRaw] =
      yield* Effect.all(
        [
          fetchPaginatedOpenCodeMessages(client, sessionId, OPENCODE_ROOT_MESSAGE_CAP).pipe(
            Effect.mapError((err) => mapHydrationError(sessionId, err)),
          ),
          client
            .listChildSessions(sessionId, OPENCODE_MAX_HYDRATED_CHILDREN)
            .pipe(Effect.catch(() => Effect.succeed([] as readonly OpenCodeSessionInfo[]))),
          client
            .listJobs(sessionId, { descendants: true })
            .pipe(Effect.catch(() => Effect.succeed([] as readonly OpenCodeJobInfo[]))),
          client
            .listPermissions(sessionId)
            .pipe(Effect.catch(() => Effect.succeed([] as readonly OpenCodePermissionRequest[]))),
          client
            .listForms(sessionId)
            .pipe(Effect.catch(() => Effect.succeed([] as readonly OpenCodeFormInfo[]))),
          client.getContextUsage(sessionId).pipe(Effect.catch(() => Effect.succeed(null))),
        ],
        { concurrency: 'unbounded' },
      );

    const projected = projectOpenCodeMessagesToEntries(rootMessages, options.mode);

    const jobsById = new Map<string, OpenCodeJobInfo>();
    const runningJobIds = new Set<string>();
    for (const job of jobs) {
      jobsById.set(job.id, job);
      if (isJobRunning(job.status)) {
        runningJobIds.add(job.id);
      }
    }

    // Filter direct children (surviving-only after rewind) and hydrate up to 20 most recent.
    const filteredChildren = childSessions
      .filter((child) => {
        if (options.filterChildrenToSurviving) {
          return projected.referencedChildIds.has(child.id);
        }
        return true;
      })
      .slice(0, OPENCODE_MAX_HYDRATED_CHILDREN);

    const children = new Map<string, OpenCodeChildState>();
    const childSpawns: SpawnRecord[] = [];

    const hydratedChildren = yield* Effect.forEach(
      filteredChildren,
      (childInfo) =>
        fetchPaginatedOpenCodeMessages(client, childInfo.id, OPENCODE_CHILD_MESSAGE_CAP).pipe(
          Effect.catch(() => Effect.succeed([] as readonly UnknownRecord[])),
          Effect.map((childMsgs) => ({ childInfo, childMsgs })),
        ),
      { concurrency: 4 },
    );

    for (const { childInfo, childMsgs } of hydratedChildren) {
      const childProjected = projectOpenCodeMessagesToEntries(childMsgs, options.mode);
      const job = jobsById.get(childInfo.id);
      const liveRunning = runningJobIds.has(childInfo.id);
      const status = terminalRestoredStatus(job, liveRunning);
      const childState: OpenCodeChildState = {
        childSessionId: childInfo.id,
        toolUseId: projected.childToolUseIds.get(childInfo.id) ?? null,
        title: childInfo.title ?? 'Sub-agent',
        agent: childInfo.agent,
        prompt: null,
        status,
        stretches: storedChildStretches(
          childInfo,
          job,
          status,
          childProjected.allUserMessageIds.length,
        ),
        entries: childProjected.entries.map((e) => e.entry),
        streamingText: null,
        toolMeta: new Map(),
      };
      children.set(childInfo.id, childState);
      childSpawns.push(childStateToSpawnRecord(childState));
    }

    // Reconstruct shell spawns from hydrated tool metadata, synthetic shell outputs, and active jobs
    const shells = new Map<string, SpawnRecord>();
    const shellIds = new Set<string>([
      ...projected.shellMetaById.keys(),
      ...projected.shellOutputs.keys(),
    ]);
    for (const job of jobs) {
      if (job.kind === 'shell' && job.sessionID === sessionId) {
        shellIds.add(job.shellID ?? job.id);
      }
    }

    const shellSpawns: SpawnRecord[] = [];
    for (const shellId of shellIds) {
      const meta = projected.shellMetaById.get(shellId);
      const outputTail = projected.shellOutputs.get(shellId) ?? '';
      const job = jobsById.get(shellId);
      const liveRunning = runningJobIds.has(shellId);
      const status = terminalRestoredStatus(job, liveRunning);
      const command = job?.command ?? meta?.command ?? '';
      const begun = beginWork(job?.startedAt ?? meta?.startedAt ?? null);
      const spawn = buildShellSpawn({
        id: shellId,
        command: command || null,
        title: job?.title ?? firstLine(command),
        subtitle: command || null,
        status,
        parentToolUseId: null,
        ...(meta?.toolUseId !== undefined ? { toolUseId: meta.toolUseId } : {}),
        stretches: status === 'running' ? begun : endWork(begun, job?.completedAt ?? null),
        canStop: status === 'running',
        outputTail,
      });
      shells.set(shellId, spawn);
      shellSpawns.push(spawn);
    }

    // Normalize stored `@isagi-<n>` alias model on Resume before any prompt is sent
    const storedOrLatestModel =
      sessionInfo.model ?? extractLatestAssistantModelFromMessages(rootMessages);
    let normalizedModel = storedOrLatestModel;
    let aliasNormalizationFailed = false;
    if (options.normalizeAlias !== false && storedOrLatestModel !== null) {
      const norm = normalizeStoredAliasModel(storedOrLatestModel, options.catalogModels ?? []);
      if (norm !== null && norm.wasAlias) {
        const setRes = yield* client.setModel(sessionId, norm.normalized).pipe(Effect.result);
        if (setRes._tag === 'Success') {
          yield* Effect.logInfo('Normalized OpenCode alias model on resume').pipe(
            Effect.annotateLogs({
              harness: 'opencode',
              sessionId,
              model: toOpenCodeModelId(norm.normalized),
            }),
          );
          normalizedModel = norm.normalized;
        } else {
          aliasNormalizationFailed = true;
          yield* Effect.logWarning('Failed to normalize OpenCode alias model on resume').pipe(
            Effect.annotateLogs({
              harness: 'opencode',
              sessionId,
              reason: setRes.failure.message,
            }),
          );
        }
      }
    }

    const contextDerived =
      contextUsageRaw !== null
        ? contextFromUsageEndpoint(contextUsageRaw, options.fallbackMaxTokens ?? 0)
        : null;

    // A server killed mid-compaction leaves the compaction message `status: "running"` and
    // `session.busy > session.idle` until the next prompt; don't restore it as compacting/busy.
    const latestMessage =
      rootMessages.length > 0 ? (rootMessages[rootMessages.length - 1] ?? null) : null;
    const endedOnStaleRunningCompaction =
      latestMessage !== null &&
      asNonEmptyString(latestMessage['type']) === 'compaction' &&
      asNonEmptyString(latestMessage['status']) === 'running' &&
      runningJobIds.size === 0;

    const rootExecuting =
      !endedOnStaleRunningCompaction &&
      sessionInfo.busy !== null &&
      (sessionInfo.idle === null || sessionInfo.busy > sessionInfo.idle);

    const emittedEntryKeys = new Set<string>(projected.entries.map((item) => item.key));
    const spawns = [...childSpawns, ...shellSpawns];
    const shellOutputUpdates = [...projected.shellOutputs.entries()].map(([shellId, output]) => ({
      shellId,
      output,
    }));

    return {
      sessionInfo,
      history: projected.entries.map((item) => item.entry),
      spawns,
      children,
      shells,
      emittedEntryKeys,
      turnOpeningUserMessageIds: projected.turnOpeningUserMessageIds,
      allUserMessageIds: projected.allUserMessageIds,
      pendingPermissions,
      pendingForms,
      runningJobIds,
      context: contextDerived?.context ?? null,
      contextCalibration: contextDerived?.calibration ?? null,
      autoCompactAtTokens: contextDerived?.autoCompactAtTokens ?? null,
      cacheHitRate: contextDerived?.cacheHitRate ?? null,
      normalizedModel: normalizedModel ?? null,
      aliasNormalizationFailed,
      rootExecuting,
      diff: {
        entries: projected.entries,
        spawns,
        children,
        shells,
        shellOutputUpdates,
        runningJobIds,
        pendingPermissions,
        pendingForms,
        context: contextDerived?.context ?? null,
        autoCompactAtTokens: contextDerived?.autoCompactAtTokens ?? null,
        cacheHitRate: contextDerived?.cacheHitRate ?? null,
        rootExecuting,
      },
    };
  });
}
