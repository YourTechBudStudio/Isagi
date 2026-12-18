/**
 * Fixed Claude approval-mode table, Plan mapping, and refusal fallback (D11).
 */
import type { PermissionMode } from '@anthropic-ai/claude-agent-sdk';

import type { ComposerOption, ComposerOptionGroup } from '../../drivers/sdk/index.js';

export type ClaudeApprovalModeId = 'ask' | 'auto-edit' | 'auto' | 'bypass';

export const CLAUDE_APPROVAL_MODE_ORDER: readonly ClaudeApprovalModeId[] = [
  'ask',
  'auto-edit',
  'auto',
  'bypass',
];

export function parseClaudeApprovalModeId(raw: string | undefined): ClaudeApprovalModeId | null {
  if (raw === 'ask' || raw === 'auto-edit' || raw === 'auto' || raw === 'bypass') return raw;
  return null;
}

const CLAUDE_MODE_TO_NATIVE: Record<ClaudeApprovalModeId, PermissionMode> = {
  ask: 'default',
  'auto-edit': 'acceptEdits',
  auto: 'auto',
  bypass: 'bypassPermissions',
};

const CLAUDE_NATIVE_TO_MODE: Readonly<Record<string, ClaudeApprovalModeId | 'plan'>> = {
  default: 'ask',
  acceptEdits: 'auto-edit',
  auto: 'auto',
  bypassPermissions: 'bypass',
  plan: 'plan',
};

const BASE_CLAUDE_MODES: readonly ComposerOption[] = [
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
    description: 'Let Claude classifier approve safe actions automatically',
    tone: 'caution',
    applies: 'now',
    isHarnessDefault: false,
    available: true,
    disabledReason: null,
  },
  {
    id: 'bypass',
    label: 'Bypass',
    description: 'Skip all permission prompts for this session',
    tone: 'danger',
    applies: 'now',
    isHarnessDefault: false,
    available: true,
    disabledReason: null,
  },
];

export function buildClaudeApprovalModes(
  disabledReasons: Readonly<Partial<Record<ClaudeApprovalModeId, string>>> = {},
): readonly ComposerOption[] {
  return BASE_CLAUDE_MODES.map((mode) => {
    const reason = disabledReasons[mode.id as ClaudeApprovalModeId];
    if (reason === undefined) return mode;
    return { ...mode, available: false, disabledReason: reason };
  });
}

export function buildClaudeApprovalModeGroup(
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

export function claudeNativePermissionMode(modeId: ClaudeApprovalModeId): PermissionMode {
  return CLAUDE_MODE_TO_NATIVE[modeId];
}

export function claudeApprovalModeFromNative(
  native: string | undefined,
): ClaudeApprovalModeId | 'plan' | null {
  if (native === undefined) return null;
  return Object.hasOwn(CLAUDE_NATIVE_TO_MODE, native)
    ? (CLAUDE_NATIVE_TO_MODE[native] ?? null)
    : null;
}

export function markClaudeModeUnavailable(
  modes: readonly ComposerOption[],
  modeId: ClaudeApprovalModeId,
  reason: string,
): readonly ComposerOption[] {
  return modes.map((mode) =>
    mode.id === modeId ? { ...mode, available: false, disabledReason: reason } : mode,
  );
}

/** Walks backward from `refused` through safest-first order to pick the next safer available mode. */
export function nextSaferClaudeMode(
  modes: readonly ComposerOption[],
  refused: ClaudeApprovalModeId,
): ClaudeApprovalModeId {
  const index = CLAUDE_APPROVAL_MODE_ORDER.indexOf(refused);
  const available = new Set(modes.filter((m) => m.available).map((m) => m.id));
  for (let i = index - 1; i >= 0; i -= 1) {
    const candidate = CLAUDE_APPROVAL_MODE_ORDER[i]!;
    if (available.has(candidate)) return candidate;
  }
  return 'ask';
}

export function claudeModeLabel(modeId: ClaudeApprovalModeId): string {
  return BASE_CLAUDE_MODES.find((m) => m.id === modeId)?.label ?? modeId;
}

/** Returns the build modes offered on Plan hand-off: held mode (defaulting to `ask`) + `auto-edit` if available and distinct. */
export function claudeBuildModes(
  heldMode: ClaudeApprovalModeId | null,
  modes: readonly ComposerOption[],
): readonly ClaudeApprovalModeId[] {
  const primary = heldMode ?? 'ask';
  const result: ClaudeApprovalModeId[] = [primary];
  const autoEdit = modes.find((m) => m.id === 'auto-edit');
  if (autoEdit?.available && primary !== 'auto-edit') {
    result.push('auto-edit');
  }
  return result;
}
