/**
 * Read-only inspection of Codex's native session database (`state_5.sqlite`) and `config/read`
 * output to recover the person's last-used `model`, `effort` and `approvalMode` across user-driven
 * Codex surfaces (CLI/TUI, VS Code, Codex Desktop, and Isagi), excluding internal probe/headless
 * and subagent threads.
 *
 * Strictly read-only (ADR 0007): never writes to `~/.codex/config.toml` or `state_5.sqlite`.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import Database from 'better-sqlite3';

import {
  parseEpochMs,
  pickNewestCandidate,
  type ComposerOption,
  type LastUsedSettings,
  type ModelCapability,
  type TimestampedValue,
} from '../../drivers/sdk/index.js';
import {
  matchCodexEffectiveMode,
  parseCodexApprovalModeId,
  type CodexApprovalModeId,
} from './approval-modes.js';
import { codexHomeDir } from './resumable-sessions.js';

export interface CodexNativeLastUsed {
  readonly threadModel?: TimestampedValue<string> | undefined;
  readonly threadEffort?: TimestampedValue<string> | undefined;
  readonly threadApprovalMode?: TimestampedValue<CodexApprovalModeId> | undefined;
}

/** Low-priority fallback values from Codex's `config/read` (never timestamped by file mtime). */
export interface CodexConfigReadValues {
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
  readonly approvalMode?: CodexApprovalModeId | undefined;
}

export interface ReadCodexNativeLastUsedOptions {
  readonly environment?: NodeJS.ProcessEnv | undefined;
  /** Test seam; overrides `CODEX_HOME` / `~/.codex`. */
  readonly codexHome?: string | undefined;
}

interface LatestCodexThreadRow {
  readonly model: string | null;
  readonly reasoning_effort: string | null;
  readonly approval_mode: string | null;
  readonly sandbox_policy: string | null;
  readonly updated_ms: number | null;
}

/**
 * Decodes `threads.sandbox_policy` from Codex's `state_5.sqlite` into a normalized sandbox mode
 * string understood by `matchCodexEffectiveMode`.
 */
export function decodeCodexSqliteSandboxMode(
  raw: string | null | undefined,
): 'read-only' | 'workspace-write' | 'danger-full-access' | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed === 'read-only' || trimmed === 'readOnly') return 'read-only';
  if (trimmed === 'workspace-write' || trimmed === 'workspaceWrite') return 'workspace-write';
  if (trimmed === 'danger-full-access' || trimmed === 'dangerFullAccess') {
    return 'danger-full-access';
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const rec = parsed as Record<string, unknown>;
  const type = rec['type'];
  if (type === 'disabled' || type === 'danger-full-access' || type === 'dangerFullAccess') {
    return 'danger-full-access';
  }
  if (type === 'read-only' || type === 'readOnly') return 'read-only';
  if (type === 'workspace-write' || type === 'workspaceWrite') return 'workspace-write';
  if (type === 'managed') {
    const fs = rec['file_system'];
    if (typeof fs === 'object' && fs !== null && !Array.isArray(fs)) {
      const entries = (fs as Record<string, unknown>)['entries'];
      if (Array.isArray(entries)) {
        const hasWrite = entries.some(
          (entry) =>
            typeof entry === 'object' &&
            entry !== null &&
            (entry as Record<string, unknown>)['access'] === 'write',
        );
        return hasWrite ? 'workspace-write' : 'read-only';
      }
    }
  }
  return null;
}

/**
 * Reads the most recent user-driven interactive Codex thread from `$CODEX_HOME/state_5.sqlite`,
 * excluding `exec`, subagents, and internal probe/capture/Fluidcast originators.
 */
export function readCodexNativeLastUsed(
  options: ReadCodexNativeLastUsedOptions,
): CodexNativeLastUsed {
  const home = options.codexHome ?? codexHomeDir(options.environment ?? process.env);
  const dbPath = join(home, 'state_5.sqlite');
  if (!existsSync(dbPath)) {
    return {};
  }

  let row: LatestCodexThreadRow | undefined;
  let db: Database.Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    row = db
      .prepare(
        `SELECT model, reasoning_effort, approval_mode, sandbox_policy,
                COALESCE(recency_at_ms, updated_at_ms, created_at_ms) AS updated_ms
         FROM threads
         WHERE archived = 0
           AND preview <> ''
           AND attached_thread_parent_id IS NULL
           AND (
             source IN ('cli', '{"custom":"atlas"}', '{"custom":"chatgpt"}')
             OR (
               source = 'vscode'
               AND (originator IS NULL OR originator IN ('', 'codex_vscode', 'codex-vscode', 'Codex Desktop'))
             )
           )
           AND (originator IS NULL OR LOWER(originator) NOT LIKE '%probe%')
         ORDER BY updated_ms DESC, id DESC
         LIMIT 1`,
      )
      .get() as LatestCodexThreadRow | undefined;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close errors on read-only DB handle.
    }
  }

  if (row === undefined) return {};
  const ts = parseEpochMs(row.updated_ms);
  if (ts === null) return {};

  const threadModel =
    typeof row.model === 'string' && row.model.trim().length > 0
      ? { value: row.model.trim(), updatedAtMs: ts }
      : undefined;
  const threadEffort =
    typeof row.reasoning_effort === 'string' && row.reasoning_effort.trim().length > 0
      ? { value: row.reasoning_effort.trim(), updatedAtMs: ts }
      : undefined;
  const sandboxMode = decodeCodexSqliteSandboxMode(row.sandbox_policy);
  const matchedMode = matchCodexEffectiveMode({
    approvalPolicy: row.approval_mode ?? undefined,
    sandbox: sandboxMode ?? undefined,
  });
  const threadApprovalMode =
    matchedMode !== null ? { value: matchedMode, updatedAtMs: ts } : undefined;

  return {
    threadModel,
    threadEffort,
    threadApprovalMode,
  };
}

function isProjectOrigin(origins: Record<string, unknown> | null, key: string): boolean {
  if (origins === null) return false;
  const entry = origins[key];
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return false;
  const name = (entry as Record<string, unknown>)['name'];
  if (typeof name === 'object' && name !== null && !Array.isArray(name)) {
    return (name as Record<string, unknown>)['type'] === 'project';
  }
  return name === 'project';
}

/**
 * Extracts `model`, `model_reasoning_effort`, and approval mode from Codex's `config/read`
 * response as low-priority fallbacks, ignoring escalating `bypass` values from project layers.
 */
export function parseCodexConfigRead(configRaw: unknown): CodexConfigReadValues {
  if (typeof configRaw !== 'object' || configRaw === null || Array.isArray(configRaw)) return {};
  const outer = configRaw as Record<string, unknown>;
  const cfg =
    typeof outer['config'] === 'object' &&
    outer['config'] !== null &&
    !Array.isArray(outer['config'])
      ? (outer['config'] as Record<string, unknown>)
      : outer;
  const origins =
    typeof outer['origins'] === 'object' &&
    outer['origins'] !== null &&
    !Array.isArray(outer['origins'])
      ? (outer['origins'] as Record<string, unknown>)
      : null;

  const modelRaw = cfg['model'];
  const effortRaw = cfg['model_reasoning_effort'] ?? cfg['modelReasoningEffort'];
  const approvalPolicyRaw = cfg['approval_policy'] ?? cfg['approvalPolicy'];
  const sandboxModeRaw = cfg['sandbox_mode'] ?? cfg['sandboxMode'];

  const model =
    typeof modelRaw === 'string' && modelRaw.trim().length > 0 ? modelRaw.trim() : undefined;
  const effort =
    typeof effortRaw === 'string' && effortRaw.trim().length > 0 ? effortRaw.trim() : undefined;

  // When `approval_policy` is `on-request` and `sandbox_mode` is unset, Codex defaults to `workspace-write`.
  const effectiveSandbox =
    sandboxModeRaw ?? (approvalPolicyRaw === 'on-request' ? 'workspace-write' : undefined);
  let approvalMode =
    matchCodexEffectiveMode({
      approvalPolicy: approvalPolicyRaw,
      sandbox: effectiveSandbox,
    }) ?? undefined;

  if (
    approvalMode === 'bypass' &&
    (isProjectOrigin(origins, 'approval_policy') || isProjectOrigin(origins, 'sandbox_mode'))
  ) {
    approvalMode = undefined;
  }

  return { model, effort, approvalMode };
}

export interface ResolvedCodexStartupSettings {
  readonly model: string | null;
  readonly effort: string | null;
  readonly approvalMode: CodexApprovalModeId | null;
  readonly effectiveApprovalMode: CodexApprovalModeId | null;
}

/**
 * Resolves initial `model`, `effort`, and `approvalMode` for a brand-new Codex GUI session across
 * timestamped Isagi and `state_5.sqlite` interactive threads, falling back to `config/read` and
 * then catalog defaults.
 */
export function resolveCodexStartupSettings(input: {
  readonly isagiLastUsed?: LastUsedSettings | undefined;
  readonly nativeLastUsed: CodexNativeLastUsed;
  readonly configRead: CodexConfigReadValues;
  readonly models: readonly ModelCapability[];
  readonly defaultModelId: string | null;
  readonly defaultEffortByModel: ReadonlyMap<string, string>;
  readonly approvalModes: readonly ComposerOption[];
  readonly fixedModel: string | null;
  readonly fixedEffort: string | null;
  readonly fixedApprovalMode: CodexApprovalModeId | null;
}): ResolvedCodexStartupSettings {
  const validModelIds = new Set(input.models.map((m) => m.id));
  const isValidModel = (id: string): boolean =>
    validModelIds.size === 0 ? id.length > 0 : validModelIds.has(id);

  let pickedModel: TimestampedValue<string> | undefined;
  let model = input.fixedModel;
  if (model === null) {
    pickedModel = pickNewestCandidate<string>(
      [input.isagiLastUsed?.model, input.nativeLastUsed.threadModel],
      isValidModel,
    );
    model =
      pickedModel?.value ??
      (input.configRead.model && isValidModel(input.configRead.model)
        ? input.configRead.model
        : null) ??
      input.defaultModelId;
  }

  const matchedCap = input.models.find((m) => m.id === model);
  let effort = input.fixedEffort;
  if (effort === null && model !== null) {
    const supported = matchedCap?.supportedEfforts ?? [];
    const isValidEffort = (val: string | null): boolean =>
      val === null ? supported.length === 0 : supported.length === 0 || supported.includes(val);

    const minEffortTs = pickedModel?.updatedAtMs ?? -Infinity;
    const freshEffort = (
      candidate: TimestampedValue<string | null> | undefined,
    ): TimestampedValue<string | null> | undefined =>
      candidate !== undefined && candidate.updatedAtMs >= minEffortTs ? candidate : undefined;

    const pickedEffort = pickNewestCandidate<string | null>(
      [freshEffort(input.isagiLastUsed?.effort), freshEffort(input.nativeLastUsed.threadEffort)],
      isValidEffort,
    );
    effort =
      pickedEffort !== undefined
        ? pickedEffort.value
        : input.configRead.effort && isValidEffort(input.configRead.effort)
          ? input.configRead.effort
          : (input.defaultEffortByModel.get(model) ?? matchedCap?.defaultEffort ?? null);
  }

  const availableModes = new Set(input.approvalModes.filter((m) => m.available).map((m) => m.id));
  const isValidMode = (mode: CodexApprovalModeId): boolean => availableModes.has(mode);

  const defaultApprovalMode =
    parseCodexApprovalModeId(
      input.approvalModes.find((m) => m.isHarnessDefault && m.available)?.id ??
        input.approvalModes.find((m) => m.available)?.id,
    ) ?? null;

  const rawIsagiMode = input.isagiLastUsed?.options?.approvalMode;
  const parsedIsagiMode = rawIsagiMode ? parseCodexApprovalModeId(rawIsagiMode.value) : null;
  const isagiModeCandidate: TimestampedValue<CodexApprovalModeId> | undefined =
    rawIsagiMode && parsedIsagiMode !== null
      ? { value: parsedIsagiMode, updatedAtMs: rawIsagiMode.updatedAtMs }
      : undefined;

  let approvalMode = input.fixedApprovalMode;
  if (approvalMode === null) {
    const pickedMode = pickNewestCandidate<CodexApprovalModeId>(
      [isagiModeCandidate, input.nativeLastUsed.threadApprovalMode],
      isValidMode,
    );
    approvalMode =
      pickedMode?.value ??
      (input.configRead.approvalMode && isValidMode(input.configRead.approvalMode)
        ? input.configRead.approvalMode
        : null);
  }

  const effectiveApprovalMode = approvalMode ?? defaultApprovalMode;
  return { model, effort, approvalMode, effectiveApprovalMode };
}
