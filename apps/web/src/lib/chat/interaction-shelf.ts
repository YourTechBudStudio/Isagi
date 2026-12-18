/**
 * The interaction shelf's state machine, pure so the keyboard rules are tested without a DOM.
 *
 * A question's answer is the list the runtime takes for it (`answers[question.id]`): chosen option
 * ids, plus a custom answer as its own text. The tabs run `0..questions.length` in declaration
 * order, the last being Submit; a question hidden by its `visibleWhen` keeps its index but is
 * skipped. An interaction with exactly one question has no tabs at all: it answers directly.
 * Keys never reach here while the shelf is collapsed or focus is in a text field; the shelf
 * component checks that first.
 */
import type { PendingInteractionWire } from '@isagi/shared/contracts';

import { diffLines, type DiffLine } from './markdown.js';

export type QuestionInteraction = Extract<PendingInteractionWire, { kind: 'question' }>;
export type QuestionItem = QuestionInteraction['questions'][number];
export type Answers = Readonly<Record<string, readonly string[]>>;

export interface QuestionProgress {
  readonly tab: number;
  readonly answers: Answers;
}

export const initialQuestionProgress: QuestionProgress = { tab: 0, answers: {} };

/**
 * Whether one question shows (and asks for an answer): always without `visibleWhen`, else only
 * while every condition holds against an earlier question's answer. A reference that is unknown,
 * later, hidden itself or unanswered counts as unanswered: `eq` fails and `neq` holds. A
 * multi-select reference equals `value` only when exactly that one option is chosen.
 */
export function isVisible(
  question: QuestionItem,
  questions: readonly QuestionItem[],
  answers: Answers,
): boolean {
  const conditions = question.visibleWhen ?? [];
  if (conditions.length === 0) return true;
  const own = questions.indexOf(question);
  const earlier = own === -1 ? questions : questions.slice(0, own);
  return conditions.every((condition) => {
    const at = earlier.findIndex((candidate) => candidate.id === condition.questionId);
    const ref = at === -1 ? undefined : earlier[at];
    const values =
      ref !== undefined && isVisible(ref, earlier.slice(0, at + 1), answers)
        ? (answers[ref.id] ?? [])
        : [];
    const equal =
      ref !== undefined &&
      values.length > 0 &&
      (ref.multiSelect ? values.length === 1 : true) &&
      values[0] === condition.value;
    return condition.op === 'eq' ? equal : !equal;
  });
}

/** The questions showing now, in declaration order. */
export function visibleQuestions(
  questions: readonly QuestionItem[],
  answers: Answers,
): readonly QuestionItem[] {
  return questions.filter((question) => isVisible(question, questions, answers));
}

/**
 * Whether a question has an answer, for its tab's check mark and tab progression. An optional
 * free-text field counts a saved `""` as an answer; an untouched one is still unanswered (it just
 * never blocks Submit, see `canSubmitQuestions`).
 */
export function isAnswered(question: QuestionItem, values: readonly string[] | undefined): boolean {
  if (question.allowEmpty === true && question.options.length === 0) {
    return values !== undefined && values.length > 0;
  }
  return (values ?? []).some((value) => value.trim().length > 0);
}

/** Answered questions among the visible ones. */
export function answeredCount(questions: readonly QuestionItem[], answers: Answers): number {
  return visibleQuestions(questions, answers).filter((question) =>
    isAnswered(question, answers[question.id]),
  ).length;
}

/** Submit is open when every visible required question is answered; hidden ones never count. */
export function canSubmitQuestions(questions: readonly QuestionItem[], answers: Answers): boolean {
  return visibleQuestions(questions, answers).every(
    (question) => question.allowEmpty === true || isAnswered(question, answers[question.id]),
  );
}

/** The next visible unanswered tab after `from`, else the first one, else Submit. */
export function nextTab(
  questions: readonly QuestionItem[],
  answers: Answers,
  from: number,
): number {
  const open = (question: QuestionItem) =>
    isVisible(question, questions, answers) && !isAnswered(question, answers[question.id]);
  const after = questions.findIndex((question, index) => index > from && open(question));
  if (after !== -1) return after;
  const any = questions.findIndex(open);
  return any === -1 ? questions.length : any;
}

/** The visible tab one step left or right of `from` (Submit included), or `from` at either end. */
export function adjacentTab(
  questions: readonly QuestionItem[],
  answers: Answers,
  from: number,
  step: -1 | 1,
): number {
  for (let tab = from + step; tab >= 0 && tab <= questions.length; tab += step) {
    const question = questions[tab];
    if (question === undefined || isVisible(question, questions, answers)) return tab;
  }
  return from;
}

/** Keeps the active tab on a showing question: a hidden one hands over to the next visible tab. */
export function settleTab(
  questions: readonly QuestionItem[],
  progress: QuestionProgress,
): QuestionProgress {
  const question = questions[progress.tab];
  if (question === undefined || isVisible(question, questions, progress.answers)) return progress;
  const after = questions.findIndex(
    (candidate, index) => index > progress.tab && isVisible(candidate, questions, progress.answers),
  );
  return { ...progress, tab: after === -1 ? questions.length : after };
}

/** The custom (write-in) answer among a question's values: the one that is no option's id. */
export function customValue(question: QuestionItem, values: readonly string[] | undefined): string {
  const ids = new Set(question.options.map((option) => option.id));
  return (values ?? []).find((value) => !ids.has(value)) ?? '';
}

/**
 * Picks option `index`: a single-select answer replaces the choice and moves to the next unanswered
 * tab; a multi-select one toggles and stays.
 */
export function pickOption(
  questions: readonly QuestionItem[],
  progress: QuestionProgress,
  index: number,
): QuestionProgress {
  const question = questions[progress.tab];
  const option = question?.options[index];
  if (question === undefined || option === undefined) return progress;
  if (question.multiSelect) {
    const current = progress.answers[question.id] ?? [];
    const next = current.includes(option.id)
      ? current.filter((value) => value !== option.id)
      : [...current, option.id];
    return settleTab(questions, {
      ...progress,
      answers: { ...progress.answers, [question.id]: next },
    });
  }
  return advanceWith(questions, progress, question, [option.id]);
}

/**
 * Saves typed text: the free-text answer of a 0-option question, or the write-in of a question that
 * allows one. A multi-select write-in adds to the choices and stays; any other moves on. An
 * optional free-text field keeps the text exactly as typed, blank and newlines included.
 */
export function saveText(
  questions: readonly QuestionItem[],
  progress: QuestionProgress,
  text: string,
): QuestionProgress {
  const question = questions[progress.tab];
  if (question === undefined) return progress;
  if (question.allowEmpty === true && question.options.length === 0) {
    return advanceWith(questions, progress, question, [text]);
  }
  const value = text.trim();
  if (value === '') return progress;
  if (question.options.length > 0 && !question.allowCustomAnswer) return progress;
  if (question.multiSelect && question.options.length > 0) {
    const current = progress.answers[question.id] ?? [];
    const previous = customValue(question, current);
    const kept = current.filter((entry) => entry !== previous);
    return settleTab(questions, {
      ...progress,
      answers: { ...progress.answers, [question.id]: [...kept, value] },
    });
  }
  return advanceWith(questions, progress, question, [value]);
}

function advanceWith(
  questions: readonly QuestionItem[],
  progress: QuestionProgress,
  question: QuestionItem,
  values: readonly string[],
): QuestionProgress {
  const answers = { ...progress.answers, [question.id]: values };
  return { tab: nextTab(questions, answers, progress.tab), answers };
}

/** `Show` in a review row: option labels, the write-in as typed, a secret masked. */
export function reviewText(
  question: QuestionItem,
  values: readonly string[] | undefined,
  mask: string,
): string {
  if (question.isSecret) return mask;
  const labels = new Map(question.options.map((option) => [option.id, option.label]));
  return (values ?? []).map((value) => labels.get(value) ?? value).join(', ');
}

/**
 * The answers the runtime receives: visible questions only (a hidden one's answer stays in the
 * shelf, never sent). An optional free-text field sends what was saved verbatim, `[""]` included;
 * every other answer drops blank values, and a question left with none is omitted.
 */
export function submittedAnswers(questions: readonly QuestionItem[], answers: Answers): Answers {
  const out: Record<string, readonly string[]> = {};
  for (const question of visibleQuestions(questions, answers)) {
    const saved = answers[question.id];
    if (question.allowEmpty === true && question.options.length === 0) {
      if (saved !== undefined && saved.length > 0) out[question.id] = saved;
      continue;
    }
    const values = (saved ?? []).filter((value) => value.trim().length > 0);
    if (values.length > 0) out[question.id] = values;
  }
  return out;
}

export type ShelfKeyAction =
  | { readonly type: 'approve'; readonly optionId: string }
  | { readonly type: 'tab'; readonly tab: number }
  | { readonly type: 'pick'; readonly index: number }
  | { readonly type: 'pickAndSubmit'; readonly index: number }
  | { readonly type: 'focusOther' }
  | { readonly type: 'submit' }
  | { readonly type: 'openPlan' }
  | { readonly type: 'build'; readonly index: number }
  | { readonly type: 'requestChanges' };

/** Whether an action moves focus into a text field: the write-in, or the composer for feedback. */
export function movesFocusToField(action: ShelfKeyAction): boolean {
  return action.type === 'focusOther' || action.type === 'requestChanges';
}

/**
 * Whether a question interaction answers directly, without tabs or a Submit review: exactly one
 * question in total. Counted over every question, never the visible ones, so a form with
 * conditional fields keeps one layout while it is answered.
 */
export function isSingleQuestion(interaction: QuestionInteraction): boolean {
  return interaction.questions.length === 1;
}

/** What a plain key does on the open, expanded shelf; `null` lets it through. */
export function shelfKeyAction(
  interaction: PendingInteractionWire,
  progress: QuestionProgress,
  key: string,
): ShelfKeyAction | null {
  const digit = /^[1-9]$/.test(key) ? Number(key) : null;
  switch (interaction.kind) {
    case 'approval': {
      const option = interaction.options.find((candidate) => candidate.shortcutDigit === digit);
      return option === undefined ? null : { type: 'approve', optionId: option.id };
    }
    case 'plan': {
      if (key === 'o' || key === 'O') return { type: 'openPlan' };
      if (digit === null) return null;
      if (digit <= interaction.buildModes.length) return { type: 'build', index: digit - 1 };
      return digit === interaction.buildModes.length + 1 ? { type: 'requestChanges' } : null;
    }
    case 'question': {
      const { questions } = interaction;
      const { answers } = progress;
      if (isSingleQuestion(interaction)) {
        const question = questions[0];
        if (question === undefined || question.options.length === 0) return null;
        if (question.multiSelect && key === 'Enter') {
          return canSubmitQuestions(questions, answers) ? { type: 'submit' } : null;
        }
        if (digit === null) return null;
        if (digit <= question.options.length) {
          return question.multiSelect
            ? { type: 'pick', index: digit - 1 }
            : { type: 'pickAndSubmit', index: digit - 1 };
        }
        return digit === question.options.length + 1 && question.allowCustomAnswer
          ? { type: 'focusOther' }
          : null;
      }
      if (key === 'ArrowLeft' || key === 'ArrowRight') {
        const tab = adjacentTab(questions, answers, progress.tab, key === 'ArrowLeft' ? -1 : 1);
        return tab === progress.tab ? null : { type: 'tab', tab };
      }
      if (progress.tab === questions.length) {
        return key === 'Enter' && canSubmitQuestions(questions, answers)
          ? { type: 'submit' }
          : null;
      }
      const question = questions[progress.tab];
      if (question?.multiSelect === true && key === 'Enter') {
        return { type: 'tab', tab: nextTab(questions, answers, progress.tab) };
      }
      if (question === undefined || question.options.length === 0 || digit === null) return null;
      if (digit <= question.options.length) return { type: 'pick', index: digit - 1 };
      return digit === question.options.length + 1 && question.allowCustomAnswer
        ? { type: 'focusOther' }
        : null;
    }
  }
}

/**
 * Whether a request that just arrived takes the keyboard, so its digits answer it. It does when the
 * pane's focus is idle: on the pane's own chrome, in the empty composer, or nowhere at all (what
 * held it went away, such as the shelf this request replaced, or a reader that closed) while this
 * pane is the focused one. Someone typing, in the composer or any other field, keeps their caret;
 * so does focus outside the pane.
 */
export type ArrivalFocus = 'lost' | 'outside' | 'pane' | 'idleComposer' | 'editing';

export function takesKeyboardOnArrival(focus: ArrivalFocus, paneFocused: boolean): boolean {
  switch (focus) {
    case 'pane':
    case 'idleComposer':
      return true;
    case 'lost':
      return paneFocused;
    case 'outside':
    case 'editing':
      return false;
  }
}

/** One row of an approval's change preview; a `gap` stands for unchanged lines left out. */
type PreviewLine =
  | { readonly kind: 'add' | 'del' | 'ctx'; readonly text: string }
  | { readonly kind: 'gap' };

/**
 * What an approval shows under its head: a file edit as a compact diff, a file write as the start of
 * its content, else the runtime's detail text as given (a reason, or a tool's raw input).
 */
export type ApprovalPreview =
  | {
      readonly kind: 'diff';
      readonly path: string;
      readonly lines: readonly PreviewLine[];
      /** Changed lines past the preview's limit, not drawn. */
      readonly more: number;
    }
  | {
      readonly kind: 'write';
      readonly path: string;
      readonly lines: readonly string[];
      /** Lines of the file past the preview's limit, not drawn. */
      readonly more: number;
    }
  | { readonly kind: 'text'; readonly text: string };

/** Unchanged lines kept either side of a change; a longer unchanged run folds to one gap row. */
const previewContext = 2;
/** The most rows a diff preview draws; the changed lines past it are counted instead. */
const previewMaxLines = 60;
/** The most lines of a written file a preview draws. */
const writeMaxLines = 24;

export function approvalPreview(toolName: string, detail: string | null): ApprovalPreview | null {
  if (detail === null) return null;
  const input = parseObject(detail);
  const path = input !== null ? stringField(input, 'file_path') : null;
  if (input !== null && path !== null) {
    if (toolName === 'Edit') {
      const before = stringField(input, 'old_string');
      const after = stringField(input, 'new_string');
      if (before !== null && after !== null) {
        return { kind: 'diff', path, ...compactDiff([{ before, after }]) };
      }
    }
    if (toolName === 'MultiEdit' && Array.isArray(input['edits'])) {
      const edits = input['edits'].flatMap((edit) => {
        const entry =
          typeof edit === 'object' && edit !== null ? (edit as Record<string, unknown>) : {};
        const before = stringField(entry, 'old_string');
        const after = stringField(entry, 'new_string');
        return before !== null && after !== null ? [{ before, after }] : [];
      });
      if (edits.length > 0) return { kind: 'diff', path, ...compactDiff(edits) };
    }
    if (toolName === 'Write') {
      const content = stringField(input, 'content');
      if (content !== null) {
        const lines = content.replace(/\n$/, '').split('\n');
        return {
          kind: 'write',
          path,
          lines: lines.slice(0, writeMaxLines),
          more: Math.max(0, lines.length - writeMaxLines),
        };
      }
    }
  }
  return { kind: 'text', text: detail };
}

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function stringField(input: Record<string, unknown>, key: string): string | null {
  const value = input[key];
  return typeof value === 'string' ? value : null;
}

/** Each edit's line diff with its unchanged runs folded, the edits apart by a gap row. */
function compactDiff(edits: readonly { readonly before: string; readonly after: string }[]): {
  readonly lines: readonly PreviewLine[];
  readonly more: number;
} {
  const rows: PreviewLine[] = [];
  edits.forEach(({ before, after }, index) => {
    if (index > 0) rows.push({ kind: 'gap' });
    rows.push(...foldContext(diffLines({ kind: 'diff', label: '', path: '', before, after })));
  });
  if (rows.length <= previewMaxLines) return { lines: rows, more: 0 };
  const more = rows
    .slice(previewMaxLines)
    .filter((row) => row.kind === 'add' || row.kind === 'del').length;
  return { lines: rows.slice(0, previewMaxLines), more };
}

/** Keeps a change's nearby context; every longer unchanged run becomes one gap row. */
function foldContext(lines: readonly DiffLine[]): PreviewLine[] {
  const changes = lines.flatMap((line, index) => (line.kind === 'ctx' ? [] : [index]));
  const near = (index: number) => changes.some((at) => Math.abs(at - index) <= previewContext);
  const rows: PreviewLine[] = [];
  lines.forEach((line, index) => {
    if (line.kind === 'add' || line.kind === 'del') rows.push({ kind: line.kind, text: line.text });
    else if (line.kind === 'ctx' && near(index)) rows.push({ kind: 'ctx', text: line.text });
    else if (rows.at(-1)?.kind !== 'gap') rows.push({ kind: 'gap' });
  });
  return rows;
}
