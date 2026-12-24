/**
 * Pure OpenCode v2 capability, agent-option-group, alias-normalization, skill, and context mappers
 * plus the `/api/model` warmup poll helper (`program-design.md` §3.3, §3.8, §4.2).
 */
import type { Skill } from '@yourtechbudstudio/fluidcast-tool-agent/schema';
import { Effect } from 'effect';

import type {
  ComposerOption,
  ComposerOptionGroup,
  ContextGroup,
  ContextGroupKind,
  DriverCapabilities,
  ModelCapability,
  SessionContextUsage,
} from '../../drivers/sdk/contract.js';
import { normalizeSkills, scaleContextGroups } from '../../drivers/sdk/shared.js';
import { aliasOfStoredModel, parseOpenCodeModel } from '../launch.js';
import type {
  OpenCodeAgentInfo,
  OpenCodeClient,
  OpenCodeClientError,
  OpenCodeContextUsageInfo,
  OpenCodeModelInfo,
  OpenCodeModelRef,
  OpenCodeProviderInfo,
  OpenCodeSkillInfo,
} from './client.js';

export const OPENCODE_MODEL_WARMUP_DELAYS_MS: readonly number[] = [150, 250, 400, 600, 1000];
export const OPENCODE_PROTOCOL_LABEL = 'OpenCode Server';
export const OPENCODE_AGENT_OPTION_KEY = 'agent';

export function toOpenCodeModelId(ref: {
  readonly providerID: string;
  readonly id: string;
}): string {
  return `${ref.providerID}/${ref.id}`;
}

export function toOpenCodeModelRef(
  modelId: string | null | undefined,
  effort?: string | null | undefined,
): OpenCodeModelRef | undefined {
  if (!modelId) return undefined;
  const parsed = parseOpenCodeModel(modelId);
  if (parsed === null) return undefined;
  const variant = effort && effort !== 'default' ? effort : undefined;
  return variant !== undefined
    ? { providerID: parsed.provider, id: parsed.model, variant }
    : { providerID: parsed.provider, id: parsed.model };
}

export function mapOpenCodeModels(
  models: readonly OpenCodeModelInfo[],
  providers: readonly OpenCodeProviderInfo[],
): readonly ModelCapability[] {
  const providerNames = new Map<string, string>();
  for (const provider of providers) {
    providerNames.set(provider.id, provider.name);
  }
  const result: ModelCapability[] = [];
  for (const model of models) {
    if (!model.enabled) continue;
    const uniqueEfforts: string[] = [];
    for (const variant of model.variants) {
      if (variant.length > 0 && !uniqueEfforts.includes(variant)) {
        uniqueEfforts.push(variant);
      }
    }
    result.push({
      id: toOpenCodeModelId(model),
      displayName: model.name || model.id,
      description: providerNames.get(model.providerID) ?? model.providerID,
      supportedEfforts: uniqueEfforts,
      defaultEffort: null,
      supportsImages: model.supportsImages,
    });
  }
  return result;
}

export function filterSelectableAgents(
  agents: readonly OpenCodeAgentInfo[],
): readonly OpenCodeAgentInfo[] {
  return agents.filter(
    (agent) => (agent.mode === 'primary' || agent.mode === 'all') && !agent.hidden,
  );
}

export function buildAgentModelMap(
  agents: readonly OpenCodeAgentInfo[],
): ReadonlyMap<string, OpenCodeModelRef> {
  const map = new Map<string, OpenCodeModelRef>();
  for (const agent of agents) {
    if (agent.model !== null) {
      map.set(agent.id, agent.model);
    }
  }
  return map;
}

export function buildAgentOptionGroup(
  selectableAgents: readonly OpenCodeAgentInfo[],
  options?: {
    readonly defaultAgentId?: string | null | undefined;
    readonly unavailableCurrentAgentId?: string | null | undefined;
  },
): ComposerOptionGroup {
  const defaultId = options?.defaultAgentId ?? selectableAgents[0]?.id ?? null;
  const items: ComposerOption[] = selectableAgents.map((agent) => ({
    id: agent.id,
    label: agent.name || agent.id,
    description: agent.description,
    tone: 'neutral',
    applies: 'now',
    isHarnessDefault: defaultId !== null && agent.id === defaultId,
    available: true,
    disabledReason: null,
  }));

  const currentUnavailable = options?.unavailableCurrentAgentId;
  if (currentUnavailable && !selectableAgents.some((agent) => agent.id === currentUnavailable)) {
    items.push({
      id: currentUnavailable,
      label: currentUnavailable,
      description: '',
      tone: 'neutral',
      applies: 'now',
      isHarnessDefault: false,
      available: false,
      disabledReason: 'Agent is no longer selectable.',
    });
  }

  return {
    key: OPENCODE_AGENT_OPTION_KEY,
    widget: 'picker',
    label: 'Agent',
    options: items,
    applies: 'now',
    rememberLastUsed: false,
  };
}

export function buildOpenCodeDriverCapabilities(
  models: readonly ModelCapability[],
  agentGroup: ComposerOptionGroup,
): DriverCapabilities {
  return {
    harness: 'opencode',
    protocolLabel: OPENCODE_PROTOCOL_LABEL,
    models,
    optionGroups: [agentGroup],
    plan: { supported: false, applies: 'now' },
    rewind: { conversation: true, files: true },
    compact: { supported: true, supportsInstructions: false },
    supportsSteer: true,
    supportsInterrupt: true,
    supportsImages: models.some((m) => m.supportsImages),
    updatedAt: new Date().toISOString(),
  };
}

export function mapOpenCodeSkills(skills: readonly OpenCodeSkillInfo[]): readonly Skill[] {
  return normalizeSkills(
    skills.map((skill) => ({
      name: skill.name,
      description: skill.description,
    })),
  );
}

/**
 * Normalizes a stored `@isagi-<n>` TUI alias model to its base `{ providerID, id, variant? }` so a
 * private alias-free server does not fail with `provider.no-route`. Drops an unrecognized variant
 * (for example a TUI `thinking` toggle on a model without that variant) when the catalog is known.
 */
export function normalizeStoredAliasModel(
  stored: OpenCodeModelRef | null,
  catalogModels: readonly ModelCapability[],
): { readonly normalized: OpenCodeModelRef; readonly wasAlias: boolean } | null {
  if (stored === null) return null;
  const alias = aliasOfStoredModel({
    providerID: stored.providerID,
    id: stored.id,
    variant: stored.variant ?? null,
  });
  if (alias === null) {
    return { normalized: stored, wasAlias: false };
  }
  const baseId = `${alias.provider}/${alias.modelID}`;
  const catalogMatch = catalogModels.find((m) => m.id === baseId);
  let variant: string | undefined =
    stored.variant && stored.variant !== 'default' ? stored.variant : undefined;
  if (variant !== undefined && catalogMatch !== undefined) {
    if (!catalogMatch.supportedEfforts.includes(variant)) {
      variant = undefined;
    }
  }
  return {
    normalized:
      variant !== undefined
        ? { providerID: alias.provider, id: alias.modelID, variant }
        : { providerID: alias.provider, id: alias.modelID },
    wasAlias: true,
  };
}

export function computeCacheHitRate(cacheRead: number, input: number): number | null {
  const denom = cacheRead + input;
  if (!Number.isFinite(denom) || denom <= 0) return null;
  return Math.max(0, Math.min(1, cacheRead / denom));
}

function clampPercentage(usedTokens: number, maxTokens: number): number | null {
  if (!Number.isFinite(maxTokens) || maxTokens <= 0) return null;
  const pct = Math.round((usedTokens / maxTokens) * 100 * 10) / 10;
  return Math.max(0, Math.min(100, pct));
}

export interface OpenCodeContextCalibration {
  readonly measuredBefore: number;
  readonly estimatedTotalBefore: number;
}

function extractOpenCodeContextGroups(
  usage: OpenCodeContextUsageInfo,
  usedTokens: number,
): SessionContextUsage['groups'] {
  if (usedTokens <= 0 || usage.promptSource !== 'live' || usage.windowLimit <= 0) return null;
  const byKind = new Map<ContextGroupKind, number>();
  const add = (kind: ContextGroupKind, tokens: number) => {
    if (!Number.isFinite(tokens) || tokens <= 0) return;
    byKind.set(kind, (byKind.get(kind) ?? 0) + tokens);
  };

  if (usage.promptToolsTokens > 0) add('tools', usage.promptToolsTokens);
  if (usage.promptSystemTokens > 0) add('system', usage.promptSystemTokens);

  for (const bucket of usage.buckets) {
    const name = bucket.name.trim().toLowerCase();
    if (name === 'cm_catalog') continue;
    if (name === 'agents_global' || name === 'agents_local') {
      add('memory', bucket.tokens);
    } else if (name === 'compaction') {
      add('summary', bucket.tokens);
    } else if (
      name === 'chat' ||
      name === 'reasoning' ||
      name === 'files' ||
      name === 'shell' ||
      name === 'agents' ||
      name === 'media' ||
      name === 'notices'
    ) {
      add('conversation', bucket.tokens);
    } else if (usage.promptSystemTokens <= 0) {
      add('system', bucket.tokens);
    } else {
      add('other', bucket.tokens);
    }
  }

  const rawGroups: ContextGroup[] = [...byKind.entries()].map(([kind, tokens]) => ({
    kind,
    tokens,
  }));
  const scaled = scaleContextGroups(rawGroups, usedTokens);
  return scaled !== null ? { items: [...scaled], estimated: true } : null;
}

/** Derives `SessionContextUsage` from a root `session.step.ended` token breakdown (`input + cache.read`). */
export function contextFromStepEnded(input: {
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly outputTokens: number;
  readonly maxTokens: number;
  readonly autoCompactAtTokens: number | null;
}): SessionContextUsage {
  const rawUsed = Math.max(0, input.inputTokens) + Math.max(0, input.cacheReadTokens);
  const usedTokens = rawUsed > 0 ? rawUsed : null;
  const maxTokens = Math.max(0, input.maxTokens);
  return {
    usedTokens,
    estimated: false,
    maxTokens,
    percentage: usedTokens !== null ? clampPercentage(usedTokens, maxTokens) : null,
    groups: null,
    autoCompactAtTokens: input.autoCompactAtTokens,
    mayCompactSooner: false,
    inputTokens: Math.max(0, input.inputTokens),
    cachedTokens: Math.max(0, input.cacheReadTokens),
    outputTokens: Math.max(0, input.outputTokens),
  };
}

/** Derives authoritative `SessionContextUsage` + cumulative `cacheHitRate` from `/context/usage`. */
export function contextFromUsageEndpoint(
  usage: OpenCodeContextUsageInfo,
  fallbackMaxTokens: number,
  calibration?: OpenCodeContextCalibration | null,
): {
  readonly context: SessionContextUsage;
  readonly autoCompactAtTokens: number | null;
  readonly cacheHitRate: number | null;
  readonly calibration: OpenCodeContextCalibration | null;
} {
  const maxTokens = usage.windowLimit > 0 ? usage.windowLimit : Math.max(0, fallbackMaxTokens);
  let usedTokens: number | null = null;
  let estimated = false;
  let nextCalibration: OpenCodeContextCalibration | null = calibration ?? null;

  if (usage.windowMeasured > 0) {
    usedTokens = usage.windowMeasured;
    estimated = false;
    if (usage.estimatedTotal !== null && usage.estimatedTotal > 0) {
      nextCalibration = {
        measuredBefore: usage.windowMeasured,
        estimatedTotalBefore: usage.estimatedTotal,
      };
    }
  } else if (usage.compacted && usage.estimatedTotal !== null && usage.estimatedTotal > 0) {
    usedTokens =
      calibration && calibration.measuredBefore > 0 && calibration.estimatedTotalBefore > 0
        ? Math.max(
            1,
            Math.round(
              (usage.estimatedTotal * calibration.measuredBefore) /
                calibration.estimatedTotalBefore,
            ),
          )
        : Math.max(1, Math.round(usage.estimatedTotal));
    estimated = true;
  }

  const percentage = usedTokens !== null ? clampPercentage(usedTokens, maxTokens) : null;

  const autoCompactAtTokens =
    usage.compactionTrigger !== null && usage.compactionTrigger > 0
      ? usage.compactionTrigger
      : null;
  const cacheHitRate =
    usage.sessionCacheRead !== null && usage.sessionInput !== null
      ? computeCacheHitRate(usage.sessionCacheRead, usage.sessionInput)
      : null;
  return {
    context: {
      usedTokens,
      estimated,
      maxTokens,
      percentage,
      groups: usedTokens !== null ? extractOpenCodeContextGroups(usage, usedTokens) : null,
      autoCompactAtTokens,
      mayCompactSooner: false,
      inputTokens: usage.lastInput,
      cachedTokens: usage.lastCacheRead,
      outputTokens: usage.lastOutput,
    },
    autoCompactAtTokens,
    cacheHitRate,
    calibration: nextCalibration,
  };
}

export interface OpenCodeCatalogSnapshot {
  readonly rawModels: readonly OpenCodeModelInfo[];
  readonly providers: readonly OpenCodeProviderInfo[];
  readonly defaultModel: OpenCodeModelInfo | null;
  readonly agents: readonly OpenCodeAgentInfo[];
  readonly warmedUp: boolean;
}

/**
 * Fetches `/api/model`, `/api/provider`, `/api/model/default`, and `/api/agent` in parallel,
 * polling `/api/model` with `delaysMs` when the freshly booted server returns `[]` before
 * provider discovery completes (`opencode-v2-model-warmup.json`).
 */
export function pollOpenCodeCatalogWarmup(
  client: Pick<OpenCodeClient, 'getModels' | 'getProviders' | 'getDefaultModel' | 'getAgents'>,
  options?: {
    readonly cachedAgents?: readonly OpenCodeAgentInfo[] | undefined;
    readonly delaysMs?: readonly number[] | undefined;
  },
): Effect.Effect<OpenCodeCatalogSnapshot, OpenCodeClientError> {
  const delays = options?.delaysMs ?? OPENCODE_MODEL_WARMUP_DELAYS_MS;
  return Effect.gen(function* () {
    const [initialModels, initialProviders, initialDefault, agents] = yield* Effect.all(
      [
        client.getModels(),
        client.getProviders(),
        client.getDefaultModel().pipe(Effect.catch(() => Effect.succeed(null))),
        options?.cachedAgents !== undefined
          ? Effect.succeed(options.cachedAgents)
          : client.getAgents(),
      ],
      { concurrency: 'unbounded' },
    );

    if (initialModels.length > 0 && agents.length > 0) {
      return {
        rawModels: initialModels,
        providers: initialProviders,
        defaultModel: initialDefault,
        agents,
        warmedUp: true,
      };
    }

    let rawModels = initialModels;
    let warmedAgents = agents;
    for (const delayMs of delays) {
      yield* Effect.sleep(`${delayMs} millis`);
      if (rawModels.length === 0) {
        rawModels = yield* client.getModels();
      }
      if (warmedAgents.length === 0 && options?.cachedAgents === undefined) {
        warmedAgents = yield* client.getAgents();
      }
      if (
        rawModels.length > 0 &&
        (warmedAgents.length > 0 || options?.cachedAgents !== undefined)
      ) {
        const [providers, defaultModel] = yield* Effect.all(
          [
            client.getProviders(),
            client.getDefaultModel().pipe(Effect.catch(() => Effect.succeed(null))),
          ],
          { concurrency: 'unbounded' },
        );
        return { rawModels, providers, defaultModel, agents: warmedAgents, warmedUp: true };
      }
    }

    const [providers, defaultModel] =
      rawModels.length > 0
        ? yield* Effect.all(
            [
              client.getProviders(),
              client.getDefaultModel().pipe(Effect.catch(() => Effect.succeed(null))),
            ],
            { concurrency: 'unbounded' },
          )
        : ([initialProviders, initialDefault] as const);

    return {
      rawModels,
      providers,
      defaultModel,
      agents: warmedAgents,
      warmedUp: rawModels.length > 0,
    };
  });
}
