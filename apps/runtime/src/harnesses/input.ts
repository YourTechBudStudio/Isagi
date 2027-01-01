import { Data, Result } from 'effect';

/** One step of writing input into a terminal: bytes to write, or a pause before the next write. */
export type InputStep = { readonly write: string } | { readonly pauseMs: number };

/** A skill or command the prompt invokes, named without the harness's sigil. */
export interface PromptModifier {
  readonly kind: 'skill' | 'command';
  readonly name: string;
}

/**
 * A prompt as the harness receives it: its modifiers apart from its text, so the harness decides how
 * both reach its composer (ADR 0007). `text` is verbatim, and absent when only modifiers are sent.
 */
export interface HarnessPrompt {
  readonly modifiers: readonly PromptModifier[];
  readonly text: string | undefined;
}

/** How a prompt or interrupt reaches a harness (ADR 0007 input encoding). */
export interface HarnessInput {
  /** The byte the composer sends for a newline that does not submit. */
  readonly newline: string;
  /** The composer encoding: the terminal writes and pauses that deliver and submit the prompt. */
  readonly prepareInput: (prompt: HarnessPrompt) => readonly InputStep[];
  /** The prompt as one string, where only a string fits: a headless argument, the operation log. */
  readonly promptText: (prompt: HarnessPrompt) => string;
  /** Terminal byte/pause sequence that cancels an active turn or dismisses a block without exiting the harness. */
  readonly interrupt: readonly InputStep[];
}

export const rawNewline = '\n';

/** The pause after each modifier's paste, so the composer takes it apart from the next paste. */
export const modifierGapMs = 100;
/**
 * The pause between the last paste and Enter. The phone's message box types into the terminal itself and
 * keeps its own copy of this and of `paste`: change both in
 * `apps/web/src/lib/workspace/terminal-presentation/terminal-keys.ts` too.
 */
export const submitGapMs = 250;

export const singleEscInterrupt: readonly InputStep[] = [{ write: '\x1b' }];
export const doubleEscInterrupt = (gapMs: number): readonly InputStep[] => [
  { write: '\x1b' },
  { pauseMs: gapMs },
  { write: '\x1b' },
];

export type PromptInputErrorReason = 'invalid_prompt' | 'invalid_modifier' | 'empty_input';

export class PromptInputError extends Data.TaggedError('PromptInputError')<{
  readonly reason: PromptInputErrorReason;
  readonly message: string;
  readonly modifierIndex?: number | undefined;
  readonly modifierKind?: string | undefined;
  readonly modifierName?: string | undefined;
}> {}

export interface RawPromptInput {
  readonly prompt?: unknown;
  readonly modifiers?: unknown;
}

/** Single content validator for workflows and HTTP prompts. Pure; zero harness-roster import. */
export function normalizeHarnessPrompt(input: {
  readonly promptInput: RawPromptInput;
  readonly harnessAvailable: boolean;
}): Result.Result<HarnessPrompt, PromptInputError> {
  const prompt: unknown = input.promptInput.prompt;
  if (prompt !== undefined && typeof prompt !== 'string') {
    return Result.fail(
      new PromptInputError({
        reason: 'invalid_prompt',
        message: 'Prompt must be a string when provided.',
      }),
    );
  }

  const rawModifiers: unknown = input.promptInput.modifiers;
  const modifiers: PromptModifier[] = [];
  if (rawModifiers !== undefined) {
    if (!Array.isArray(rawModifiers)) {
      return Result.fail(
        new PromptInputError({
          reason: 'invalid_modifier',
          message: 'Prompt modifiers must be an array when provided.',
        }),
      );
    }

    for (let modifierIndex = 0; modifierIndex < rawModifiers.length; modifierIndex++) {
      const modifier: unknown = rawModifiers[modifierIndex];
      if (modifier === null || typeof modifier !== 'object' || Array.isArray(modifier)) {
        return Result.fail(
          new PromptInputError({
            reason: 'invalid_modifier',
            message: `Prompt modifier at index ${modifierIndex} must be an object.`,
            modifierIndex,
          }),
        );
      }

      const candidate = modifier as { readonly kind?: unknown; readonly name?: unknown };
      if (candidate.kind !== 'skill' && candidate.kind !== 'command') {
        return Result.fail(
          new PromptInputError({
            reason: 'invalid_modifier',
            message: `Prompt modifier at index ${modifierIndex} must have kind "skill" or "command".`,
            modifierIndex,
            ...(typeof candidate.kind === 'string' ? { modifierKind: candidate.kind } : {}),
          }),
        );
      }
      if (typeof candidate.name !== 'string') {
        return Result.fail(
          new PromptInputError({
            reason: 'invalid_modifier',
            message: `Prompt modifier at index ${modifierIndex} must have a string name.`,
            modifierIndex,
            modifierKind: candidate.kind,
          }),
        );
      }
      if (candidate.name.length === 0) {
        return Result.fail(
          new PromptInputError({
            reason: 'invalid_modifier',
            message: `Prompt modifier at index ${modifierIndex} must have a non-empty name.`,
            modifierIndex,
            modifierKind: candidate.kind,
          }),
        );
      }
      if (/\s/u.test(candidate.name) || /[\p{Cc}\p{Cf}]/u.test(candidate.name)) {
        return Result.fail(
          new PromptInputError({
            reason: 'invalid_modifier',
            message: `Prompt modifier at index ${modifierIndex} cannot contain whitespace or control characters.`,
            modifierIndex,
            modifierKind: candidate.kind,
          }),
        );
      }
      if (candidate.name.startsWith('/') || candidate.name.startsWith('$')) {
        return Result.fail(
          new PromptInputError({
            reason: 'invalid_modifier',
            message: `Prompt modifier at index ${modifierIndex} cannot include a leading harness sigil.`,
            modifierIndex,
            modifierKind: candidate.kind,
          }),
        );
      }

      modifiers.push({ kind: candidate.kind, name: candidate.name });
    }

    const commandIndex = modifiers.findIndex((modifier) => modifier.kind === 'command');
    if (commandIndex !== -1 && modifiers.length !== 1) {
      const command = modifiers[commandIndex]!;
      return Result.fail(
        new PromptInputError({
          reason: 'invalid_modifier',
          message: 'A command must be the sole prompt modifier.',
          modifierIndex: commandIndex,
          modifierKind: command.kind,
          modifierName: command.name,
        }),
      );
    }
  }

  const promptIsPresent = prompt !== undefined && !/^\s*$/u.test(prompt);
  if (modifiers.length === 0 && !promptIsPresent) {
    return Result.fail(
      new PromptInputError({
        reason: 'empty_input',
        message: 'Prompt input must include a modifier or a non-whitespace prompt.',
      }),
    );
  }

  if (!input.harnessAvailable && modifiers.length > 0) {
    return Result.fail(
      new PromptInputError({
        reason: 'invalid_modifier',
        message:
          'The agent harness is not available in this version, so its modifiers cannot be rendered.',
      }),
    );
  }

  return Result.succeed({
    modifiers,
    text: promptIsPresent ? prompt : undefined,
  });
}

const paste = (text: string): InputStep => ({
  write: `\x1b[200~${text.replace(/\r\n/g, '\n')}\x1b[201~`,
});

/**
 * The encoding every terminal harness uses today, given its own modifier token. Each modifier is
 * its own bracketed paste with a trailing space, which closes any slash or sigil suggestion menu, so
 * a composer that collapses a long paste into a placeholder still sees the modifier as typed input.
 * Then the text as one paste, a pause, and Enter. With no modifiers it is one paste, a pause, Enter.
 */
export function pastedPrompt(
  token: (modifier: PromptModifier) => string,
): Pick<HarnessInput, 'prepareInput' | 'promptText'> {
  return {
    prepareInput: ({ modifiers, text }) => {
      const pastes = [
        ...modifiers.map((modifier) => paste(`${token(modifier)} `)),
        ...(text === undefined ? [] : [paste(text)]),
      ];
      // The modifier gap separates one paste from the next; the last paste is followed by the submit gap.
      const steps: InputStep[] = pastes.flatMap((step, index) =>
        index === 0 ? [step] : [{ pauseMs: modifierGapMs }, step],
      );
      steps.push({ pauseMs: submitGapMs }, { write: '\r' });
      return steps;
    },
    promptText: ({ modifiers, text }) => {
      const tokens = modifiers.map(token).join(' ');
      if (text === undefined) return tokens;
      return tokens.length === 0 ? text : `${tokens} ${text}`;
    },
  };
}
