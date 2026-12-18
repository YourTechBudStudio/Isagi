/**
 * Pure OpenCode v2 permission and form interaction projectors, conditional `visibleWhen`
 * encoding, declaration-order `when` pruning, and scalar answer coercion (`program-design.md`
 * §3.3, D-4, F-1).
 */
import type {
  ApprovalOption,
  PendingInteraction,
  QuestionItem,
  QuestionOption,
} from '../../drivers/sdk/contract.js';
import { recommendedOptionLabel } from '../../drivers/sdk/question-options.js';
import type { OpenCodeFormField, OpenCodeFormInfo, OpenCodePermissionRequest } from './client.js';

export interface OpenCodeToolMeta {
  readonly name: string;
  readonly inputJson: string;
  readonly rawInput: Readonly<Record<string, unknown>>;
  readonly startedAt: number;
}

/** Projects an OpenCode `permission.asked` / `GET /permission` request to an approval interaction. */
export function projectPermissionToInteraction(
  req: OpenCodePermissionRequest,
  toolMeta: OpenCodeToolMeta | undefined,
  requestedAt: number,
): PendingInteraction {
  const toolName = toolMeta?.name ?? req.action;
  const rawInput = toolMeta?.rawInput ?? {};
  const rawCommand =
    typeof rawInput['command'] === 'string' && rawInput['command'].length > 0
      ? rawInput['command']
      : null;
  const rawCwd =
    typeof rawInput['cwd'] === 'string' && rawInput['cwd'].length > 0 ? rawInput['cwd'] : null;

  const title = req.message ?? `${toolName}: ${req.action}`;
  const command =
    toolName === 'shell' ? rawCommand : req.resources.length > 0 ? req.resources.join(', ') : null;
  const detail =
    toolMeta && toolMeta.inputJson.length > 0
      ? toolMeta.inputJson
      : req.resources.length > 0
        ? req.resources.join('\n')
        : null;

  const options: ApprovalOption[] = [
    {
      id: 'once',
      label: 'Allow once',
      kind: 'allow_once',
      shortcutDigit: 1,
    },
  ];
  if (req.save.length > 0) {
    options.push({
      id: 'always',
      label: 'Always allow',
      kind: 'allow_always',
      shortcutDigit: 2,
    });
  }
  options.push({
    id: 'reject',
    label: 'Deny',
    kind: 'deny',
    shortcutDigit: options.length === 1 ? 2 : 3,
  });

  return {
    kind: 'approval',
    requestId: req.id,
    toolName,
    title,
    detail,
    command,
    cwd: rawCwd,
    options,
    requestedAt,
  };
}

function encodeConditionValue(value: string | number | boolean): string {
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return String(value);
  return value;
}

function mapFormOptions(field: OpenCodeFormField): readonly QuestionOption[] {
  return field.options.map((opt) => {
    const rec = recommendedOptionLabel(opt.label);
    return {
      id: opt.value,
      label: rec.label,
      description: opt.description,
      recommended: rec.recommended,
    };
  });
}

function projectFormField(field: OpenCodeFormField): QuestionItem {
  const visibleWhen =
    field.when.length > 0
      ? field.when.map((cond) => ({
          questionId: cond.key,
          op: cond.op,
          value: encodeConditionValue(cond.value),
        }))
      : undefined;

  const baseQuestion = field.description || field.title || field.key;
  const baseFields = {
    id: field.key,
    tabLabel: field.title || field.key,
    isSecret: false,
    allowEmpty: !field.required,
    placeholder: field.placeholder,
    defaultValue: field.defaultValue !== null ? String(field.defaultValue) : null,
    ...(visibleWhen !== undefined ? { visibleWhen } : {}),
  };

  if (field.type === 'boolean') {
    return {
      ...baseFields,
      question: baseQuestion,
      multiSelect: false,
      allowCustomAnswer: false,
      options: [
        { id: 'true', label: 'Yes', description: null, recommended: false },
        { id: 'false', label: 'No', description: null, recommended: false },
      ],
    };
  }

  if (field.type === 'multiselect') {
    return {
      ...baseFields,
      question: baseQuestion,
      multiSelect: true,
      allowCustomAnswer: field.custom,
      options: mapFormOptions(field),
    };
  }

  if (field.type === 'string') {
    if (field.options.length > 0) {
      return {
        ...baseFields,
        question: baseQuestion,
        multiSelect: false,
        allowCustomAnswer: field.custom,
        options: mapFormOptions(field),
      };
    }
    return {
      ...baseFields,
      question: baseQuestion,
      multiSelect: false,
      allowCustomAnswer: false,
      multiline: false,
      options: [],
    };
  }

  if (field.options.length > 0) {
    return {
      ...baseFields,
      question: baseQuestion,
      multiSelect: false,
      allowCustomAnswer: field.custom,
      options: mapFormOptions(field),
    };
  }

  if (field.type === 'external' && field.url !== null) {
    const question = baseQuestion.includes(field.url)
      ? baseQuestion
      : `${baseQuestion} (${field.url})`;
    return {
      ...baseFields,
      question,
      defaultValue: field.defaultValue !== null ? String(field.defaultValue) : field.url,
      multiSelect: false,
      allowCustomAnswer: false,
      multiline: false,
      options: [],
    };
  }

  return {
    ...baseFields,
    question: baseQuestion,
    multiSelect: false,
    allowCustomAnswer: false,
    multiline: false,
    options: [],
  };
}

/** Projects an OpenCode `form.created` / `GET /form` payload to a `question` interaction. */
export function projectFormToInteraction(
  form: OpenCodeFormInfo,
  requestedAt: number,
): PendingInteraction {
  const questions = form.fields.filter((f) => !f.hidden).map(projectFormField);
  return {
    kind: 'question',
    requestId: form.id,
    title: form.title || 'Questions',
    ...(form.toolUseId !== null ? { toolUseId: form.toolUseId } : {}),
    questions,
    requestedAt,
  };
}

export type CoerceFormAnswersResult =
  | { readonly ok: true; readonly answer: Readonly<Record<string, unknown>> }
  | { readonly ok: false; readonly message: string };

/**
 * Evaluates `field.when` in declaration order (pruning inactive fields so OpenCode never rejects
 * with `Form field is not active`) and coerces active scalar answers for `POST .../form/{id}/reply`.
 */
export function coerceAndPruneFormAnswers(
  form: OpenCodeFormInfo,
  responseAnswers: Readonly<Record<string, readonly string[]>>,
): CoerceFormAnswersResult {
  const coerced: Record<string, unknown> = {};

  for (const field of form.fields) {
    if (field.hidden) continue;

    if (field.when.length > 0) {
      const active = field.when.every((cond) => {
        const refValue = coerced[cond.key];
        if (cond.op === 'eq') return refValue === cond.value;
        return refValue !== cond.value;
      });
      if (!active) continue;
    }

    const rawValues = responseAnswers[field.key];
    if (rawValues === undefined || rawValues.length === 0) continue;

    if (field.type === 'multiselect') {
      const nonEmpty = rawValues.filter((v) => v.length > 0);
      if (nonEmpty.length === 0) continue;
      coerced[field.key] = nonEmpty;
      continue;
    }

    const raw = rawValues[0] ?? '';
    if (raw.length === 0) continue;

    if (field.type === 'boolean') {
      if (raw !== 'true' && raw !== 'false') {
        return {
          ok: false,
          message: `Expected boolean for form field: ${field.key}`,
        };
      }
      coerced[field.key] = raw === 'true';
      continue;
    }

    if (field.type === 'number') {
      const num = Number(raw);
      if (!Number.isFinite(num)) {
        return {
          ok: false,
          message: `Expected number for form field: ${field.key}`,
        };
      }
      coerced[field.key] = num;
      continue;
    }

    if (field.type === 'integer') {
      const num = Number(raw);
      if (!Number.isInteger(num)) {
        return {
          ok: false,
          message: `Expected integer for form field: ${field.key}`,
        };
      }
      coerced[field.key] = num;
      continue;
    }

    coerced[field.key] = raw;
  }

  return { ok: true, answer: coerced };
}
