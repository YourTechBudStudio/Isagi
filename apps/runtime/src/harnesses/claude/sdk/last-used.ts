/**
 * Read-only inspection of Claude Code's native settings and a bounded set of recent interactive
 * session transcripts to recover the person's last-used `model`, `effort` and `approvalMode`
 * across Claude Code sessions.
 *
 * Strictly read-only (ADR 0007): never writes to `~/.claude` or project `.claude/` files.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import type { ModelInfo } from '@anthropic-ai/claude-agent-sdk';

import {
  parseIsoTimestampMs,
  pickNewestCandidate,
  readFileTailUtf8,
  type ComposerOption,
  type LastUsedSettings,
  type ModelCapability,
  type TimestampedValue,
} from '../../drivers/sdk/index.js';
import {
  claudeApprovalModeFromNative,
  parseClaudeApprovalModeId,
  type ClaudeApprovalModeId,
} from './approval-modes.js';
import { claudeConfigDir } from './resumable-sessions.js';

const MAX_RECENT_PROJECT_DIRS = 12;
const MAX_RECENT_TRANSCRIPTS = 30;
const TRANSCRIPT_TAIL_BYTES = 64 * 1024;

const ESCALATING_PROJECT_MODES = new Set(['bypassPermissions', 'auto', 'acceptEdits']);

export interface ClaudeNativeLastUsed {
  /** Low-priority fallback values from Claude's settings cascade (never timestamped by file mtime). */
  readonly settingsModel?: string | undefined;
  readonly settingsEffort?: string | undefined;
  readonly settingsModelEfforts: Readonly<Record<string, string>>;
  readonly settingsApprovalMode?: ClaudeApprovalModeId | undefined;
  /** Timestamped values from recent interactive Claude session transcripts. */
  readonly transcriptModel?: TimestampedValue<string> | undefined;
  readonly transcriptEffort?: TimestampedValue<string> | undefined;
  readonly transcriptApprovalMode?: TimestampedValue<ClaudeApprovalModeId> | undefined;
  /** Un-timestamped fallback when a recent transcript recorded a permission mode without a nearby timestamp. */
  readonly transcriptApprovalModeFallback?: ClaudeApprovalModeId | undefined;
}

export interface ReadClaudeNativeLastUsedOptions {
  readonly cwd: string;
  readonly environment?: NodeJS.ProcessEnv | undefined;
  /** Test seam; overrides `CLAUDE_CONFIG_DIR` / `~/.claude`. */
  readonly configDir?: string | undefined;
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

function listRecentTranscriptFiles(
  projectsDir: string,
  maxProjectDirs: number,
  maxFiles: number,
): readonly string[] {
  let projectEntries;
  try {
    projectEntries = readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const dirs: { readonly path: string; readonly mtimeMs: number }[] = [];
  for (const entry of projectEntries) {
    if (!entry.isDirectory()) continue;
    const fullPath = join(projectsDir, entry.name);
    try {
      dirs.push({ path: fullPath, mtimeMs: statSync(fullPath).mtimeMs });
    } catch {
      // Skip disappearing or unreadable project directories.
    }
  }
  dirs.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const candidates: { readonly path: string; readonly mtimeMs: number }[] = [];
  for (const dir of dirs.slice(0, maxProjectDirs)) {
    let files;
    try {
      files = readdirSync(dir.path, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.isFile() || !file.name.endsWith('.jsonl')) continue;
      const fullPath = join(dir.path, file.name);
      try {
        candidates.push({ path: fullPath, mtimeMs: statSync(fullPath).mtimeMs });
      } catch {
        // Skip disappearing or unreadable files.
      }
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates.slice(0, maxFiles).map((c) => c.path);
}

/**
 * Reads Claude Code's settings cascade (`~/.claude/settings.json`, `<cwd>/.claude/settings.json`,
 * `<cwd>/.claude/settings.local.json`) as low-priority fallbacks (ignoring escalating approval modes
 * from project/local files) and scans a bounded set of recent Claude session transcripts.
 */
export function readClaudeNativeLastUsed(
  options: ReadClaudeNativeLastUsedOptions,
): ClaudeNativeLastUsed {
  const configDir = options.configDir ?? claudeConfigDir(options.environment ?? process.env);

  let settingsModel: string | undefined;
  let settingsEffort: string | undefined;
  const settingsModelEfforts: Record<string, string> = {};
  let settingsApprovalMode: ClaudeApprovalModeId | undefined;

  const settingsFiles: readonly { readonly path: string; readonly isProjectScoped: boolean }[] = [
    { path: join(configDir, 'settings.json'), isProjectScoped: false },
    { path: join(options.cwd, '.claude', 'settings.json'), isProjectScoped: true },
    { path: join(options.cwd, '.claude', 'settings.local.json'), isProjectScoped: true },
  ];

  for (const entry of settingsFiles) {
    const data = readJsonRecord(entry.path);
    if (data === null) continue;

    if (typeof data['model'] === 'string' && data['model'].trim().length > 0) {
      settingsModel = data['model'].trim();
    }
    if (typeof data['effortLevel'] === 'string' && data['effortLevel'].trim().length > 0) {
      settingsEffort = data['effortLevel'].trim();
    }
    const modelSettingsRaw = data['modelSettings'];
    if (
      typeof modelSettingsRaw === 'object' &&
      modelSettingsRaw !== null &&
      !Array.isArray(modelSettingsRaw)
    ) {
      for (const [modelKey, value] of Object.entries(modelSettingsRaw)) {
        if (typeof value !== 'object' || value === null || Array.isArray(value)) continue;
        const effortVal = (value as Record<string, unknown>)['effortLevel'];
        if (typeof effortVal === 'string' && effortVal.trim().length > 0) {
          settingsModelEfforts[modelKey] = effortVal.trim();
        }
      }
    }
    const permissionsRaw = data['permissions'];
    if (
      typeof permissionsRaw === 'object' &&
      permissionsRaw !== null &&
      !Array.isArray(permissionsRaw)
    ) {
      const defaultMode = (permissionsRaw as Record<string, unknown>)['defaultMode'];
      if (
        typeof defaultMode === 'string' &&
        !(entry.isProjectScoped && ESCALATING_PROJECT_MODES.has(defaultMode))
      ) {
        const mapped = claudeApprovalModeFromNative(defaultMode);
        if (mapped !== null && mapped !== 'plan') {
          settingsApprovalMode = mapped;
        }
      }
    }
  }

  let transcriptModel: TimestampedValue<string> | undefined;
  let transcriptEffort: TimestampedValue<string> | undefined;
  let transcriptApprovalMode: TimestampedValue<ClaudeApprovalModeId> | undefined;
  let transcriptApprovalModeFallback: ClaudeApprovalModeId | undefined;

  const recentFiles = listRecentTranscriptFiles(
    join(configDir, 'projects'),
    MAX_RECENT_PROJECT_DIRS,
    MAX_RECENT_TRANSCRIPTS,
  );
  for (const filePath of recentFiles) {
    if (
      transcriptModel !== undefined &&
      transcriptEffort !== undefined &&
      (transcriptApprovalMode !== undefined || transcriptApprovalModeFallback !== undefined)
    ) {
      break;
    }
    let tail: string;
    try {
      tail = readFileTailUtf8(filePath, TRANSCRIPT_TAIL_BYTES);
    } catch {
      continue;
    }
    if (!tail) continue;

    const records: Record<string, unknown>[] = [];
    for (const rawLine of tail.split('\n')) {
      const line = rawLine.trim();
      if (!line) continue;
      try {
        const parsed: unknown = JSON.parse(line);
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          records.push(parsed as Record<string, unknown>);
        }
      } catch {
        // Ignore malformed lines in the tail.
      }
    }

    // Skip transcripts written by SDK-driven sessions (e.g. `sdk-ts` from Isagi GUI, workflows,
    // or unattended agents); the person's own Isagi GUI choices live in `harness_last_used_settings`.
    const isSdkTranscript = records.some(
      (rec) => typeof rec['entrypoint'] === 'string' && rec['entrypoint'].startsWith('sdk-'),
    );
    if (isSdkTranscript) continue;

    // Track the nearest timestamp around entries that omit `timestamp` (such as `permission-mode`).
    let lastSeenTs: number | null = null;
    const nearestTs = new Array<number | null>(records.length).fill(null);
    for (let i = 0; i < records.length; i += 1) {
      const ts = parseIsoTimestampMs(records[i]!['timestamp']);
      if (ts !== null) lastSeenTs = ts;
      nearestTs[i] = lastSeenTs;
    }

    for (let i = records.length - 1; i >= 0; i -= 1) {
      const rec = records[i]!;
      if (rec['isSidechain'] === true) continue;
      const type = rec['type'];
      const entryTs = parseIsoTimestampMs(rec['timestamp']);

      if (type === 'assistant' && entryTs !== null) {
        if (transcriptModel === undefined) {
          const requestedModel = rec['requestedModel'];
          const message =
            typeof rec['message'] === 'object' && rec['message'] !== null
              ? (rec['message'] as Record<string, unknown>)
              : null;
          const rawModel =
            typeof requestedModel === 'string' && requestedModel.trim().length > 0
              ? requestedModel.trim()
              : typeof message?.['model'] === 'string' && message['model'].trim().length > 0
                ? message['model'].trim()
                : null;
          if (rawModel !== null) {
            transcriptModel = { value: rawModel, updatedAtMs: entryTs };
          }
        }
        if (transcriptEffort === undefined) {
          const rawEffort = rec['perTurnEffort'] ?? rec['effort'];
          if (typeof rawEffort === 'string' && rawEffort.trim().length > 0) {
            transcriptEffort = { value: rawEffort.trim(), updatedAtMs: entryTs };
          }
        }
      } else if (
        type === 'permission-mode' &&
        transcriptApprovalMode === undefined &&
        transcriptApprovalModeFallback === undefined
      ) {
        const rawMode = rec['permissionMode'];
        if (typeof rawMode === 'string') {
          const mapped = claudeApprovalModeFromNative(rawMode);
          if (mapped !== null && mapped !== 'plan') {
            const ts = entryTs ?? nearestTs[i] ?? null;
            if (ts !== null) {
              transcriptApprovalMode = { value: mapped, updatedAtMs: ts };
            } else {
              transcriptApprovalModeFallback = mapped;
            }
          }
        }
      }
    }
  }

  return {
    settingsModel,
    settingsEffort,
    settingsModelEfforts,
    settingsApprovalMode,
    transcriptModel,
    transcriptEffort,
    transcriptApprovalMode,
    transcriptApprovalModeFallback,
  };
}

function stripContextSuffix(model: string): string {
  return model.replace(/\[[^\]]+\]$/, '').trim();
}

/**
 * Matches a candidate model string (from Isagi's store, `~/.claude/settings.json`, or a transcript)
 * against the live `ModelInfo[]` returned by Claude's `supportedModels()`.
 */
export function matchClaudeModelId(
  candidate: string,
  modelsRaw: readonly ModelInfo[],
): string | null {
  const trimmed = candidate.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  const stripped = stripContextSuffix(trimmed).toLowerCase();

  for (const model of modelsRaw) {
    if (model.value.toLowerCase() === lower) return model.value;
  }
  for (const model of modelsRaw) {
    if (model.value.toLowerCase() === stripped) return model.value;
  }

  // Match against `resolvedModel` (preferring a named entry like `opus` over `"default"`).
  let defaultFallback: string | null = null;
  for (const model of modelsRaw) {
    const resolved = (model as { readonly resolvedModel?: string }).resolvedModel;
    if (typeof resolved !== 'string') continue;
    const resolvedLower = resolved.toLowerCase();
    const resolvedStripped = stripContextSuffix(resolved).toLowerCase();
    if (resolvedLower === lower || resolvedLower === stripped || resolvedStripped === stripped) {
      if (model.value !== 'default') return model.value;
      defaultFallback = model.value;
    }
  }
  return defaultFallback;
}

export interface ResolvedClaudeStartupSettings {
  readonly model: string | null;
  readonly effort: string | null;
  readonly approvalMode: ClaudeApprovalModeId | null;
}

/**
 * Resolves initial `model`, `effort`, and `approvalMode` for a brand-new Claude GUI session
 * by comparing timestamped Isagi and transcript choices, falling back to Claude's user settings
 * cascade and then harness defaults.
 */
export function resolveClaudeStartupSettings(input: {
  readonly isagiLastUsed?: LastUsedSettings | undefined;
  readonly nativeLastUsed: ClaudeNativeLastUsed;
  readonly modelsRaw: readonly ModelInfo[];
  readonly models: readonly ModelCapability[];
  readonly approvalModes: readonly ComposerOption[];
  readonly fixedModel: string | null;
  readonly fixedEffort: string | null;
  readonly fixedApprovalMode: ClaudeApprovalModeId | null;
}): ResolvedClaudeStartupSettings {
  const mapModelCandidate = (
    candidate: TimestampedValue<string> | undefined,
  ): TimestampedValue<string> | undefined => {
    if (candidate === undefined) return undefined;
    const matched = matchClaudeModelId(candidate.value, input.modelsRaw);
    return matched !== null ? { value: matched, updatedAtMs: candidate.updatedAtMs } : undefined;
  };

  let pickedModel: TimestampedValue<string> | undefined;
  let model = input.fixedModel;
  if (model === null) {
    pickedModel = pickNewestCandidate<string>([
      mapModelCandidate(input.isagiLastUsed?.model),
      mapModelCandidate(input.nativeLastUsed.transcriptModel),
    ]);
    const settingsFallback = input.nativeLastUsed.settingsModel
      ? matchClaudeModelId(input.nativeLastUsed.settingsModel, input.modelsRaw)
      : null;
    model = pickedModel?.value ?? settingsFallback ?? input.models[0]?.id ?? null;
  }

  const matchedCap = input.models.find((m) => m.id === model);
  const matchedRaw = input.modelsRaw.find((m) => m.value === model);
  const resolvedCanonical = (matchedRaw as { readonly resolvedModel?: string } | undefined)
    ?.resolvedModel;

  let effort = input.fixedEffort;
  if (effort === null && matchedCap !== undefined) {
    const supported = matchedCap.supportedEfforts;
    const isValidEffort = (val: string | null): boolean =>
      val === null ? supported.length === 0 : supported.includes(val);

    // Only reuse a timestamped effort if it is at least as recent as the winning model choice,
    // so an older effort from a different model never overrides a newer model pick.
    const minEffortTs = pickedModel?.updatedAtMs ?? -Infinity;
    const freshEffort = (
      candidate: TimestampedValue<string | null> | undefined,
    ): TimestampedValue<string | null> | undefined =>
      candidate !== undefined && candidate.updatedAtMs >= minEffortTs ? candidate : undefined;

    const pickedEffort = pickNewestCandidate<string | null>(
      [
        freshEffort(input.isagiLastUsed?.effort),
        freshEffort(input.nativeLastUsed.transcriptEffort),
      ],
      isValidEffort,
    );

    const settingsFallbackEffort =
      (resolvedCanonical
        ? input.nativeLastUsed.settingsModelEfforts[resolvedCanonical]
        : undefined) ??
      (model ? input.nativeLastUsed.settingsModelEfforts[model] : undefined) ??
      input.nativeLastUsed.settingsEffort;

    effort =
      pickedEffort !== undefined
        ? pickedEffort.value
        : settingsFallbackEffort !== undefined && isValidEffort(settingsFallbackEffort)
          ? settingsFallbackEffort
          : (matchedCap.defaultEffort ?? null);
  }

  const availableModes = new Set(input.approvalModes.filter((m) => m.available).map((m) => m.id));
  const isValidMode = (mode: ClaudeApprovalModeId): boolean => availableModes.has(mode);

  const rawIsagiMode = input.isagiLastUsed?.options?.approvalMode;
  const parsedIsagiMode = rawIsagiMode ? parseClaudeApprovalModeId(rawIsagiMode.value) : null;
  const isagiModeCandidate: TimestampedValue<ClaudeApprovalModeId> | undefined =
    rawIsagiMode && parsedIsagiMode !== null
      ? { value: parsedIsagiMode, updatedAtMs: rawIsagiMode.updatedAtMs }
      : undefined;

  let approvalMode = input.fixedApprovalMode;
  if (approvalMode === null) {
    const pickedMode = pickNewestCandidate<ClaudeApprovalModeId>(
      [isagiModeCandidate, input.nativeLastUsed.transcriptApprovalMode],
      isValidMode,
    );
    const fallbackMode =
      input.nativeLastUsed.transcriptApprovalModeFallback ??
      input.nativeLastUsed.settingsApprovalMode;
    approvalMode =
      pickedMode?.value ??
      (fallbackMode !== undefined && isValidMode(fallbackMode) ? fallbackMode : null);
  }

  return { model, effort, approvalMode };
}
