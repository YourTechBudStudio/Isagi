/**
 * Read-only inspection of Antigravity CLI's native `settings.json` to recover the person's
 * last-used `model`, `effort` and `approvalMode` from `agy` CLI/TUI sessions.
 *
 * `agy acp` (including Isagi-driven workflow agents) writes conversations to the same
 * `app_data_dir = 'antigravity-cli'` / `source = 'CORTEX_TRAJECTORY_SOURCE_CLI'` bucket in
 * `conversation_summaries.db` with no distinguishing marker, whereas `settings.json` is written
 * only by `agy` CLI/TUI and never by `agy acp`. Reading `settings.json` as a fallback behind
 * Isagi's own SQLite store therefore covers both `agy` TUI and Isagi GUI without leaking
 * workflow-driven `agy acp` sessions (ADR 0007).
 *
 * Strictly read-only (ADR 0007): never writes to `~/.gemini/antigravity-cli/`.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  pickNewestCandidate,
  type ComposerOption,
  type LastUsedSettings,
  type ModelCapability,
  type TimestampedValue,
} from '../../drivers/sdk/index.js';
import { agyGeminiRoot } from '../paths.js';
import {
  parseAntigravityApprovalModeId,
  type AntigravityApprovalModeId,
} from './approval-modes.js';

const PAREN_EFFORT_RE = /\((none|low|medium|high|xhigh|max)\)\s*$/i;
const SLUG_EFFORT_RE = /-(none|low|medium|high|xhigh|max)$/i;

export interface AntigravityNativeLastUsed {
  /** Low-priority fallback values from `~/.gemini/antigravity-cli/settings.json` (never timestamped by file mtime). */
  readonly settingsModel?: string | undefined;
  readonly settingsEffort?: string | undefined;
  readonly settingsApprovalMode?: AntigravityApprovalModeId | undefined;
}

export interface ReadAntigravityNativeLastUsedOptions {
  readonly environment?: NodeJS.ProcessEnv | undefined;
  /** Test seam; overrides the home directory containing `.gemini/`. */
  readonly homeDir?: string | undefined;
}

/** Extracts an effort level embedded in an Antigravity model label or slug, e.g. `(Medium)` or `-medium`. */
export function parseAntigravityEffortFromModel(model: string): string | null {
  const paren = PAREN_EFFORT_RE.exec(model.trim());
  if (paren?.[1]) return paren[1].toLowerCase();
  const slug = SLUG_EFFORT_RE.exec(model.trim());
  if (slug?.[1]) return slug[1].toLowerCase();
  return null;
}

function mapAntigravitySettingsApprovalMode(
  agentMode: unknown,
  toolPermission: unknown,
): AntigravityApprovalModeId | null {
  if (toolPermission === 'always-proceed') return 'bypass';
  if (typeof agentMode === 'string') {
    const normalized = agentMode.trim().toLowerCase();
    if (normalized === 'auto') return 'auto';
    if (normalized === 'accept-edits') return 'auto-edit';
    if (normalized === 'default') return 'ask';
    if (normalized === 'plan') return null;
  }
  if (toolPermission === 'request-review' || toolPermission === 'strict') {
    return 'ask';
  }
  return null;
}

function readJsonRecord(path: string): Record<string, unknown> | null {
  try {
    const raw: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
    return raw as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Reads Antigravity CLI's `settings.json` as low-priority fallbacks. Malformed or unreadable
 * `settings.json` files are ignored without echoing file contents.
 */
export function readAntigravityNativeLastUsed(
  options: ReadAntigravityNativeLastUsedOptions,
): AntigravityNativeLastUsed {
  const env = options.environment ?? process.env;
  const geminiRoot = options.homeDir ? join(options.homeDir, '.gemini') : agyGeminiRoot(env);

  let settingsModel: string | undefined;
  let settingsEffort: string | undefined;
  let settingsApprovalMode: AntigravityApprovalModeId | undefined;

  const settingsPath = join(geminiRoot, 'antigravity-cli', 'settings.json');
  if (existsSync(settingsPath)) {
    const data = readJsonRecord(settingsPath);
    if (data !== null) {
      if (typeof data['model'] === 'string' && data['model'].trim().length > 0) {
        const modelStr = data['model'].trim();
        settingsModel = modelStr;
        const embeddedEffort = parseAntigravityEffortFromModel(modelStr);
        if (embeddedEffort !== null) settingsEffort = embeddedEffort;
      }
      if (typeof data['effort'] === 'string' && data['effort'].trim().length > 0) {
        settingsEffort = data['effort'].trim().toLowerCase();
      }
      const mode = mapAntigravitySettingsApprovalMode(data['agentMode'], data['toolPermission']);
      if (mode !== null) settingsApprovalMode = mode;
    }
  }

  return {
    settingsModel,
    settingsEffort,
    settingsApprovalMode,
  };
}

/** Matches a candidate model slug or display label against Antigravity's live `ModelCapability[]`. */
export function matchAntigravityModel(
  candidate: string,
  models: readonly ModelCapability[],
): ModelCapability | null {
  const lower = candidate.trim().toLowerCase();
  if (!lower) return null;
  for (const model of models) {
    if (model.id.toLowerCase() === lower) return model;
  }
  for (const model of models) {
    if (model.displayName.toLowerCase() === lower) return model;
  }
  return null;
}

export interface ResolvedAntigravityStartupSettings {
  readonly model: string | null;
  readonly effort: string | null;
  readonly approvalMode: AntigravityApprovalModeId | null;
  readonly effectiveApprovalMode: AntigravityApprovalModeId | null;
}

/**
 * Resolves initial `model`, `effort`, and `approvalMode` for a brand-new Antigravity GUI session
 * after ACP `session/new` capabilities arrive, preferring Isagi's timestamped store, then
 * `settings.json`, and finally ACP's `currentValue` defaults.
 */
export function resolveAntigravityStartupSettings(input: {
  readonly isagiLastUsed?: LastUsedSettings | undefined;
  readonly nativeLastUsed: AntigravityNativeLastUsed;
  readonly models: readonly ModelCapability[];
  readonly approvalModes: readonly ComposerOption[];
  readonly acpDefaultModel: string | null;
  readonly acpDefaultEffort: string | null;
  readonly acpDefaultApprovalMode: AntigravityApprovalModeId | null;
  readonly fixedModel: string | null;
  readonly fixedEffort: string | null;
  readonly fixedApprovalMode: AntigravityApprovalModeId | null;
}): ResolvedAntigravityStartupSettings {
  const mapModelCandidate = (
    candidate: TimestampedValue<string> | undefined,
  ): TimestampedValue<string> | undefined => {
    if (candidate === undefined) return undefined;
    const matched = matchAntigravityModel(candidate.value, input.models);
    return matched !== null ? { value: matched.id, updatedAtMs: candidate.updatedAtMs } : undefined;
  };

  let pickedModel: TimestampedValue<string> | undefined;
  let model = input.fixedModel;
  if (model !== null && input.models.length > 0) {
    const normalized = matchAntigravityModel(model, input.models);
    if (normalized !== null) model = normalized.id;
  } else if (model === null) {
    pickedModel = pickNewestCandidate<string>([mapModelCandidate(input.isagiLastUsed?.model)]);
    const settingsFallback = input.nativeLastUsed.settingsModel
      ? (matchAntigravityModel(input.nativeLastUsed.settingsModel, input.models)?.id ?? null)
      : null;
    model =
      pickedModel?.value ??
      settingsFallback ??
      input.acpDefaultModel ??
      input.models[0]?.id ??
      null;
  }

  const matchedCap = input.models.find((m) => m.id === model);
  let effort = input.fixedEffort;
  if (effort === null && matchedCap !== undefined) {
    const supported = matchedCap.supportedEfforts;
    const isValidEffort = (val: string | null): boolean =>
      val === null ? supported.length === 0 : supported.length === 0 || supported.includes(val);

    const minEffortTs = pickedModel?.updatedAtMs ?? -Infinity;
    const freshEffort = (
      candidate: TimestampedValue<string | null> | undefined,
    ): TimestampedValue<string | null> | undefined =>
      candidate !== undefined && candidate.updatedAtMs >= minEffortTs ? candidate : undefined;

    const modelEmbeddedEffort =
      pickedModel !== undefined ? parseAntigravityEffortFromModel(pickedModel.value) : null;
    const modelEffortCandidate: TimestampedValue<string> | undefined =
      modelEmbeddedEffort !== null && pickedModel !== undefined
        ? { value: modelEmbeddedEffort, updatedAtMs: pickedModel.updatedAtMs }
        : undefined;

    const pickedEffort = pickNewestCandidate<string | null>(
      [freshEffort(input.isagiLastUsed?.effort), modelEffortCandidate],
      isValidEffort,
    );
    effort =
      pickedEffort !== undefined
        ? pickedEffort.value
        : input.nativeLastUsed.settingsEffort !== undefined &&
            isValidEffort(input.nativeLastUsed.settingsEffort)
          ? input.nativeLastUsed.settingsEffort
          : (input.acpDefaultEffort ?? matchedCap.defaultEffort ?? null);
  }

  const availableModes = new Set(input.approvalModes.filter((m) => m.available).map((m) => m.id));
  const isValidMode = (mode: AntigravityApprovalModeId): boolean => availableModes.has(mode);

  const rawIsagiMode = input.isagiLastUsed?.options?.approvalMode;
  const parsedIsagiMode = rawIsagiMode ? parseAntigravityApprovalModeId(rawIsagiMode.value) : null;
  const isagiModeCandidate: TimestampedValue<AntigravityApprovalModeId> | undefined =
    rawIsagiMode && parsedIsagiMode !== null
      ? { value: parsedIsagiMode, updatedAtMs: rawIsagiMode.updatedAtMs }
      : undefined;

  let approvalMode = input.fixedApprovalMode;
  if (approvalMode === null) {
    const pickedMode = pickNewestCandidate<AntigravityApprovalModeId>(
      [isagiModeCandidate],
      isValidMode,
    );
    const settingsFallback = input.nativeLastUsed.settingsApprovalMode;
    approvalMode =
      pickedMode?.value ??
      (settingsFallback !== undefined && isValidMode(settingsFallback) ? settingsFallback : null);
  }

  const effectiveApprovalMode = approvalMode ?? input.acpDefaultApprovalMode;
  return { model, effort, approvalMode, effectiveApprovalMode };
}
