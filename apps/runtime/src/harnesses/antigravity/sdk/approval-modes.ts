/**
 * Fixed Antigravity approval-mode table, `agy models` TSV parser, live `configOptions`
 * narrowing, and Plan hand-off helpers (D11 + Capture 3).
 */
import type {
  ComposerOption,
  ComposerOptionGroup,
  ModelCapability,
} from '../../drivers/sdk/index.js';
import type { AcpMode } from './acp-updates.js';

export type AntigravityApprovalModeId = 'ask' | 'auto-edit' | 'auto' | 'bypass';

export function parseAntigravityApprovalModeId(
  raw: string | undefined,
): AntigravityApprovalModeId | null {
  if (raw === 'ask' || raw === 'auto-edit' || raw === 'auto' || raw === 'bypass') return raw;
  return null;
}

export const ANTIGRAVITY_APPROVAL_MODE_ORDER: readonly AntigravityApprovalModeId[] = [
  'ask',
  'auto-edit',
  'auto',
  'bypass',
];

const NATIVE_TO_MODE: Readonly<Record<string, AntigravityApprovalModeId | 'plan'>> = {
  default: 'ask',
  'accept-edits': 'auto-edit',
  auto: 'auto',
  plan: 'plan',
};

const MODE_TO_NATIVE: Readonly<Record<Exclude<AntigravityApprovalModeId, 'bypass'>, string>> = {
  ask: 'default',
  'auto-edit': 'accept-edits',
  auto: 'auto',
};

const BASE_ANTIGRAVITY_MODES: readonly ComposerOption[] = [
  {
    id: 'ask',
    label: 'Ask',
    description: 'Ask before running tools or editing files',
    tone: 'safe',
    applies: 'now',
    isHarnessDefault: true,
    available: true,
    disabledReason: null,
  },
  {
    id: 'auto-edit',
    label: 'Auto-edit',
    description: 'Approve file edits automatically; ask before running commands',
    tone: 'caution',
    applies: 'now',
    isHarnessDefault: false,
    available: true,
    disabledReason: null,
  },
  {
    id: 'auto',
    label: 'Auto',
    description: 'Approve safe actions automatically',
    tone: 'caution',
    applies: 'now',
    isHarnessDefault: false,
    available: true,
    disabledReason: null,
  },
  {
    id: 'bypass',
    label: 'Bypass',
    description: 'Relaunch Antigravity with --dangerously-skip-permissions',
    tone: 'danger',
    applies: 'relaunch',
    isHarnessDefault: false,
    available: true,
    disabledReason: null,
  },
];

export function buildAntigravityApprovalModes(
  liveModes?: readonly AcpMode[],
): readonly ComposerOption[] {
  if (!liveModes || liveModes.length === 0) return BASE_ANTIGRAVITY_MODES;
  const byId = new Map(liveModes.map((m) => [m.id, m]));
  return BASE_ANTIGRAVITY_MODES.map((mode) => {
    if (mode.id === 'bypass') return mode;
    const nativeId = MODE_TO_NATIVE[mode.id as Exclude<AntigravityApprovalModeId, 'bypass'>];
    const offered = byId.get(nativeId);
    if (!offered) {
      return {
        ...mode,
        available: false,
        disabledReason: `Antigravity did not offer mode '${nativeId}' in this session.`,
      };
    }
    return {
      ...mode,
      ...(offered.description ? { description: offered.description } : {}),
      available: true,
      disabledReason: null,
    };
  });
}

export function buildAntigravityApprovalModeGroup(
  options: readonly ComposerOption[],
): ComposerOptionGroup {
  return {
    key: 'approvalMode',
    widget: 'picker',
    label: 'Approval Mode',
    applies: 'now',
    rememberLastUsed: true,
    options,
  };
}

export function antigravityNativeMode(
  modeId: Exclude<AntigravityApprovalModeId, 'bypass'>,
): string {
  return MODE_TO_NATIVE[modeId];
}

/**
 * Resolves effective approval mode from ACP mode ID + internal `bypassLaunched` flag.
 * Per Capture 3, `agy acp --dangerously-skip-permissions` still reports `currentValue: 'default'`,
 * so `bypassLaunched === true` takes precedence unless in Plan mode.
 */
export function antigravityModeFromNative(
  nativeId: string | null | undefined,
  bypassLaunched: boolean,
): AntigravityApprovalModeId | 'plan' | null {
  if (nativeId === 'plan') return 'plan';
  if (bypassLaunched) return 'bypass';
  if (!nativeId) return null;
  return Object.hasOwn(NATIVE_TO_MODE, nativeId) ? (NATIVE_TO_MODE[nativeId] ?? null) : null;
}

export function antigravityBuildModes(
  heldMode: AntigravityApprovalModeId | null,
  modes: readonly ComposerOption[],
): readonly AntigravityApprovalModeId[] {
  const primary = heldMode ?? 'ask';
  const result: AntigravityApprovalModeId[] = [primary];
  const autoEdit = modes.find((m) => m.id === 'auto-edit');
  if (autoEdit?.available && primary !== 'auto-edit') {
    result.push('auto-edit');
  }
  return result;
}

const EFFORT_SUFFIX = /-(low|medium|high|xhigh)$/;

/**
 * Parses zero-token `AGY_CLI_DISABLE_AUTO_UPDATE=true agy models` TSV output (`<id>\t<label>`),
 * grouping base models with `-low|-medium|-high|-xhigh` effort suffixes.
 */
export function parseAgyModelsTsv(stdout: string): readonly ModelCapability[] {
  const grouped = new Map<string, { displayName: string; efforts: string[] }>();

  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split('\t');
    const rawId = parts[0]?.trim();
    if (!rawId || rawId.toLowerCase() === 'id' || rawId.toLowerCase() === 'model') continue;
    const rawLabel = parts[1]?.trim() || rawId;

    const suffixMatch = EFFORT_SUFFIX.exec(rawId);
    const baseId = suffixMatch ? rawId.slice(0, -suffixMatch[0].length) : rawId;
    const effort = suffixMatch?.[1] ?? null;
    const cleanLabel = rawLabel.replace(/\s*\((low|medium|high|xhigh)\)\s*$/i, '').trim() || baseId;

    const existing = grouped.get(baseId);
    if (!existing) {
      grouped.set(baseId, {
        displayName: cleanLabel,
        efforts: effort ? [effort] : [],
      });
    } else if (effort && !existing.efforts.includes(effort)) {
      existing.efforts.push(effort);
    }
  }

  return [...grouped.entries()].map(([id, info]) => ({
    id,
    displayName: info.displayName,
    supportedEfforts: info.efforts,
    defaultEffort: info.efforts.includes('medium') ? 'medium' : (info.efforts[0] ?? null),
    supportsImages: true,
  }));
}
