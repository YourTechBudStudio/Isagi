/**
 * Fixed Codex approval-mode presets, effective-policy matching, `configRequirements/read`
 * availability, and Plan collaboration-mode mapping (D11).
 */
import type { ComposerOption, ComposerOptionGroup } from '../../drivers/sdk/index.js';

export type CodexApprovalModeId = 'ask' | 'auto-edit' | 'auto' | 'bypass';

export function parseCodexApprovalModeId(raw: string | undefined): CodexApprovalModeId | null {
  if (raw === 'ask' || raw === 'auto-edit' || raw === 'auto' || raw === 'bypass') return raw;
  return null;
}

export type CodexApprovalPolicy = 'on-request' | 'never';
export type CodexSandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';

export type CodexSandboxPolicy =
  | { readonly type: 'readOnly'; readonly networkAccess: false }
  | {
      readonly type: 'workspaceWrite';
      readonly writableRoots: readonly string[];
      readonly networkAccess: false;
      readonly excludeTmpdirEnvVar: false;
      readonly excludeSlashTmp: false;
    }
  | { readonly type: 'dangerFullAccess' };

export interface CodexApprovalPreset {
  readonly approvalPolicy: CodexApprovalPolicy;
  /** Used on `thread/start` and `thread/resume` (`sandbox` field). */
  readonly sandboxMode: CodexSandboxMode;
  /** Used on `turn/start` (`sandboxPolicy` field). */
  readonly sandboxPolicy: CodexSandboxPolicy;
  readonly approvalsReviewer: 'user';
}

export const CODEX_APPROVAL_MODE_ORDER: readonly CodexApprovalModeId[] = ['ask', 'auto', 'bypass'];

const BASE_CODEX_MODES: readonly ComposerOption[] = [
  {
    id: 'ask',
    label: 'Ask',
    description: 'Read-only sandbox; ask before edits or commands',
    tone: 'safe',
    applies: 'next-turn',
    isHarnessDefault: false,
    available: true,
    disabledReason: null,
  },
  {
    id: 'auto',
    label: 'Auto',
    description: 'Write inside workspace; ask before external or risky commands',
    tone: 'caution',
    applies: 'next-turn',
    isHarnessDefault: true,
    available: true,
    disabledReason: null,
  },
  {
    id: 'bypass',
    label: 'Full access',
    description: 'No sandbox and no approval prompts',
    tone: 'danger',
    applies: 'next-turn',
    isHarnessDefault: false,
    available: true,
    disabledReason: null,
  },
];

export function codexPresetForMode(
  modeId: CodexApprovalModeId,
  cwd: string,
): CodexApprovalPreset | null {
  switch (modeId) {
    case 'ask':
      return {
        approvalPolicy: 'on-request',
        sandboxMode: 'read-only',
        sandboxPolicy: { type: 'readOnly', networkAccess: false },
        approvalsReviewer: 'user',
      };
    case 'auto':
      return {
        approvalPolicy: 'on-request',
        sandboxMode: 'workspace-write',
        sandboxPolicy: {
          type: 'workspaceWrite',
          writableRoots: [cwd],
          networkAccess: false,
          excludeTmpdirEnvVar: false,
          excludeSlashTmp: false,
        },
        approvalsReviewer: 'user',
      };
    case 'bypass':
      return {
        approvalPolicy: 'never',
        sandboxMode: 'danger-full-access',
        sandboxPolicy: { type: 'dangerFullAccess' },
        approvalsReviewer: 'user',
      };
    case 'auto-edit':
      return null;
  }
}

/** Matches Codex's effective `approvalPolicy` + `sandbox`/`sandboxPolicy` returned by `thread/start` to a preset. */
export function matchCodexEffectiveMode(input: {
  readonly approvalPolicy?: unknown;
  readonly sandboxPolicy?: unknown;
  readonly sandbox?: unknown;
}): CodexApprovalModeId | null {
  const approval = typeof input.approvalPolicy === 'string' ? input.approvalPolicy : null;
  const sandboxRaw = input.sandboxPolicy ?? input.sandbox;
  const sandboxType =
    typeof sandboxRaw === 'string'
      ? sandboxRaw
      : typeof sandboxRaw === 'object' && sandboxRaw !== null
        ? ((sandboxRaw as Readonly<Record<string, unknown>>)['type'] as string | undefined)
        : undefined;

  if (
    approval === 'never' &&
    (sandboxType === 'dangerFullAccess' || sandboxType === 'danger-full-access')
  ) {
    return 'bypass';
  }
  if (
    (approval === null || approval === 'on-request') &&
    (sandboxType === 'readOnly' || sandboxType === 'read-only')
  ) {
    return 'ask';
  }
  if (
    (approval === null || approval === 'on-request') &&
    (sandboxType === 'workspaceWrite' || sandboxType === 'workspace-write')
  ) {
    return 'auto';
  }
  return null;
}

export interface CodexConfigRequirements {
  readonly allowedApprovalPolicies?: readonly string[] | undefined;
  readonly allowedSandboxModes?: readonly string[] | undefined;
  readonly reason?: string | undefined;
}

export function buildCodexApprovalModes(options?: {
  readonly defaultMode?: CodexApprovalModeId | null | undefined;
  readonly requirements?: CodexConfigRequirements | undefined;
}): readonly ComposerOption[] {
  const defaultMode = options?.defaultMode ?? 'auto';
  const allowedPolicies = options?.requirements?.allowedApprovalPolicies;
  const allowedSandboxes = options?.requirements?.allowedSandboxModes;
  const adminReason =
    options?.requirements?.reason ?? 'Disallowed by organization config requirements.';

  return BASE_CODEX_MODES.map((mode) => {
    let available = true;
    let disabledReason: string | null = null;
    if (allowedPolicies && allowedPolicies.length > 0) {
      const neededPolicy = mode.id === 'bypass' ? 'never' : 'on-request';
      if (!allowedPolicies.includes(neededPolicy)) {
        available = false;
        disabledReason = adminReason;
      }
    }
    if (available && allowedSandboxes && allowedSandboxes.length > 0) {
      const neededSandboxes =
        mode.id === 'ask'
          ? ['readOnly', 'read-only']
          : mode.id === 'auto'
            ? ['workspaceWrite', 'workspace-write']
            : ['dangerFullAccess', 'danger-full-access'];
      if (!neededSandboxes.some((s) => allowedSandboxes.includes(s))) {
        available = false;
        disabledReason = adminReason;
      }
    }
    return {
      ...mode,
      isHarnessDefault: mode.id === defaultMode,
      available,
      disabledReason,
    };
  });
}

export function buildCodexApprovalModeGroup(
  options: readonly ComposerOption[],
): ComposerOptionGroup {
  return {
    key: 'approvalMode',
    widget: 'picker',
    label: 'Approval Mode',
    applies: 'next-turn',
    rememberLastUsed: true,
    options,
  };
}

export function codexBuildModes(
  heldMode: CodexApprovalModeId | null,
  modes: readonly ComposerOption[],
): readonly CodexApprovalModeId[] {
  const defaultMode =
    parseCodexApprovalModeId(modes.find((m) => m.isHarnessDefault && m.available)?.id) ?? 'auto';
  const primary = heldMode && heldMode !== 'auto-edit' ? heldMode : defaultMode;
  return [primary];
}
