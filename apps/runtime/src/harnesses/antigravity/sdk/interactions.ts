/**
 * Pure Antigravity ACP message composition, config-option capability extraction,
 * permission-request mapping, and elicitation (question) form mapping.
 */
import { type Modifier, modifierName } from '@yourtechbudstudio/fluidcast-tool-agent/schema';

import {
  type ApprovalOption,
  type ModelCapability,
  type PendingInteraction,
  type QuestionItem,
  type QuestionOption,
  recommendedOptionLabel,
} from '../../drivers/sdk/index.js';
import { decodeModes } from './acp-updates.js';

type UnknownRecord = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Composes prompt text with zero or more Antigravity `/skill` modifiers. */
export const composeAntigravityMessage = (
  prompt: string,
  modifiers: ReadonlyArray<Modifier>,
): string => {
  if (modifiers.length === 0) return prompt;
  const prefixes = modifiers.map((modifier) => {
    if (!modifierName.test(modifier.name)) throw new Error('Invalid Antigravity modifier name');
    return `/${modifier.name}`;
  });
  const prefix = prefixes.join(' ');
  if (prompt.length === 0) return prefix;
  const separator = prefixes.length > 1 ? '\n' : /^(\s|$)/.test(prompt) ? '' : ' ';
  return `${prefix}${separator}${prompt}`;
};

export function extractPlanTitle(markdown: string): string {
  for (const line of markdown.split('\n')) {
    const match = /^#{1,3}\s+(.+)$/.exec(line.trim());
    if (match?.[1]) return match[1].trim();
  }
  return 'Implementation Plan';
}

/** Extracts `models`, current `model`/`effort`/`mode`, and mode list from ACP `configOptions`. */
export function extractAgyConfigCapabilities(configOptions: readonly unknown[]): {
  readonly models: readonly ModelCapability[];
  readonly currentModel: string | null;
  readonly currentEffort: string | null;
  readonly currentModeId: string | null;
  readonly modes: ReturnType<typeof decodeModes>;
} {
  let modelOpt: UnknownRecord | null = null;
  let thoughtOpt: UnknownRecord | null = null;
  for (const item of configOptions) {
    const rec = isRecord(item) ? item : null;
    if (!rec) continue;
    if (rec['id'] === 'model' || rec['category'] === 'model') modelOpt = rec;
    if (rec['id'] === 'thought_level' || rec['category'] === 'thought_level') thoughtOpt = rec;
  }

  const efforts: string[] = [];
  let currentEffort: string | null = null;
  if (thoughtOpt) {
    currentEffort =
      typeof thoughtOpt['currentValue'] === 'string' ? thoughtOpt['currentValue'] : null;
    if (Array.isArray(thoughtOpt['options'])) {
      for (const opt of thoughtOpt['options']) {
        if (isRecord(opt) && typeof opt['value'] === 'string') efforts.push(opt['value']);
      }
    }
  }

  const models: ModelCapability[] = [];
  let currentModel: string | null = null;
  if (modelOpt) {
    currentModel = typeof modelOpt['currentValue'] === 'string' ? modelOpt['currentValue'] : null;
    if (Array.isArray(modelOpt['options'])) {
      for (const opt of modelOpt['options']) {
        if (!isRecord(opt) || typeof opt['value'] !== 'string') continue;
        models.push({
          id: opt['value'],
          displayName: typeof opt['name'] === 'string' && opt['name'] ? opt['name'] : opt['value'],
          ...(typeof opt['description'] === 'string' && opt['description']
            ? { description: opt['description'] }
            : {}),
          supportedEfforts: efforts,
          defaultEffort: currentEffort ?? efforts[0] ?? null,
          supportsImages: true,
        });
      }
    }
  }

  const modes = decodeModes({ configOptions });
  return {
    models,
    currentModel,
    currentEffort,
    currentModeId: modes.currentModeId,
    modes,
  };
}

/**
 * Maps ACP `session/request_permission` into `PendingInteraction('approval')`.
 *
 * Matches strictly on ACP option `kind` (`allow_once` / `reject_once`) so an `allow_always`
 * option can never overwrite `allow_once` and persist a grant (ADR 0007).
 */
export function mapAgyPermissionRequest(
  requestId: string,
  params: unknown,
  nowMs = Date.now(),
  resolveAgentName?: (conversationId: string) => string | undefined,
): Extract<PendingInteraction, { readonly kind: 'approval' }> {
  const rec = isRecord(params) ? params : {};
  const toolCall = isRecord(rec['toolCall']) ? rec['toolCall'] : {};
  const toolCallId =
    typeof toolCall['toolCallId'] === 'string'
      ? toolCall['toolCallId']
      : typeof rec['toolCallId'] === 'string'
        ? rec['toolCallId']
        : null;
  const colonIdx = toolCallId !== null ? toolCallId.indexOf(':') : -1;
  const agentName =
    colonIdx > 0 && resolveAgentName !== undefined
      ? resolveAgentName(toolCallId!.slice(0, colonIdx))
      : undefined;
  const toolName =
    (typeof toolCall['name'] === 'string' && toolCall['name']) ||
    (typeof toolCall['title'] === 'string' && toolCall['title']) ||
    (typeof rec['toolName'] === 'string' && rec['toolName']) ||
    'Tool';
  const rawOptions = Array.isArray(rec['options']) ? rec['options'] : [];
  const options: ApprovalOption[] = [];
  let allowId: string | null = null;
  let denyId: string | null = null;
  const offered: Array<{ readonly id: string; readonly label: string; readonly kind: string }> = [];
  for (const item of rawOptions) {
    if (!isRecord(item)) continue;
    const id =
      typeof item['optionId'] === 'string'
        ? item['optionId']
        : typeof item['id'] === 'string'
          ? item['id']
          : null;
    const kind = typeof item['kind'] === 'string' ? item['kind'] : '';
    const label = typeof item['name'] === 'string' && item['name'] ? item['name'] : (id ?? '');
    if (!id) continue;
    offered.push({ id, label, kind });
    if (kind === 'allow_once' && allowId === null) allowId = id;
    if (kind === 'reject_once' && denyId === null) denyId = id;
  }
  if (allowId !== null && denyId !== null) {
    options.push(
      { id: allowId, label: 'Allow once', kind: 'allow_once', shortcutDigit: 1 },
      { id: denyId, label: 'Deny', kind: 'deny', shortcutDigit: 2 },
    );
  } else if (offered.length > 0) {
    // Fall back to the real offered option IDs without mislabeling allow_always as allow_once,
    // and ensure a deny option is never dropped when capping to 3 shortcut digits.
    const denyOpt = offered.find((o) => o.kind.includes('reject') || o.kind.includes('deny'));
    const selected = offered.slice(0, 3);
    if (denyOpt && !selected.includes(denyOpt)) {
      selected[selected.length - 1] = denyOpt;
    }
    selected.forEach((opt, idx) => {
      const kind: ApprovalOption['kind'] =
        opt.kind.includes('reject') || opt.kind.includes('deny')
          ? 'deny'
          : opt.kind === 'allow_always'
            ? 'allow_always'
            : 'allow_once';
      options.push({
        id: opt.id,
        label: opt.label,
        kind,
        shortcutDigit: (idx + 1) as 1 | 2 | 3,
      });
    });
  }
  const rawInput = isRecord(toolCall['rawInput']) ? toolCall['rawInput'] : {};
  const command =
    typeof rawInput['CommandLine'] === 'string'
      ? rawInput['CommandLine']
      : typeof rawInput['command'] === 'string'
        ? rawInput['command']
        : null;
  const cwd = typeof rawInput['Cwd'] === 'string' ? rawInput['Cwd'] : null;
  const title =
    typeof toolCall['title'] === 'string' && toolCall['title'].length > 0
      ? toolCall['title']
      : `Antigravity wants to use ${toolName}`;

  return {
    kind: 'approval',
    requestId,
    toolName,
    title,
    command,
    cwd,
    detail: command
      ? null
      : Object.keys(rawInput).length > 0
        ? JSON.stringify(rawInput, null, 2)
        : null,
    options,
    requestedAt: nowMs,
    ...(agentName !== undefined ? { agentName } : {}),
  };
}

/**
 * Maps ACP `elicitation/create` (`mode === 'form'`) into `PendingInteraction('question')`,
 * pairing `qN` with optional sibling `qN_other` (`allowCustomAnswer: true`), handling `oneOf`,
 * `type: 'array' + items.anyOf` (`multiSelect: true`), plain `type: 'string'` (0-option free-text),
 * and generic `isSecret` / `format: 'password'`.
 */
export function mapAgyElicitationRequest(
  requestId: string,
  params: unknown,
  nowMs = Date.now(),
): {
  readonly interaction: Extract<PendingInteraction, { readonly kind: 'question' }>;
  readonly otherFieldByQuestionId: ReadonlyMap<string, string>;
} | null {
  const rec = isRecord(params) ? params : {};
  if (rec['mode'] !== undefined && rec['mode'] !== 'form') return null;
  const schema = isRecord(rec['requestedSchema']) ? rec['requestedSchema'] : {};
  const properties = isRecord(schema['properties']) ? schema['properties'] : {};
  const propKeys = Object.keys(properties);
  const otherKeys = new Set(propKeys.filter((k) => k.endsWith('_other')));
  const otherFieldByQuestionId = new Map<string, string>();
  const questions: QuestionItem[] = [];

  for (let i = 0; i < propKeys.length; i += 1) {
    const key = propKeys[i]!;
    if (otherKeys.has(key)) continue;
    const prop = isRecord(properties[key]) ? properties[key] : {};
    const otherKey = `${key}_other`;
    const hasOther = otherKeys.has(otherKey);
    if (hasOther) otherFieldByQuestionId.set(key, otherKey);

    let multiSelect = false;
    const options: QuestionOption[] = [];

    if (Array.isArray(prop['oneOf'])) {
      for (const entry of prop['oneOf']) {
        if (!isRecord(entry)) continue;
        const val = typeof entry['const'] === 'string' ? entry['const'] : null;
        if (val === null) continue;
        const label = typeof entry['title'] === 'string' && entry['title'] ? entry['title'] : val;
        const description = typeof entry['description'] === 'string' ? entry['description'] : null;
        options.push({ id: val, ...recommendedOptionLabel(label), description });
      }
    } else if (
      prop['type'] === 'array' &&
      isRecord(prop['items']) &&
      Array.isArray(prop['items']['anyOf'])
    ) {
      multiSelect = true;
      for (const entry of prop['items']['anyOf']) {
        if (!isRecord(entry)) continue;
        const val = typeof entry['const'] === 'string' ? entry['const'] : null;
        if (val === null) continue;
        const label = typeof entry['title'] === 'string' && entry['title'] ? entry['title'] : val;
        const description = typeof entry['description'] === 'string' ? entry['description'] : null;
        options.push({ id: val, ...recommendedOptionLabel(label), description });
      }
    }

    const questionText =
      (typeof prop['title'] === 'string' && prop['title']) ||
      (typeof prop['description'] === 'string' && prop['description']) ||
      key;
    const isSecret =
      prop['isSecret'] === true || prop['writeOnly'] === true || prop['format'] === 'password';

    questions.push({
      id: key,
      tabLabel: `Q${questions.length + 1}`,
      question: questionText,
      multiSelect,
      allowCustomAnswer: hasOther || options.length === 0,
      isSecret,
      options,
    });
  }

  const toolUseId = typeof rec['toolCallId'] === 'string' ? rec['toolCallId'] : null;
  const title =
    typeof rec['message'] === 'string' && rec['message'].length > 0
      ? rec['message']
      : (questions[0]?.question ?? 'Antigravity has a question');

  return {
    interaction: {
      kind: 'question',
      requestId,
      toolUseId,
      title,
      questions,
      requestedAt: nowMs,
    },
    otherFieldByQuestionId,
  };
}

/** Builds the ACP `elicitation/create` `content` map for `{ action: 'accept', content }`. */
export function buildAgyElicitationAcceptContent(
  interaction: Extract<PendingInteraction, { readonly kind: 'question' }>,
  otherFieldByQuestionId: ReadonlyMap<string, string>,
  answers: Readonly<Record<string, readonly string[]>>,
): Record<string, unknown> {
  const content: Record<string, unknown> = {};
  for (const q of interaction.questions) {
    const raw = answers[q.id] ?? answers[q.question] ?? [];
    const optionIds = new Set(q.options.map((o) => o.id));
    const otherKey = otherFieldByQuestionId.get(q.id);

    if (q.options.length === 0) {
      content[q.id] = raw.join(', ');
      continue;
    }

    const selected = raw.filter((v) => optionIds.has(v));
    const custom = raw.filter((v) => !optionIds.has(v));

    if (q.multiSelect) {
      content[q.id] = selected;
    } else if (selected[0] !== undefined) {
      content[q.id] = selected[0];
    }
    if (custom.length > 0 && otherKey) {
      content[otherKey] = custom.join(', ');
    } else if (custom.length > 0 && selected.length === 0) {
      content[q.id] = custom.join(', ');
    }
  }
  return content;
}
