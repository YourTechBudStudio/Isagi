/**
 * Read-only OpenCode native last-used settings reader (`$XDG_STATE_HOME/opencode/model.json`)
 * and Fresh startup settings resolver (`program-design.md` §3.9, D-9).
 *
 * Never writes `model.json`, never reads `opencode.db`, strips `@isagi-<n>` aliases via
 * `aliasPattern` from `opencode/launch.ts`, and competes with Isagi's SQLite last-used via
 * `pickNewestCandidate`.
 */
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { ModelCapability } from '../../drivers/sdk/contract.js';
import {
  pickNewestCandidate,
  type LastUsedSettings,
  type TimestampedValue,
} from '../../drivers/sdk/last-used-settings.js';
import { aliasPattern } from '../launch.js';
import { asNonEmptyString, isRecord } from './client.js';

export interface OpenCodeNativeRecentModel {
  readonly providerID: string;
  readonly modelID: string;
}

export interface OpenCodeNativeLastUsed {
  readonly recentModels?: readonly OpenCodeNativeRecentModel[] | undefined;
  readonly variants?: Readonly<Record<string, string>> | undefined;
  readonly updatedAtMs?: number | undefined;
  readonly readError?: string | undefined;
}

export function openCodeStatePath(environment: NodeJS.ProcessEnv): string {
  const xdgState = environment['XDG_STATE_HOME']?.trim();
  if (xdgState && xdgState.length > 0) {
    return join(xdgState, 'opencode');
  }
  const home = environment['HOME']?.trim() || homedir();
  return join(home, '.local', 'state', 'opencode');
}

function stripAliasSuffix(modelId: string): string {
  const match = aliasPattern.exec(modelId);
  return match?.[1] ?? modelId;
}

function stripAliasFromFullModelKey(key: string): string {
  const slash = key.indexOf('/');
  if (slash <= 0) return stripAliasSuffix(key);
  const provider = key.slice(0, slash);
  const model = key.slice(slash + 1);
  return `${provider}/${stripAliasSuffix(model)}`;
}

/**
 * Reads `$XDG_STATE_HOME/opencode/model.json` defensively (strictly read-only).
 * Returns `{}` on missing files, or `{ readError }` (error code/name only, never file contents)
 * on unreadable or malformed files without throwing.
 */
export function readOpenCodeNativeLastUsed(options: {
  readonly environment: NodeJS.ProcessEnv;
  readonly stateDir?: string | undefined;
}): OpenCodeNativeLastUsed {
  const dir = options.stateDir ?? openCodeStatePath(options.environment);
  const modelPath = join(dir, 'model.json');
  try {
    const stat = statSync(modelPath);
    const text = readFileSync(modelPath, 'utf8');
    const parsed = JSON.parse(text) as unknown;
    if (!isRecord(parsed)) return {};

    const recentModels: OpenCodeNativeRecentModel[] = [];
    const rawRecent = Array.isArray(parsed['recent']) ? parsed['recent'] : [];
    for (const item of rawRecent) {
      if (!isRecord(item)) continue;
      const providerID = asNonEmptyString(item['providerID']);
      const rawModelID = asNonEmptyString(item['modelID']) ?? asNonEmptyString(item['id']);
      if (providerID === null || rawModelID === null) continue;
      recentModels.push({
        providerID,
        modelID: stripAliasSuffix(rawModelID),
      });
    }

    const variants: Record<string, string> = {};
    const rawVariants = isRecord(parsed['variant'])
      ? parsed['variant']
      : isRecord(parsed['variants'])
        ? parsed['variants']
        : null;
    if (rawVariants !== null) {
      for (const [rawKey, rawValue] of Object.entries(rawVariants)) {
        if (typeof rawValue !== 'string' || rawValue.length === 0) continue;
        const normalizedKey = stripAliasFromFullModelKey(rawKey);
        if (!(normalizedKey in variants)) {
          variants[normalizedKey] = rawValue;
        }
      }
    }

    return {
      ...(recentModels.length > 0 ? { recentModels } : {}),
      variants,
      updatedAtMs: stat.mtimeMs,
    };
  } catch (error) {
    const err = error as NodeJS.ErrnoException | null;
    if (err?.code === 'ENOENT') return {};
    return { readError: err?.code ?? (error instanceof Error ? error.name : 'ReadError') };
  }
}

export interface ResolveOpenCodeStartupSettingsInput {
  readonly isagiLastUsed?: LastUsedSettings | undefined;
  readonly native: OpenCodeNativeLastUsed;
  readonly models: readonly ModelCapability[];
  readonly fixedModel?: string | undefined;
  readonly fixedEffort?: string | undefined;
  readonly defaultModel?: string | null | undefined;
}

export interface ResolvedOpenCodeStartupSettings {
  readonly model: string | null;
  readonly effort: string | null;
}

/**
 * Resolves Fresh startup `model` and `effort` for OpenCode:
 * fixed (`initialSettings`) > newest of (Isagi SQLite last-used, native `model.json`) >
 * `GET /api/model/default` > first catalog model.
 */
export function resolveOpenCodeStartupSettings(
  input: ResolveOpenCodeStartupSettingsInput,
): ResolvedOpenCodeStartupSettings {
  const catalogById = new Map(input.models.map((m) => [m.id, m]));
  const isKnownModel = (id: string) => catalogById.size === 0 || catalogById.has(id);

  // Pick model
  let resolvedModel: string | null = null;
  let nativeWonModel = false;

  if (input.fixedModel !== undefined && input.fixedModel.length > 0) {
    resolvedModel = input.fixedModel;
  } else {
    let nativeCandidate: TimestampedValue<string> | undefined;
    if (input.native.updatedAtMs !== undefined && input.native.recentModels) {
      for (const recent of input.native.recentModels) {
        const fullId = `${recent.providerID}/${recent.modelID}`;
        if (isKnownModel(fullId)) {
          nativeCandidate = { value: fullId, updatedAtMs: input.native.updatedAtMs };
          break;
        }
      }
    }

    const isagiCandidate = input.isagiLastUsed?.model;
    const winner = pickNewestCandidate<string>([isagiCandidate, nativeCandidate], (id) =>
      isKnownModel(id),
    );
    if (winner !== undefined) {
      resolvedModel = winner.value;
      nativeWonModel =
        nativeCandidate !== undefined &&
        winner === nativeCandidate &&
        (isagiCandidate === undefined || nativeCandidate.updatedAtMs > isagiCandidate.updatedAtMs);
    } else if (input.defaultModel && isKnownModel(input.defaultModel)) {
      resolvedModel = input.defaultModel;
    } else if (input.models.length > 0) {
      resolvedModel = input.models[0]!.id;
    }
  }

  // Pick effort
  const modelCap = resolvedModel !== null ? catalogById.get(resolvedModel) : undefined;
  const isValidEffort = (effort: string | null): boolean => {
    if (effort === null) return true;
    if (modelCap === undefined) return true;
    return modelCap.supportedEfforts.includes(effort);
  };

  let resolvedEffort: string | null = null;
  if (input.fixedEffort !== undefined) {
    const normalized =
      input.fixedEffort === 'default' || input.fixedEffort === '' ? null : input.fixedEffort;
    resolvedEffort = isValidEffort(normalized) ? normalized : null;
  } else if (nativeWonModel && resolvedModel !== null) {
    const rawVariant = input.native.variants?.[resolvedModel];
    const normalized =
      rawVariant !== undefined && rawVariant !== 'default' && rawVariant.length > 0
        ? rawVariant
        : null;
    resolvedEffort = isValidEffort(normalized) ? normalized : null;
  } else if (input.isagiLastUsed?.effort !== undefined) {
    const candidate = input.isagiLastUsed.effort.value;
    resolvedEffort = isValidEffort(candidate) ? candidate : null;
  }

  return {
    model: resolvedModel,
    effort: resolvedEffort,
  };
}
