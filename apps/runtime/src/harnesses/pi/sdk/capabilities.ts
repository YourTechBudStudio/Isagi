/**
 * Pi RPC capability, model, thinking-level, skill, context, and Tier-1 startup settings mappers
 * (`program-design.md` §3.6). Pure plain TypeScript (ADR 0011).
 */
import type { Skill } from '@yourtechbudstudio/fluidcast-tool-agent/schema';

import type {
  ContextGroup,
  DriverCapabilities,
  ModelCapability,
  SdkSessionContext,
  SessionContextUsage,
  SessionSettings,
  SessionTokens,
} from '../../drivers/sdk/contract.js';
import type { LastUsedSettings } from '../../drivers/sdk/last-used-settings.js';
import { normalizeSkills, scaleContextGroups } from '../../drivers/sdk/shared.js';
import { asFiniteNumber, asNonEmptyString as asString, asRecord } from './json.js';

export const PI_PROTOCOL_LABEL = 'Pi RPC';

export interface PiRawModel {
  readonly id: string;
  readonly name?: string | undefined;
  readonly provider: string;
  readonly reasoning?: boolean | undefined;
  readonly thinkingLevelMap?: Readonly<Record<string, string>> | undefined;
  readonly input?: readonly string[] | undefined;
  readonly contextWindow?: number | undefined;
  readonly maxTokens?: number | undefined;
}

export interface PiStateData {
  readonly model: PiRawModel | null;
  readonly thinkingLevel: string | null;
  readonly isStreaming: boolean;
  readonly isCompacting: boolean;
  readonly sessionId: string | null;
  readonly sessionFile: string | null;
  readonly sessionName: string | null;
  readonly messageCount: number;
}

export interface PiCommandInfo {
  readonly name: string;
  readonly description: string;
  readonly source: string;
}

export interface PiSessionStats {
  readonly sessionId: string | null;
  readonly tokens: {
    readonly input: number;
    readonly output: number;
    readonly cacheRead: number;
    readonly cacheWrite: number;
    readonly total: number;
  };
  readonly cost: number;
  readonly contextUsage: {
    readonly tokens: number | null;
    readonly contextWindow: number;
    readonly percent: number | null;
  } | null;
}

export function parsePiRawModel(raw: unknown): PiRawModel | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const id = asString(obj.id);
  const provider = asString(obj.provider);
  if (!id || !provider) return null;

  const rawMap = asRecord(obj.thinkingLevelMap);
  let thinkingLevelMap: Record<string, string> | undefined;
  if (rawMap) {
    thinkingLevelMap = {};
    for (const [k, v] of Object.entries(rawMap)) {
      if (typeof v === 'string') thinkingLevelMap[k] = v;
    }
  }

  const input = Array.isArray(obj.input)
    ? obj.input.filter((item): item is string => typeof item === 'string')
    : undefined;

  return {
    id,
    name: asString(obj.name) ?? undefined,
    provider,
    reasoning: typeof obj.reasoning === 'boolean' ? obj.reasoning : undefined,
    thinkingLevelMap,
    input,
    contextWindow: asFiniteNumber(obj.contextWindow) ?? undefined,
    maxTokens: asFiniteNumber(obj.maxTokens) ?? undefined,
  };
}

export function isPlaceholderPiModel(model: PiRawModel | null | undefined): boolean {
  if (!model) return true;
  return model.provider === 'unknown' && model.id === 'unknown';
}

export function toPiModelId(provider: string, id: string): string {
  return `${provider}/${id}`;
}

/** Splits `${provider}/${modelId}` on the first `/` (preserving nested `/` in OpenRouter IDs). */
export function splitPiModelId(
  fullId: string,
): { readonly provider: string; readonly modelId: string } | null {
  const slash = fullId.indexOf('/');
  if (slash <= 0 || slash === fullId.length - 1) return null;
  return {
    provider: fullId.slice(0, slash),
    modelId: fullId.slice(slash + 1),
  };
}

export function parsePiStateData(raw: unknown): PiStateData {
  const obj = asRecord(raw);
  return {
    model: parsePiRawModel(obj?.model),
    thinkingLevel: asString(obj?.thinkingLevel),
    isStreaming: obj?.isStreaming === true,
    isCompacting: obj?.isCompacting === true,
    sessionId: asString(obj?.sessionId),
    sessionFile: asString(obj?.sessionFile),
    sessionName: asString(obj?.sessionName),
    messageCount: asFiniteNumber(obj?.messageCount) ?? 0,
  };
}

export function parsePiAvailableModels(raw: unknown): readonly PiRawModel[] {
  const obj = asRecord(raw);
  const list = Array.isArray(raw) ? raw : Array.isArray(obj?.models) ? obj.models : [];
  const models: PiRawModel[] = [];
  for (const item of list) {
    const parsed = parsePiRawModel(item);
    if (parsed && !isPlaceholderPiModel(parsed)) {
      models.push(parsed);
    }
  }
  return models;
}

export function parsePiThinkingLevels(raw: unknown): readonly string[] {
  const obj = asRecord(raw);
  const list = Array.isArray(raw) ? raw : Array.isArray(obj?.levels) ? obj.levels : [];
  const seen = new Set<string>();
  const levels: string[] = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    levels.push(trimmed);
  }
  return levels;
}

export function parsePiCommands(raw: unknown): readonly PiCommandInfo[] {
  const obj = asRecord(raw);
  const list = Array.isArray(raw) ? raw : Array.isArray(obj?.commands) ? obj.commands : [];
  const commands: PiCommandInfo[] = [];
  for (const item of list) {
    const rec = asRecord(item);
    if (!rec) continue;
    const name = asString(rec.name);
    if (!name) continue;
    commands.push({
      name,
      description: typeof rec.description === 'string' ? rec.description : '',
      source: typeof rec.source === 'string' ? rec.source : '',
    });
  }
  return commands;
}

export function parsePiSessionStats(raw: unknown): PiSessionStats | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const tokensObj = asRecord(obj.tokens);
  const ctxObj = asRecord(obj.contextUsage);
  return {
    sessionId: asString(obj.sessionId),
    tokens: {
      input: asFiniteNumber(tokensObj?.input) ?? 0,
      output: asFiniteNumber(tokensObj?.output) ?? 0,
      cacheRead: asFiniteNumber(tokensObj?.cacheRead) ?? 0,
      cacheWrite: asFiniteNumber(tokensObj?.cacheWrite) ?? 0,
      total: asFiniteNumber(tokensObj?.total) ?? 0,
    },
    cost: asFiniteNumber(obj.cost) ?? 0,
    contextUsage: ctxObj
      ? {
          tokens: ctxObj.tokens === null ? null : (asFiniteNumber(ctxObj.tokens) ?? null),
          contextWindow: asFiniteNumber(ctxObj.contextWindow) ?? 0,
          percent: ctxObj.percent === null ? null : (asFiniteNumber(ctxObj.percent) ?? null),
        }
      : null,
  };
}

export function supportedThinkingLevelsForModel(
  model: PiRawModel,
  activeModelId: string | null,
  activeThinkingLevels: readonly string[],
): readonly string[] {
  if (model.reasoning !== true) return [];
  const fullId = toPiModelId(model.provider, model.id);
  if (fullId === activeModelId && activeThinkingLevels.length > 0) {
    return activeThinkingLevels;
  }
  const map = model.thinkingLevelMap;
  return [
    'off',
    'minimal',
    'low',
    'medium',
    'high',
    ...(map && 'xhigh' in map ? ['xhigh'] : []),
    ...(map && 'max' in map ? ['max'] : []),
  ];
}

export function mapPiModels(
  rawModels: readonly PiRawModel[],
  activeModelId: string | null,
  activeThinkingLevels: readonly string[],
): readonly ModelCapability[] {
  const seen = new Set<string>();
  const mapped: ModelCapability[] = [];
  for (const model of rawModels) {
    if (isPlaceholderPiModel(model)) continue;
    const id = toPiModelId(model.provider, model.id);
    if (seen.has(id)) continue;
    seen.add(id);
    mapped.push({
      id,
      displayName: model.name?.trim() || model.id,
      description: model.provider,
      supportedEfforts: supportedThinkingLevelsForModel(model, activeModelId, activeThinkingLevels),
      defaultEffort: null,
      supportsImages: model.input?.includes('image') === true,
    });
  }
  return mapped;
}

/** Resolves a requested model ID against Pi's catalog: exact `provider/id` first, then unique bare `id`. */
export function resolvePiModelId(
  requested: string | null | undefined,
  models: readonly ModelCapability[],
): string | null {
  if (!requested) return null;
  const trimmed = requested.trim();
  if (!trimmed) return null;
  const exact = models.find((m) => m.id === trimmed);
  if (exact) return exact.id;
  const bareMatches = models.filter((m) => {
    const split = splitPiModelId(m.id);
    return split?.modelId === trimmed;
  });
  return bareMatches.length === 1 ? bareMatches[0]!.id : null;
}

export function mapPiSkills(commands: readonly PiCommandInfo[]): readonly Skill[] {
  const rawSkills: Skill[] = [];
  for (const cmd of commands) {
    if (cmd.source !== 'skill') continue;
    const name = cmd.name.startsWith('skill:') ? cmd.name.slice('skill:'.length) : cmd.name;
    rawSkills.push({
      name,
      description: cmd.description,
    });
  }
  return normalizeSkills(rawSkills);
}

export function buildPiDriverCapabilities(
  models: readonly ModelCapability[],
  updatedAt: string = new Date().toISOString(),
): DriverCapabilities {
  return {
    harness: 'pi',
    protocolLabel: PI_PROTOCOL_LABEL,
    models,
    optionGroups: [],
    plan: { supported: false, applies: 'now' },
    rewind: { conversation: true, files: false },
    compact: { supported: true, supportsInstructions: true },
    supportsSteer: true,
    supportsInterrupt: true,
    supportsImages: models.some((m) => m.supportsImages),
    updatedAt,
  };
}

/**
 * Resolves Pi's startup `SessionSettings` under Tier-1 precedence (`program-design.md` §3.6):
 * - Fresh: `initialSettings` > Isagi `lastUsedSettings` > `get_state` (Pi's saved default) > first catalog model.
 * - Resume: `get_state` (resumed session's active model/thinking level) > first catalog model.
 */
export function resolvePiStartupSettings(input: {
  readonly isResume: boolean;
  readonly initialSettings?: SdkSessionContext['initialSettings'] | undefined;
  readonly lastUsedSettings?: LastUsedSettings | undefined;
  readonly state: PiStateData;
  readonly models: readonly ModelCapability[];
}): SessionSettings {
  const stateModelId =
    input.state.model && !isPlaceholderPiModel(input.state.model)
      ? toPiModelId(input.state.model.provider, input.state.model.id)
      : null;

  let model: string | null = null;
  let effort: string | null = null;

  if (input.isResume) {
    model =
      resolvePiModelId(stateModelId, input.models) ?? stateModelId ?? input.models[0]?.id ?? null;
    const modelCap = input.models.find((m) => m.id === model);
    if (modelCap && modelCap.supportedEfforts.length > 0) {
      const stateEffort = input.state.thinkingLevel;
      effort = stateEffort && modelCap.supportedEfforts.includes(stateEffort) ? stateEffort : null;
    }
  } else {
    const fixedModel = resolvePiModelId(input.initialSettings?.model, input.models);
    const lastUsedModel = resolvePiModelId(input.lastUsedSettings?.model?.value, input.models);
    const defaultModel = resolvePiModelId(stateModelId, input.models) ?? stateModelId;
    model = fixedModel ?? lastUsedModel ?? defaultModel ?? input.models[0]?.id ?? null;

    const modelCap = input.models.find((m) => m.id === model);
    if (modelCap && modelCap.supportedEfforts.length > 0) {
      const validEffort = (candidate: string | null | undefined): string | null =>
        candidate && modelCap.supportedEfforts.includes(candidate) ? candidate : null;
      effort =
        validEffort(input.initialSettings?.effort) ??
        validEffort(input.lastUsedSettings?.effort?.value) ??
        validEffort(input.state.thinkingLevel) ??
        null;
    }
  }

  return {
    model,
    effort,
    options: {},
    effectiveOptions: {},
    pendingOptions: {},
    plan: false,
    pendingPlan: null,
  };
}

function clampRound1(value: number): number {
  const clamped = Math.max(0, Math.min(100, value));
  return Math.round(clamped * 10) / 10;
}

function computeCacheHitRate(cacheRead: number, input: number): number | null {
  const denom = cacheRead + input;
  if (denom <= 0) return null;
  return Math.round((cacheRead / denom) * 1000) / 1000;
}

export interface PiContextUpdatePayload {
  readonly context: SessionContextUsage;
  readonly sessionCostUsd: number | null;
  readonly sessionTokens: SessionTokens | null;
  readonly cacheHitRate: number | null;
}

export interface PiMessagesEstimate {
  readonly totalTokens: number;
  readonly systemTokens: number;
  readonly toolsTokens: number;
  readonly memoryTokens: number;
}

function estimateCharsTokens(value: unknown): number {
  if (typeof value === 'string') return Math.ceil(value.length / 4);
  if (value === null || value === undefined) return 0;
  try {
    return Math.ceil(JSON.stringify(value).length / 4);
  } catch {
    return 0;
  }
}

/**
 * Estimates total tokens and leading-system-message breakdown (`system`, `tools`, `memory`) from
 * Pi's `get_messages` RPC response (`chars / 4`). Returns `null` when no messages are present.
 */
export function estimatePiMessagesContext(raw: unknown): PiMessagesEstimate | null {
  const rec = asRecord(raw);
  const messages = Array.isArray(raw)
    ? raw
    : Array.isArray(rec?.messages)
      ? rec.messages
      : Array.isArray(rec?.data)
        ? rec.data
        : null;
  if (!messages || messages.length === 0) return null;

  let totalTokens = 0;
  let systemTokens = 0;
  let toolsTokens = 0;
  let memoryTokens = 0;

  for (let i = 0; i < messages.length; i += 1) {
    const msg = asRecord(messages[i]);
    if (!msg) continue;
    if (i === 0 && msg.role === 'system') {
      const sections = asRecord(msg.sections);
      if (sections) {
        for (const [key, val] of Object.entries(sections)) {
          const tokens = estimateCharsTokens(val);
          if (key === 'project_context') memoryTokens += tokens;
          else systemTokens += tokens;
        }
      } else if (typeof msg.content === 'string' && msg.content.length > 0) {
        systemTokens += estimateCharsTokens(msg.content);
      }
      if (Array.isArray(msg.toolsAdded) && msg.toolsAdded.length > 0) {
        toolsTokens += estimateCharsTokens(msg.toolsAdded);
      }
      totalTokens += systemTokens + toolsTokens + memoryTokens;
    } else {
      totalTokens += estimateCharsTokens(msg.content ?? msg);
    }
  }

  return totalTokens > 0 ? { totalTokens, systemTokens, toolsTokens, memoryTokens } : null;
}

function buildPiContextGroups(
  usedTokens: number,
  estimate: PiMessagesEstimate | null | undefined,
): SessionContextUsage['groups'] {
  if (usedTokens <= 0 || !estimate) return null;
  const fixedSum = estimate.systemTokens + estimate.toolsTokens + estimate.memoryTokens;
  if (fixedSum <= 0) return null;
  const rawGroups: ContextGroup[] = [];
  if (estimate.systemTokens > 0) rawGroups.push({ kind: 'system', tokens: estimate.systemTokens });
  if (estimate.toolsTokens > 0) rawGroups.push({ kind: 'tools', tokens: estimate.toolsTokens });
  if (estimate.memoryTokens > 0) rawGroups.push({ kind: 'memory', tokens: estimate.memoryTokens });
  const conversationRemainder = Math.max(0, usedTokens - fixedSum);
  if (conversationRemainder > 0) {
    rawGroups.push({ kind: 'conversation', tokens: conversationRemainder });
  }
  const scaled = scaleContextGroups(rawGroups, usedTokens);
  return scaled !== null ? { items: [...scaled], estimated: true } : null;
}

/**
 * Projects `get_session_stats` into `SessionContextUsage` plus cost/cache-hit-rate metadata.
 * A `null` post-compaction reading never becomes 0: uses `fallbackEstimatedTokens` (e.g.
 * `estimatedTokensAfter` or chars/4 over `get_messages`) marked estimated, else `null`.
 */
export function contextFromPiSessionStats(
  stats: PiSessionStats,
  activeModelContextWindow: number,
  options?: {
    readonly fallbackEstimatedTokens?: number | null | undefined;
    readonly messagesEstimate?: PiMessagesEstimate | null | undefined;
  },
): PiContextUpdatePayload | null {
  const maxTokens = stats.contextUsage?.contextWindow || activeModelContextWindow;
  if (maxTokens <= 0 && stats.contextUsage === null) return null;

  const rawTokens = stats.contextUsage?.tokens ?? null;
  const isNullPostCompaction = stats.contextUsage !== null && rawTokens === null;
  let usedTokens: number | null = null;
  let estimated = false;

  if (rawTokens !== null && rawTokens > 0) {
    usedTokens = rawTokens;
    estimated = false;
  } else if (isNullPostCompaction) {
    const fallback =
      options?.fallbackEstimatedTokens && options.fallbackEstimatedTokens > 0
        ? Math.round(options.fallbackEstimatedTokens)
        : options?.messagesEstimate && options.messagesEstimate.totalTokens > 0
          ? Math.round(options.messagesEstimate.totalTokens)
          : null;
    if (fallback !== null) {
      usedTokens = fallback;
      estimated = true;
    }
  }

  const percentage =
    usedTokens === null
      ? null
      : !estimated &&
          stats.contextUsage?.percent !== null &&
          stats.contextUsage?.percent !== undefined
        ? clampRound1(stats.contextUsage.percent)
        : maxTokens > 0
          ? clampRound1((usedTokens / maxTokens) * 100)
          : null;

  return {
    context: {
      usedTokens,
      estimated,
      maxTokens,
      percentage,
      groups:
        usedTokens !== null ? buildPiContextGroups(usedTokens, options?.messagesEstimate) : null,
      autoCompactAtTokens: null,
      mayCompactSooner: false,
      inputTokens: stats.tokens.input,
      outputTokens: stats.tokens.output,
      cachedTokens: stats.tokens.cacheRead,
    },
    sessionCostUsd: stats.cost,
    sessionTokens: {
      input: stats.tokens.input + stats.tokens.cacheWrite,
      cached: stats.tokens.cacheRead,
      output: stats.tokens.output,
    },
    cacheHitRate: computeCacheHitRate(stats.tokens.cacheRead, stats.tokens.input),
  };
}

/** Projects streaming `message_update` / `message_end` usage into `SessionContextUsage`. */
export function contextFromPiUsage(input: {
  readonly usage: {
    readonly input: number;
    readonly output: number;
    readonly cacheRead: number;
    readonly totalTokens?: number | undefined;
  };
  readonly maxTokens: number;
  readonly sessionCostUsd: number | null;
  /** The last session total: one message's usage never replaces it. */
  readonly sessionTokens: SessionTokens | null;
  readonly cacheHitRate: number | null;
}): PiContextUpdatePayload | null {
  const usedTokens = input.usage.input + input.usage.cacheRead;
  if (usedTokens <= 0) return null;
  const maxTokens = input.maxTokens;
  const percentage = maxTokens > 0 ? clampRound1((usedTokens / maxTokens) * 100) : null;
  return {
    context: {
      usedTokens,
      estimated: false,
      maxTokens,
      percentage,
      groups: null,
      autoCompactAtTokens: null,
      mayCompactSooner: false,
      inputTokens: input.usage.input,
      outputTokens: input.usage.output,
      cachedTokens: input.usage.cacheRead,
    },
    sessionCostUsd: input.sessionCostUsd,
    sessionTokens: input.sessionTokens,
    cacheHitRate:
      input.cacheHitRate ?? computeCacheHitRate(input.usage.cacheRead, input.usage.input),
  };
}
