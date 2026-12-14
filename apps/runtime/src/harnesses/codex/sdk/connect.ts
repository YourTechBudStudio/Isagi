/**
 * Pure request, prompt, model, and interaction encoders for Codex app-server.
 */
import { type Modifier, modifierName } from '@yourtechbudstudio/fluidcast-tool-agent/schema';

import type { ApprovalModeId } from '@isagi/shared/contracts';

import {
  type ApprovalOption,
  type LiveSdkSourceCommand,
  type ModelCapability,
  type PendingInteraction,
  type QuestionItem,
  type QuestionOption,
  recommendedOptionLabel,
} from '../../drivers/sdk/index.js';
import { codexPresetForMode } from './approval-modes.js';
import type { Item } from './protocol.js';
import { toolNameOf, unwrappedShellCommand } from './transcript.js';

export interface WorkerConnection {
  readonly cwd: string;
  /** The thread to continue; `undefined`: a new thread, whose ID Codex chooses. */
  readonly resume: string | undefined;
}

/**
 * Composes prompt text with zero or more Codex `$skill` modifiers (used as text fallback when a
 * skill path is unknown or for display).
 */
export const composeCodexMessage = (prompt: string, modifiers: ReadonlyArray<Modifier>): string => {
  if (modifiers.length === 0) return prompt;
  const prefixes = modifiers.map((modifier) => {
    if (!modifierName.test(modifier.name)) throw new Error('Invalid Codex modifier name');
    return `$${modifier.name}`;
  });
  const prefix = prefixes.join(' ');
  if (prompt.length === 0) return prefix;
  const separator = prefixes.length > 1 ? '\n' : /^(\s|$)/.test(prompt) ? '' : ' ';
  return `${prefix}${separator}${prompt}`;
};

/**
 * Builds `thread/start` or `thread/resume` params.
 * Always passes `approvalsReviewer: 'user'`; omits `approvalPolicy`/`sandbox` when
 * `approvalMode` is `null`/`undefined` so Codex inherits its own default config.
 * Note: Codex `thread/start` and `thread/resume` take `sandbox` (`SandboxMode`), whereas
 * `turn/start` takes `sandboxPolicy`.
 */
export const threadRequest = (
  worker: WorkerConnection,
  options?: {
    readonly model?: string | null | undefined;
    readonly approvalMode?: ApprovalModeId | null | undefined;
  },
): readonly [method: string, params: Readonly<Record<string, unknown>>] => {
  const preset = options?.approvalMode
    ? codexPresetForMode(options.approvalMode, worker.cwd)
    : null;
  const policyFields = preset
    ? {
        approvalPolicy: preset.approvalPolicy,
        sandbox: preset.sandboxMode,
        approvalsReviewer: preset.approvalsReviewer,
      }
    : { approvalsReviewer: 'user' as const };
  const modelFields = options?.model ? { model: options.model } : {};
  return worker.resume === undefined
    ? ['thread/start', { cwd: worker.cwd, ...modelFields, ...policyFields }]
    : [
        'thread/resume',
        { threadId: worker.resume, cwd: worker.cwd, ...modelFields, ...policyFields },
      ];
};

export interface CodexTurnStartOptions {
  readonly threadId: string;
  readonly cwd: string;
  readonly command: LiveSdkSourceCommand;
  readonly model: string;
  readonly effort: string | null;
  readonly approvalMode: ApprovalModeId | null;
  readonly plan: boolean;
  readonly skillPaths?: ReadonlyMap<string, string> | undefined;
}

/**
 * Encodes a `LiveSdkSourceCommand` into `turn/start` input parts:
 * `{ type: 'skill', name, path }` for known skills (or `$name` text fallback),
 * `{ type: 'localImage', path }` for image attachments, and `{ type: 'text', text, text_elements: [] }`.
 */
export function buildCodexUserInput(
  command: LiveSdkSourceCommand,
  skillPaths?: ReadonlyMap<string, string>,
): Array<Readonly<Record<string, unknown>>> {
  const parts: Array<Readonly<Record<string, unknown>>> = [];
  const fallbackModifiers: Modifier[] = [];
  for (const mod of command.modifiers) {
    if (!modifierName.test(mod.name)) throw new Error('Invalid Codex modifier name');
    const path = skillPaths?.get(mod.name);
    if (path) {
      parts.push({ type: 'skill', name: mod.name, path });
    } else {
      fallbackModifiers.push(mod);
    }
  }
  for (const att of command.attachments) {
    parts.push({ type: 'localImage', path: att.diskPath });
  }
  const text = composeCodexMessage(command.prompt, fallbackModifiers);
  parts.push({ type: 'text', text, text_elements: [] });
  return parts;
}

/**
 * Builds `turn/start` params enforcing the non-null `CollaborationMode.settings.model` invariant
 * and applying Codex's `approvalPolicy`/`sandboxPolicy` preset only when explicitly chosen.
 */
export const turnStartParams = (opts: CodexTurnStartOptions): Readonly<Record<string, unknown>> => {
  const preset = opts.approvalMode ? codexPresetForMode(opts.approvalMode, opts.cwd) : null;
  return {
    threadId: opts.threadId,
    input: buildCodexUserInput(opts.command, opts.skillPaths),
    clientUserMessageId: opts.command.id,
    model: opts.model,
    ...(opts.effort ? { effort: opts.effort } : {}),
    ...(preset
      ? {
          approvalPolicy: preset.approvalPolicy,
          sandboxPolicy: preset.sandboxPolicy,
        }
      : {}),
    collaborationMode: {
      mode: opts.plan ? 'plan' : 'default',
      settings: {
        model: opts.model,
        reasoning_effort: opts.effort ?? 'medium',
        developer_instructions: null,
      },
    },
    summary: 'concise',
  };
};

type UnknownRecord = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Maps Codex `model/list` response into `ModelCapability[]` plus the default model ID. */
export function parseCodexModelList(raw: unknown): {
  readonly models: readonly ModelCapability[];
  readonly defaultModelId: string | null;
} {
  const root = isRecord(raw) ? raw : {};
  const list = Array.isArray(root['data'])
    ? root['data']
    : Array.isArray(root['models'])
      ? root['models']
      : [];
  const models: ModelCapability[] = [];
  let defaultModelId: string | null = null;
  for (const entry of list) {
    if (!isRecord(entry)) continue;
    const id =
      (typeof entry['model'] === 'string' && entry['model']) ||
      (typeof entry['id'] === 'string' && entry['id']) ||
      null;
    if (!id) continue;
    if (entry['isDefault'] === true && defaultModelId === null) {
      defaultModelId = id;
    }
    const displayName =
      typeof entry['displayName'] === 'string' && entry['displayName'].length > 0
        ? entry['displayName']
        : id;
    const description =
      typeof entry['description'] === 'string' && entry['description'].length > 0
        ? entry['description']
        : undefined;
    const rawEfforts = Array.isArray(entry['supportedReasoningEfforts'])
      ? entry['supportedReasoningEfforts']
      : Array.isArray(entry['reasoningEfforts'])
        ? entry['reasoningEfforts']
        : [];
    const supportedEfforts = rawEfforts
      .map((item) => {
        if (typeof item === 'string') return item;
        if (isRecord(item) && typeof item['reasoningEffort'] === 'string') {
          return item['reasoningEffort'];
        }
        return null;
      })
      .filter((e): e is string => e !== null);
    const defaultEffort =
      typeof entry['defaultReasoningEffort'] === 'string'
        ? entry['defaultReasoningEffort']
        : (supportedEfforts[0] ?? null);
    const inputModalities = Array.isArray(entry['inputModalities'])
      ? entry['inputModalities']
      : null;
    const supportsImages = inputModalities ? inputModalities.includes('image') : true;

    models.push({
      id,
      displayName,
      ...(description !== undefined ? { description } : {}),
      supportedEfforts,
      defaultEffort,
      supportsImages,
    });
  }
  return { models, defaultModelId: defaultModelId ?? models[0]?.id ?? null };
}

/** Maps a Codex blocking approval server request to `PendingInteraction('approval')`. */
export function mapCodexApprovalRequest(
  requestId: string,
  method: string,
  params: unknown,
  nowMs = Date.now(),
): Extract<PendingInteraction, { readonly kind: 'approval' }> {
  const rec = isRecord(params) ? params : {};
  const isCommand = method === 'item/commandExecution/requestApproval';
  const isFileChange = method === 'item/fileChange/requestApproval';
  const toolName = isCommand
    ? toolNameOf({ type: 'commandExecution' })
    : isFileChange
      ? toolNameOf({ type: 'fileChange' })
      : 'permissions';
  const rawCommand =
    typeof rec['command'] === 'string'
      ? rec['command']
      : Array.isArray(rec['command'])
        ? rec['command'].map(String).join(' ')
        : null;
  const command = rawCommand === null ? null : unwrappedShellCommand(rawCommand);
  const cwd = typeof rec['cwd'] === 'string' ? rec['cwd'] : null;
  const reason = typeof rec['reason'] === 'string' ? rec['reason'] : null;
  const permissionsSummary =
    toolName === 'permissions' && isRecord(rec['permissions'])
      ? JSON.stringify(rec['permissions'], null, 2)
      : null;
  const detail =
    [reason, permissionsSummary].filter((s): s is string => s !== null).join('\n') || null;
  const options: ApprovalOption[] = [
    { id: 'accept', label: 'Allow once', kind: 'allow_once', shortcutDigit: 1 },
    { id: 'acceptForSession', label: 'Always allow', kind: 'allow_always', shortcutDigit: 2 },
    { id: 'decline', label: 'Deny', kind: 'deny', shortcutDigit: 3 },
  ];
  return {
    kind: 'approval',
    requestId,
    toolName,
    title: isCommand
      ? 'Codex wants to run a command'
      : isFileChange
        ? 'Codex wants to edit files'
        : 'Codex requests additional permissions',
    command,
    cwd,
    detail,
    options,
    requestedAt: nowMs,
  };
}

/** Maps a Codex blocking `item/tool/requestUserInput` server request to `PendingInteraction('question')`. */
export function mapCodexBlockingQuestion(
  requestId: string,
  params: unknown,
  nowMs = Date.now(),
): Extract<PendingInteraction, { readonly kind: 'question' }> {
  const rec = isRecord(params) ? params : {};
  const toolUseId = typeof rec['itemId'] === 'string' ? rec['itemId'] : null;
  const rawQuestions = Array.isArray(rec['questions']) ? rec['questions'] : [];
  const questions: QuestionItem[] = rawQuestions.map((raw, idx) => {
    const q = isRecord(raw) ? raw : {};
    const id = typeof q['id'] === 'string' ? q['id'] : `q${idx + 1}`;
    const header =
      typeof q['header'] === 'string' && q['header'].length > 0 ? q['header'] : `Q${idx + 1}`;
    const question = typeof q['question'] === 'string' ? q['question'] : `Question ${idx + 1}`;
    const rawOptions = Array.isArray(q['options']) ? q['options'] : [];
    const options: QuestionOption[] = rawOptions.map((opt, oIdx) => {
      const o = isRecord(opt) ? opt : {};
      const label = typeof o['label'] === 'string' ? o['label'] : `Option ${oIdx + 1}`;
      const description = typeof o['description'] === 'string' ? o['description'] : null;
      return { id: label, ...recommendedOptionLabel(label), description };
    });
    return {
      id,
      tabLabel: header,
      question,
      multiSelect: false,
      allowCustomAnswer: q['isOther'] === true || options.length === 0,
      isSecret: q['isSecret'] === true,
      options,
    };
  });
  return {
    kind: 'question',
    requestId,
    toolUseId,
    title: questions[0]?.tabLabel ?? 'Codex has a question',
    questions,
    requestedAt: nowMs,
  };
}

/**
 * Maps a Codex `0.177.3` `agentMessage` with `delivery === 'async'` and non-empty `questions[]`
 * into a first-class `PendingInteraction('question')` with `requestId: 'async:' + item.id`.
 */
export function mapCodexAsyncQuestion(
  item: Item,
  nowMs = Date.now(),
): Extract<PendingInteraction, { readonly kind: 'question' }> | null {
  if (item.type !== 'agentMessage' || item.delivery !== 'async') return null;
  if (!item.questions || item.questions.length === 0) return null;
  const questions: QuestionItem[] = item.questions.map((q, idx) => {
    const options: QuestionOption[] = (q.options ?? []).map((label) => ({
      id: label,
      ...recommendedOptionLabel(label),
      description: null,
    }));
    return {
      id: `q${idx + 1}`,
      tabLabel: `Q${idx + 1}`,
      question: q.title,
      multiSelect: false,
      allowCustomAnswer: true,
      isSecret: false,
      options,
    };
  });
  return {
    kind: 'question',
    requestId: `async:${item.id}`,
    toolUseId: item.id,
    title: questions[0]?.question ?? 'Codex has a question',
    questions,
    requestedAt: nowMs,
  };
}
